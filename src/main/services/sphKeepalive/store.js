import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app, safeStorage } from 'electron';
import { normalizeKeepaliveConfig } from '../../../shared/keepaliveConfig.js';

function file(name) {
  return path.join(app.getPath('userData'), 'keepalive', `${name}.json`);
}

function read(name) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function write(name, value) {
  const target = file(name);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function getConfig() {
  const stored = read('config');
  let secret = {};
  if (stored.secret && safeStorage.isEncryptionAvailable()) {
    try { secret = JSON.parse(safeStorage.decryptString(Buffer.from(stored.secret, 'base64'))); }
    catch (_) { throw new Error('无法解开保存的巡检连接配置'); }
  }
  return normalizeKeepaliveConfig({ ...stored.config, ...secret });
}

export function saveConfig(input) {
  const { apiToken, webhookUrl, ...config } = normalizeKeepaliveConfig(input);
  let secret;
  if (apiToken || webhookUrl) {
    if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      throw new Error('系统密钥存储不可用，请先启用密钥存储，或使用本机巡检和桌面提醒');
    }
    secret = safeStorage.encryptString(JSON.stringify({ apiToken, webhookUrl })).toString('base64');
  }
  write('config', { config, secret });
  return { ...config, apiToken, webhookUrl };
}

export const readStatus = () => read('status');
export const saveStatus = (state) => write('status', state);
