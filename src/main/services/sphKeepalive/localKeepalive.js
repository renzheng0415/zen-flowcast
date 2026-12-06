import { createHash } from 'node:crypto';
import { BrowserWindow, Notification, session } from 'electron';
import { buildAccountPartitionOf } from '../../../shared/accountIdentity.js';
import { computeSessionHealth, formatWebhookPayload } from '../../../shared/keepaliveConfig.js';
import ptConfig from '../../config/ptConfig.js';
import { listAllAccountRecords } from '../accountLookup.js';
import { applyAccountProxyToSession } from '../proxyConfig.js';
import { hasActivePublishTasks } from '../puppeteerFile.js';
import { probeSphSession } from '../sphAuthProbe.js';
import { readStatus, saveStatus } from './store.js';

const BROWSER_HEARTBEAT_INTERVAL_MS = 3.5 * 3600 * 1000;
const BROWSER_HEARTBEAT_LOAD_TIMEOUT_MS = 15000;
const BROWSER_HEARTBEAT_SETTLE_MS = 5000;
const BROWSER_HEARTBEAT_TOTAL_TIMEOUT_MS = 22000;

async function refreshSphPlatformHeartbeat(partition) {
  let win = null;
  let hardTimer = null;
  let loadTimer = null;
  let settleTimer = null;
  let cancelled = false;
  const destroyWin = () => {
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (_) {}
    }
    win = null;
  };
  const run = async () => {
    const ses = session.fromPartition(partition);
    await applyAccountProxyToSession({ electronSession: ses, partition, pt: '视频号' }).catch(() => {});
    if (cancelled || hasActivePublishTasks()) return false;
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: { partition, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
    });
    if (cancelled) return false;
    const ua = ptConfig?.['视频号']?.useragent;
    if (ua) win.webContents.setUserAgent(ua);
    try {
      await Promise.race([
        win.loadURL('https://channels.weixin.qq.com/platform'),
        new Promise((_, reject) => {
          loadTimer = setTimeout(() => reject(new Error('load_timeout')), BROWSER_HEARTBEAT_LOAD_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    }
    if (cancelled || hasActivePublishTasks() || !win || win.isDestroyed()) return false;
    const currentUrl = win.webContents.getURL();
    if (!currentUrl || /\/login|qrcode/i.test(currentUrl)) return false;
    await new Promise((resolve) => {
      settleTimer = setTimeout(resolve, BROWSER_HEARTBEAT_SETTLE_MS);
    });
    settleTimer = null;
    if (cancelled || hasActivePublishTasks()) return false;
    await ses.cookies.flushStore().catch(() => {});
    try {
      await Promise.resolve(ses.flushStorageData());
    } catch (_) {}
    return !cancelled;
  };
  try {
    return await Promise.race([
      run(),
      new Promise((resolve) => {
        hardTimer = setTimeout(() => {
          cancelled = true;
          destroyWin();
          resolve(false);
        }, BROWSER_HEARTBEAT_TOTAL_TIMEOUT_MS);
      }),
    ]);
  } catch (_) {
    return false;
  } finally {
    cancelled = true;
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    destroyWin();
  }
}

export async function sendWebhook(config, title, body) {
  const target = new URL(config.webhookUrl);
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Webhook 必须使用 HTTPS');
  const result = await fetch(target, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(formatWebhookPayload(config.webhookType, title, body)),
    signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (!result.ok) throw new Error(`Webhook 返回 HTTP ${result.status}`);
}

export function localStatus(config) {
  const state = readStatus();
  return {
    ok: true, mode: 'local', checkedAt: state.checkedAt || null,
    accounts: Object.entries(state.accounts || {}).map(([id, account]) => ({
      id, label: account.label, lastCheckAt: account.lastCheckAt, lastOkAt: account.lastOkAt,
      ...computeSessionHealth(account, Date.now(), config.expiryWarnHours),
    })),
  };
}

let running = null;

export function checkLocal(config) {
  if (running) return running;
  running = check(config).finally(() => { running = null; });
  return running;
}

async function check(config) {
  if (hasActivePublishTasks()) return { ...localStatus(config), skipped: 'publish_busy' };
  const previous = readStatus().accounts || {};
  const accounts = {};
  const groups = listAllAccountRecords().filter((account) => account.pt === '视频号');
  const partitions = new Set();
  for (const account of groups) {
    const partition = buildAccountPartitionOf(account, '视频号');
    if (!partition || partitions.has(partition)) continue;
    if (hasActivePublishTasks()) return { ...localStatus(config), skipped: 'publish_busy' };
    partitions.add(partition);
    const id = createHash('sha256').update(partition).digest('hex').slice(0, 16);
    const label = account.accountName || account.phone || '视频号';
    const state = { ...previous[id], label };
    const probe = await probeSphSession(partition);
    state.lastCheckAt = Date.now();
    state.networkWarning = !probe.ok;
    if (probe.ok && typeof probe.loggedIn === 'boolean') {
      if (probe.loggedIn) {
        if (state.loggedIn === false || !state.firstConfirmedAt) {
          state.firstConfirmedAt = state.lastCheckAt;
          state.notification = null;
        }
        state.lastOkAt = state.lastCheckAt;
        if (!hasActivePublishTasks() &&
            (!state.lastBrowserRefreshAt || state.lastCheckAt - state.lastBrowserRefreshAt >= BROWSER_HEARTBEAT_INTERVAL_MS)) {
          if (await refreshSphPlatformHeartbeat(partition)) state.lastBrowserRefreshAt = Date.now();
        }
      }
      state.loggedIn = probe.loggedIn;
    }
    const { status } = computeSessionHealth(state, state.lastCheckAt, config.expiryWarnHours);
    if (['expiring_soon', 'expired'].includes(status) && state.notification !== status) {
      const title = status === 'expired' ? '视频号登录已失效' : '视频号登录检查提醒';
      const body = status === 'expired' ? '请在负责发布的设备上重新扫码登录。' : '会话已达到提醒时长，发布前请检查登录状态。';
      if (config.desktopNotify && Notification.isSupported()) new Notification({ title, body }).show();
      if (config.webhookUrl) {
        try { await sendWebhook(config, title, body); }
        catch (error) { state.lastNotificationError = error.name; }
      }
      state.notification = status;
    }
    accounts[id] = state;
  }
  saveStatus({ accounts, checkedAt: Date.now() });
  return localStatus(config);
}
