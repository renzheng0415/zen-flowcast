import { createHash } from 'node:crypto';
import { Notification } from 'electron';
import { buildAccountPartitionOf } from '../../../shared/accountIdentity.js';
import { computeSessionHealth, formatWebhookPayload } from '../../../shared/keepaliveConfig.js';
import { listAllAccountRecords } from '../accountLookup.js';
import { hasActivePublishTasks } from '../puppeteerFile.js';
import { probeSphSession } from '../sphAuthProbe.js';
import { readStatus, saveStatus } from './store.js';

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
