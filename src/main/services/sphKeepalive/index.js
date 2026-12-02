import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfig, saveConfig } from './store.js';
import { checkLocal, localStatus, sendWebhook } from './localKeepalive.js';
import { cloudUrl, fetchCloudStatus } from './cloudStatusClient.js';
import { daemonTemplates } from './daemonTemplate.js';

export async function getSessionStatus({ check = false, localOnly = false } = {}) {
  const config = getConfig();
  if (localOnly && config.mode !== 'local') throw new Error('此主机需启用本机视频号巡检');
  if (config.mode === 'cloud') return fetchCloudStatus(config);
  if (config.mode === 'off') return { ok: true, mode: 'off', accounts: [], checkedAt: null };
  return check ? checkLocal(config) : localStatus(config);
}

export function registerKeepalive() {
  let timer;
  const schedule = () => {
    clearTimeout(timer);
    const config = getConfig();
    if (config.mode !== 'local') return;
    const interval = config.checkIntervalMin + Math.random() * (config.checkIntervalMax - config.checkIntervalMin);
    timer = setTimeout(async () => {
      try { await checkLocal(config); }
      catch (error) { console.warn('[session-monitor] 检查失败', error.name); }
      finally { schedule(); }
    }, interval * 60000);
    timer.unref();
  };
  const publicConfig = (value) => {
    const { apiToken, webhookUrl, ...visible } = value;
    return { ...visible, apiToken: '', webhookUrl: '', hasToken: Boolean(apiToken), hasWebhook: Boolean(webhookUrl) };
  };
  const handle = (channel, callback) => ipcMain.handle(channel, (event, ...args) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('巡检设置仅限应用主页面');
    const url = new URL(event.senderFrame.url);
    if (url.protocol !== 'file:' && !(process.env.NODE_ENV === 'development' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
      throw new Error('巡检设置仅限应用主页面');
    }
    return callback(event, ...args);
  });
  handle('keepalive:get-config', () => publicConfig(getConfig()));
  handle('keepalive:save-config', (_, input) => {
    if (input?.mode === 'cloud') cloudUrl(input.cloudBaseUrl, 'status');
    const previous = getConfig();
    const saved = saveConfig({ ...input, apiToken: input.apiToken || previous.apiToken,
      webhookUrl: input.clearWebhook ? '' : input.webhookUrl || previous.webhookUrl });
    schedule();
    return publicConfig(saved);
  });
  handle('keepalive:get-status', () => getSessionStatus());
  handle('keepalive:check-now', () => getSessionStatus({ check: true }));
  handle('keepalive:test-webhook', async () => {
    await sendWebhook(getConfig(), 'Zen FlowCast 测试通知', '视频号巡检通知连接成功。');
    return true;
  });
  handle('keepalive:test-cloud', () => fetchCloudStatus(getConfig(), 'health'));
  handle('keepalive:generate-daemon', async (event) => {
    if (!app.isPackaged) throw new Error('请从已安装的桌面应用导出后台巡检模板');
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled) return { canceled: true };
    const dir = await fs.mkdtemp(path.join(result.filePaths[0], 'zen-keepalive-'));
    const templates = daemonTemplates(process.platform, process.execPath);
    await Promise.all(Object.entries(templates).map(([name, body]) => fs.writeFile(path.join(dir, name), body, { mode: 0o600, flag: 'wx' })));
    return { directory: dir };
  });
  schedule();
}
