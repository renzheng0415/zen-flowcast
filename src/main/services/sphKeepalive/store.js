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

/** 轻量读取借道换票策略（无需访问系统密钥存储，供 publish / stats-sync 判断是否允许自动换票） */
export function getTalentBridgeMode() {
  try {
    const stored = read('config');
    return normalizeKeepaliveConfig(stored.config || {}).talentBridge;
  } catch (_) {
    return 'off';
  }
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

/**
 * 状态落盘：写前重读 → 按账号 id 浅合并 → 原子 tmp+rename。
 *
 * 桌面端巡检与 CLI（keepalive check / revive / stats-sync 自愈）会并发写同一份
 * status.json，历史实现是整文件覆盖，后写的一方会把对方的字段（talentLoggedIn、
 * revivedAt、bridge 台账等）整段吞掉。这里改成合并写，显式传入的账号字段优先。
 */
export function saveStatus(state) {
  const incoming = state && typeof state === 'object' ? state : {};
  const previous = read('status');
  const accounts = { ...(previous.accounts || {}) };
  for (const [id, account] of Object.entries(incoming.accounts || {})) {
    accounts[id] = { ...(accounts[id] || {}), ...(account || {}) };
  }
  const merged = {
    ...previous,
    ...incoming,
    accounts,
    checkedAt: incoming.checkedAt || previous.checkedAt || null,
  };
  write('status', merged);
  return merged;
}

/** 只更新单个账号的若干字段（同样走合并写） */
export function patchAccountStatus(accountId, patch = {}) {
  if (!accountId) return read('status');
  const previous = read('status');
  const accounts = { ...(previous.accounts || {}) };
  accounts[accountId] = { ...(accounts[accountId] || {}), ...(patch || {}) };
  const merged = { ...previous, accounts };
  write('status', merged);
  return merged;
}
