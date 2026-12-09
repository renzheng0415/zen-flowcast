"use strict";

/**
 * 纯网页「带货助手 → 视频号助手」换票引擎。
 *
 * 链路（2026-12-08 实测通过）：
 *   talent_* 30 天持久化锚 → 隐藏窗打开 store.weixin.qq.com/talent/home
 *   → 站内带 talent_magic 同名 Header 调 getBindChannelList 取 finderUsername
 *   → genSkipFinderPlatformCode?toFinderusername=… 取 code
 *   → 同 partition 打开 channels/platform?external_token=…&external_scene=8&external_type=8
 *   → 轮询 auth_data 到 errCode=0
 *
 * 红线：真实桌面网页会话（同源 fetch + credentials:include），不伪造 UA/Referer，
 * 不调用 bizLoginV2；不打印任何 cookie / code / token 明文。
 */

import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import ptConfig from '../../config/ptConfig.js';
import { applyAccountProxyToSession } from '../proxyConfig.js';
import { hasActivePublishTasks } from '../puppeteerFile.js';
import { probeSphSession } from '../sphAuthProbe.js';
import { createHash } from 'node:crypto';
import { persistTalentCookies, readTalentCookiesMeta } from '../sphCookieSession.js';
import { listAllAccountRecords } from '../accountLookup.js';
import { buildAccountPartitionOf } from '../../../shared/accountIdentity.js';
import { patchAccountStatus } from './store.js';
import { extractBindErrCode, isTalentSessionRevokedResponse } from './keepaliveState.js';

const CHANNELS_PLATFORM = 'https://channels.weixin.qq.com/platform';
const TALENT_HOME = 'https://store.weixin.qq.com/talent/home';
const API_BIND_CHANNELS = '/shop-faas/mmeckolbasenode/base/getBindChannelList';
const API_SKIP_CODE = '/shop-faas/mmeckolbasenode/base/genSkipFinderPlatformCode';

const MAGIC_HEADERS = ['biz_magic', 'mcn_magic', 'talent_magic', 'wecom_magic'];

/** 同一账号成功换票后的冷却 */
export const MIN_COOLDOWN_MS = 4 * 3600 * 1000;
/** 连续失败 ≥3 次后的退避 */
export const FAIL_BACKOFF_MS = 6 * 3600 * 1000;
const FAIL_BACKOFF_THRESHOLD = 3;
/** 锁超过这个时间视为陈旧（进程被杀留下的） */
const STALE_LOCK_MS = 120 * 1000;
/** 换票总预算 */
const REVIVE_BUDGET_MS = 40 * 1000;
const LOAD_TIMEOUT_MS = 25000;
const AUTH_POLL_TIMES = 12;
const AUTH_POLL_INTERVAL_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 取第一个视频号账号的 partition / 台账键（CLI 与 GUI 共用同一套解析规则）。
 */
export function resolveSphTarget(phone = '') {
  const records = listAllAccountRecords().filter((account) => account.pt === '视频号');
  if (!records.length) return null;
  const record = phone ? records.find((r) => r.phone === phone) || records[0] : records[0];
  const partition = buildAccountPartitionOf(record, '视频号');
  if (!partition) return null;
  return {
    partition,
    phone: record.phone,
    label: record.accountName || record.phone || '视频号',
    accountId: createHash('sha256').update(partition).digest('hex').slice(0, 16),
  };
}

function stateFile() {
  return path.join(app.getPath('userData'), 'keepalive', 'talent-bridge.json');
}

function lockFile() {
  return path.join(app.getPath('userData'), 'keepalive', 'revive.lock');
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    return {};
  }
}

function writeState(next) {
  const target = stateFile();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (_) {
    /* 状态文件写失败不影响主流程 */
  }
}

/** 按账号记录换票台账（冷却 / 退避） */
function readAccountState(accountId) {
  const all = readState();
  return (all.accounts && all.accounts[accountId]) || {};
}

export function readTalentBridgeAccountState(accountId) {
  if (!accountId) return {};
  return readAccountState(accountId);
}

function writeAccountState(accountId, patch) {
  if (!accountId) return;
  const all = readState();
  const accounts = all.accounts || {};
  accounts[accountId] = { ...(accounts[accountId] || {}), ...patch };
  writeState({ ...all, accounts });
}

function resolveAccountId(partition, accountId = '') {
  if (accountId) return String(accountId);
  if (!partition) return '';
  return createHash('sha256').update(String(partition)).digest('hex').slice(0, 16);
}

/** 同步带货助手锚的服务端实测结果到 status.json（失败写状态不影响主流程） */
function syncTalentAnchorStatus(accountId, { ok = false, meta = null, revoked = false, nowMs = Date.now() } = {}) {
  if (!accountId) return;
  try {
    if (ok) {
      patchAccountStatus(accountId, {
        talentLoggedIn: true,
        talentExpiresAt: (meta && meta.expiresAt) || null,
        talentLastOkAt: nowMs,
        talentVerifiedAt: nowMs,
        talentTokenFingerprint: (meta && meta.tokenFingerprint) || null,
        talentRevokedFingerprint: null,
        talentRevokedAt: null,
      });
    } else if (revoked) {
      patchAccountStatus(accountId, {
        talentLoggedIn: false,
        talentExpiresAt: (meta && meta.expiresAt) || null,
        talentTokenFingerprint: (meta && meta.tokenFingerprint) || null,
        talentRevokedFingerprint: (meta && meta.tokenFingerprint) || null,
        talentRevokedAt: nowMs,
      });
    } else if (meta && !meta.ok) {
      patchAccountStatus(accountId, {
        talentLoggedIn: false,
        talentExpiresAt: null,
        talentTokenFingerprint: null,
        talentRevokedFingerprint: null,
        talentRevokedAt: null,
      });
    }
  } catch (_) {
    /* 状态写失败不影响主流程 */
  }
}

/**
 * 跨进程单飞锁：多个进程（桌面端 + CLI + 定时任务）同时想换票时只放一个进去。
 * 陈旧锁（>120s，通常是进程被杀）允许抢占。
 */
function acquireLock() {
  const target = lockFile();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  } catch (_) {}
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
  try {
    const fd = fs.openSync(target, 'wx');
    fs.writeSync(fd, payload);
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') return false;
    let stale = false;
    try {
      const info = JSON.parse(fs.readFileSync(target, 'utf8'));
      stale = !info.at || Date.now() - info.at > STALE_LOCK_MS;
    } catch (_) {
      stale = true;
    }
    if (!stale) return false;
    try {
      fs.rmSync(target, { force: true });
      const fd = fs.openSync(target, 'wx');
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      return true;
    } catch (_) {
      return false;
    }
  }
}

function releaseLock() {
  try {
    const info = JSON.parse(fs.readFileSync(lockFile(), 'utf8'));
    if (info.pid === process.pid) fs.rmSync(lockFile(), { force: true });
  } catch (_) {
    /* ignore */
  }
}

function maskValue(value) {
  const text = String(value == null ? '' : value);
  if (!text) return { len: 0, masked: '' };
  if (text.length <= 12) return { len: text.length, masked: `${text.slice(0, 2)}…${text.slice(-2)}` };
  return { len: text.length, masked: `${text.slice(0, 4)}…${text.slice(-4)}` };
}

function hostOf(raw) {
  try {
    return new URL(String(raw)).hostname;
  } catch (_) {
    return '';
  }
}

async function loadUrl(win, url, timeoutMs = LOAD_TIMEOUT_MS) {
  try {
    await Promise.race([win.loadURL(url), sleep(timeoutMs)]);
    return true;
  } catch (_) {
    return false;
  }
}

/** 在页面上下文用真实同源 fetch 发请求（不注入任何伪造 UA/Referer） */
async function inPageJson(win, url, headers) {
  const out = await win.webContents.executeJavaScript(
    `(async () => {
      try {
        const res = await fetch(${JSON.stringify(url)}, {
          method: 'GET',
          credentials: 'include',
          headers: Object.assign({ Accept: 'application/json, text/plain, */*' }, ${JSON.stringify(headers || {})}),
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        return JSON.stringify({ status: res.status, ok: res.ok, json, textLen: text.length });
      } catch (e) {
        return JSON.stringify({ error: String((e && e.message) || e) });
      }
    })()`,
    true
  );
  try {
    return JSON.parse(out);
  } catch (_) {
    return { error: 'unparsable-result' };
  }
}

/** 从页面 document.cookie 取 magic（talent_magic 非 httpOnly，是唯一能读到的一个） */
async function readMagicHeaders(win) {
  const raw = await win.webContents.executeJavaScript(
    `(() => {
      const get = (n) => {
        const hit = document.cookie.split('; ').find((c) => c.startsWith(n + '='));
        return hit ? hit.split('=').slice(1).join('=') : '';
      };
      const out = {};
      ${JSON.stringify(MAGIC_HEADERS)}.forEach((n) => { out[n] = get(n); });
      const finder = (() => {
        try { return localStorage.getItem('finder_username') || ''; } catch (e) { return ''; }
      })();
      return JSON.stringify({ headers: out, finder });
    })()`,
    true
  );
  let parsed = {};
  try {
    parsed = JSON.parse(raw);
  } catch (_) {}
  const magic = parsed.headers || {};
  return {
    headers: {
      ...magic,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/json',
    },
    meta: {
      readable: MAGIC_HEADERS.filter((n) => magic[n]),
      lengths: Object.fromEntries(MAGIC_HEADERS.map((n) => [n, (magic[n] || '').length])),
      talentMagicMasked: magic.talent_magic ? maskValue(magic.talent_magic).masked : null,
    },
    localFinder: String(parsed.finder || ''),
  };
}

function pickFinder(json, hint, accountHint = '') {
  const list = (json && (json.finderList || (json.data && json.data.finderList))) || [];
  if (!Array.isArray(list) || !list.length) return { list: [], picked: null };
  const flat = list.map((f) => ({
    finderUsername: f.finderUsername || f.username || f.finder_username || '',
    nickname: f.nickname || f.nickName || f.name || '',
  }));
  const h = String(hint || '').trim();
  const ah = String(accountHint || '').trim();
  let picked = null;
  if (h) picked = flat.find((f) => f.finderUsername === h) || null;
  if (!picked && h) picked = flat.find((f) => f.nickname && h.includes(f.nickname)) || null;
  if (!picked && ah) picked = flat.find((f) => f.nickname && ah.includes(f.nickname)) || null;
  if (!picked && flat.length === 1) picked = flat[0];
  return { list: flat, picked };
}

/**
 * 触发一次借道换票。
 *
 * @param {object} params
 * @param {string} params.partition       完整 partition（persist:xxx视频号）
 * @param {string} params.accountId       status.json 的账号键（台账用）
 * @param {string} [params.phone]         账号名，用于代理配置
 * @param {boolean} [params.force]        跳过冷却（显式手动触发）
 * @returns {Promise<object>} { ok, result, ms, errCode, finder, codeLen, sessionid }
 */
export async function reviveSphViaTalent({
  partition,
  accountId = '',
  phone = '',
  force = false,
} = {}) {
  const startedAt = Date.now();
  const done = (payload) => ({ ms: Date.now() - startedAt, ...payload });

  if (!partition) return done({ ok: false, result: 'no_partition' });
  const resolvedAccountId = resolveAccountId(partition, accountId);
  const state = readAccountState(resolvedAccountId);
  const currentFailures = Number(state.consecutiveFailures) || 0;
  if (hasActivePublishTasks()) {
    return done({ ok: false, result: 'publish_busy', consecutiveFailures: currentFailures });
  }

  if (!force) {
    if (state.lastOkAt && Date.now() - state.lastOkAt < MIN_COOLDOWN_MS) {
      return done({
        ok: false,
        result: 'cooldown',
        lastOkAt: state.lastOkAt,
        consecutiveFailures: currentFailures,
      });
    }
    if (currentFailures >= FAIL_BACKOFF_THRESHOLD && state.lastFailAt && Date.now() - state.lastFailAt < FAIL_BACKOFF_MS) {
      return done({ ok: false, result: 'backoff', consecutiveFailures: currentFailures });
    }
  }

  if (!acquireLock()) return done({ ok: false, result: 'busy', consecutiveFailures: currentFailures });

  const ses = session.fromPartition(String(partition));
  let win = null;
  const recordFail = (result, extra = {}) => {
    const failures = currentFailures + 1;
    writeAccountState(resolvedAccountId, {
      consecutiveFailures: failures,
      lastFailAt: Date.now(),
      lastResult: result,
      ...extra,
    });
    return failures;
  };

  try {
    // 1) 锚是否在
    const meta = await readTalentCookiesMeta(ses);
    if (!meta.ok) {
      const failures = recordFail('store_offline');
      syncTalentAnchorStatus(resolvedAccountId, { ok: false, meta });
      return done({ ok: false, result: 'store_offline', anchors: meta, consecutiveFailures: failures });
    }

    await applyAccountProxyToSession({ electronSession: ses, partition, pt: '视频号' }).catch(() => {});

    // 2) 隐藏窗（不节流），先确认带货助手仍在线
    win = new BrowserWindow({
      show: false,
      width: 1180,
      height: 830,
      webPreferences: {
        partition: String(partition),
        contextIsolation: true,
        nodeIntegration: false,
        webViewTag: false,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    const ua = ptConfig?.['视频号']?.useragent;
    if (ua) {
      try {
        win.webContents.setUserAgent(ua);
      } catch (_) {}
    }

    await loadUrl(win, TALENT_HOME);
    await sleep(1800);
    const landed = win.webContents.getURL();
    if (/login|passport/i.test(landed)) {
      const latestMeta = await readTalentCookiesMeta(ses).catch(() => meta);
      const effectiveMeta = latestMeta.ok ? latestMeta : meta;
      const now = Date.now();
      const failures = recordFail('store_offline', {
        revokedTokenFingerprint: effectiveMeta.tokenFingerprint || null,
        revokedAt: now,
      });
      syncTalentAnchorStatus(resolvedAccountId, { ok: false, meta: effectiveMeta, revoked: true, nowMs: now });
      return done({
        ok: false,
        result: 'store_offline',
        finalUrl: hostOf(landed),
        sessionRevoked: true,
        tokenFingerprint: effectiveMeta.tokenFingerprint || null,
        consecutiveFailures: failures,
      });
    }

    // 顺手把新下发的 session cookie 补成持久 cookie
    await persistTalentCookies(ses, 30).catch(() => {});

    // 3) 站内取 finder + code（每步 ≥2s）
    const magic = await readMagicHeaders(win);
    const bind = await inPageJson(win, API_BIND_CHANNELS, magic.headers);
    const bindErrCode = extractBindErrCode(bind);
    const revoked = isTalentSessionRevokedResponse(bind);
    if (!bind || bind.status !== 200 || revoked) {
      const latestMeta = revoked ? await readTalentCookiesMeta(ses).catch(() => meta) : meta;
      const effectiveMeta = latestMeta.ok ? latestMeta : meta;
      const now = Date.now();
      const failures = recordFail('bind_channels_failed', {
        bindStatus: bind && bind.status,
        bindErrCode,
        ...(revoked
          ? { revokedTokenFingerprint: effectiveMeta.tokenFingerprint || null, revokedAt: now }
          : {}),
      });
      if (revoked) {
        syncTalentAnchorStatus(resolvedAccountId, { ok: false, meta: effectiveMeta, revoked: true, nowMs: now });
      }
      return done({
        ok: false,
        result: 'bind_channels_failed',
        status: bind && bind.status,
        errCode: bindErrCode,
        sessionRevoked: revoked,
        tokenFingerprint: effectiveMeta.tokenFingerprint || null,
        consecutiveFailures: failures,
      });
    }
    const picked = pickFinder(bind.json, magic.localFinder, phone || partition);
    if (!picked.picked || !picked.picked.finderUsername) {
      const failures = recordFail('no_finder');
      return done({
        ok: false,
        result: 'no_finder',
        finderCount: picked.list.length,
        consecutiveFailures: failures,
      });
    }

    await sleep(2100);
    const finder = picked.picked.finderUsername;
    const codeRes = await inPageJson(
      win,
      `${API_SKIP_CODE}?toFinderusername=${encodeURIComponent(finder)}`,
      magic.headers
    );
    const codeJson = (codeRes && codeRes.json) || {};
    const code =
      codeJson.code || codeJson.token || (codeJson.data && (codeJson.data.code || codeJson.data.token)) || null;
    if (!code || (codeRes && codeRes.status !== 200)) {
      const failures = recordFail('code_failed', { codeStatus: codeRes && codeRes.status });
      return done({
        ok: false,
        result: 'code_failed',
        status: codeRes && codeRes.status,
        errCode: codeJson.errCode != null ? codeJson.errCode : codeJson.respStatusCode ?? null,
        finder: maskValue(finder).masked,
        consecutiveFailures: failures,
      });
    }

    // 4) 换票（同 partition，不伪造任何东西）
    await loadUrl(
      win,
      `${CHANNELS_PLATFORM}?external_token=${encodeURIComponent(code)}&external_scene=8&external_type=8`
    );
    let verdict = null;
    const budgetEnd = Math.min(startedAt + REVIVE_BUDGET_MS, Date.now() + REVIVE_BUDGET_MS);
    for (let i = 0; i < AUTH_POLL_TIMES; i++) {
      await sleep(AUTH_POLL_INTERVAL_MS);
      verdict = await probeSphSession(partition);
      if (verdict.ok && verdict.loggedIn === true) break;
      if (Date.now() > budgetEnd) break;
    }

    if (!verdict || !verdict.ok || verdict.loggedIn !== true) {
      const failures = recordFail('auth_still_invalid', { lastErrCode: verdict && verdict.errCode });
      return done({
        ok: false,
        result: 'auth_still_invalid',
        errCode: verdict && verdict.errCode != null ? verdict.errCode : null,
        finder: maskValue(finder).masked,
        codeLen: maskValue(code).len,
        consecutiveFailures: failures,
      });
    }

    try {
      await ses.cookies.flushStore();
    } catch (_) {}
    try {
      await Promise.resolve(ses.flushStorageData());
    } catch (_) {}

    const latestMeta = await readTalentCookiesMeta(ses).catch(() => meta);
    const effectiveMeta = latestMeta.ok ? latestMeta : meta;
    const now = Date.now();
    writeAccountState(resolvedAccountId, {
      consecutiveFailures: 0,
      lastFailAt: state.lastFailAt || 0,
      lastOkAt: now,
      lastResult: 'ok',
      revokedTokenFingerprint: null,
      revokedAt: null,
    });
    syncTalentAnchorStatus(resolvedAccountId, { ok: true, meta: effectiveMeta, nowMs: now });

    return done({
      ok: true,
      result: 'ok',
      finder: maskValue(finder).masked,
      codeLen: maskValue(code).len,
      sessionidIssuedAt: now,
      tokenFingerprint: effectiveMeta.tokenFingerprint || null,
      consecutiveFailures: 0,
    });
  } catch (error) {
    const failures = recordFail('error', { lastError: String((error && error.message) || error).slice(0, 120) });
    return done({
      ok: false,
      result: 'error',
      error: String((error && error.message) || error).slice(0, 120),
      consecutiveFailures: failures,
    });
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch (_) {}
    releaseLock();
  }
}

/**
 * 只读体检：不换票，只验证锚 + getBindChannelList（供 cli keepalive probe-talent 用）。
 */
export async function probeTalentBridge({ partition, accountId = '', phone = '' } = {}) {
  const startedAt = Date.now();
  if (!partition) return { ok: false, result: 'no_partition', ms: 0 };
  const resolvedAccountId = resolveAccountId(partition, accountId);
  const ses = session.fromPartition(String(partition));
  const meta = await readTalentCookiesMeta(ses);
  if (!meta.ok) {
    syncTalentAnchorStatus(resolvedAccountId, { ok: false, meta });
    return { ok: false, result: 'store_offline', anchors: meta, ms: Date.now() - startedAt };
  }

  await applyAccountProxyToSession({ electronSession: ses, partition, pt: '视频号' }).catch(() => {});
  let win = null;
  try {
    win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 800,
      webPreferences: {
        partition: String(partition),
        contextIsolation: true,
        nodeIntegration: false,
        webViewTag: false,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    const ua = ptConfig?.['视频号']?.useragent;
    if (ua) {
      try {
        win.webContents.setUserAgent(ua);
      } catch (_) {}
    }
    await loadUrl(win, TALENT_HOME);
    await sleep(1500);
    if (/login|passport/i.test(win.webContents.getURL())) {
      const latestMeta = await readTalentCookiesMeta(ses).catch(() => meta);
      const effectiveMeta = latestMeta.ok ? latestMeta : meta;
      const now = Date.now();
      syncTalentAnchorStatus(resolvedAccountId, { ok: false, meta: effectiveMeta, revoked: true, nowMs: now });
      return {
        ok: false,
        result: 'store_offline',
        sessionRevoked: true,
        anchors: effectiveMeta,
        ms: Date.now() - startedAt,
      };
    }
    const magic = await readMagicHeaders(win);
    const bind = await inPageJson(win, API_BIND_CHANNELS, magic.headers);
    const bindErrCode = extractBindErrCode(bind);
    const revoked = isTalentSessionRevokedResponse(bind);
    const ok = Boolean(bind && bind.status === 200 && !revoked);
    const latestMeta = await readTalentCookiesMeta(ses).catch(() => meta);
    const effectiveMeta = latestMeta.ok ? latestMeta : meta;
    const now = Date.now();
    if (ok) {
      writeAccountState(resolvedAccountId, {
        lastProbeOkAt: now,
        revokedTokenFingerprint: null,
        revokedAt: null,
      });
      syncTalentAnchorStatus(resolvedAccountId, { ok: true, meta: effectiveMeta, nowMs: now });
    } else if (revoked) {
      syncTalentAnchorStatus(resolvedAccountId, { ok: false, meta: effectiveMeta, revoked: true, nowMs: now });
    }
    const picked = pickFinder(bind && bind.json, magic.localFinder, phone || partition);
    return {
      ok,
      result: ok ? 'ok' : 'bind_channels_failed',
      status: bind && bind.status,
      errCode: bindErrCode,
      sessionRevoked: revoked,
      finderCount: picked.list.length,
      finder: picked.picked ? maskValue(picked.picked.finderUsername).masked : null,
      anchors: effectiveMeta,
      talentMagicReadable: magic.meta.readable.includes('talent_magic'),
      ms: Date.now() - startedAt,
    };
  } catch (error) {
    return { ok: false, result: 'error', error: String((error && error.message) || error).slice(0, 120), ms: Date.now() - startedAt };
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch (_) {}
  }
}

export const TALENT_BRIDGE_CONSTANTS = {
  MIN_COOLDOWN_MS,
  FAIL_BACKOFF_MS,
  REVIVE_BUDGET_MS,
  STALE_LOCK_MS,
};
