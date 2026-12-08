"use strict";

/**
 * `cli login -p sph --via talent` 的实现：
 * 打开带货助手登录页 → 等扫码 → 持久化 talent_* 30 天锚 → 立刻用正式换票引擎
 * 换出视频号 sessionid。
 */

import { BrowserWindow, session as electronSession } from 'electron';
import ptConfig from '../../config/ptConfig.js';
import { applyAccountProxyToSession } from '../proxyConfig.js';
import { persistTalentCookies, readTalentCookiesMeta } from '../sphCookieSession.js';
import { reviveSphViaTalent } from '../sphKeepalive/talentBridge.js';
import { normalizeSphPartition } from './sphSessionUtil.js';

const TALENT_URL = 'https://store.weixin.qq.com/talent';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @returns {Promise<number>} 退出码：0 成功；3 扫码超时；5 换票失败
 */
export async function runSphTalentCliLogin({
  partition,
  phone = null,
  timeoutMs = 300000,
  show = false,
} = {}) {
  const part = normalizeSphPartition(partition);
  const ses = electronSession.fromPartition(part);
  await applyAccountProxyToSession({ electronSession: ses, partition: part, pt: '视频号' }).catch(() => {});

  const existing = await readTalentCookiesMeta(ses);
  if (existing.ok) {
    console.log('带货助手：partition 里已有 talent_* 锚，直接尝试换票（无需扫码）');
    const revived = await reviveSphViaTalent({ partition: part, phone, force: true });
    console.log(`带货助手换票：${revived.ok ? '成功' : '失败'}（${revived.result}，${revived.ms}ms）`);
    return revived.ok ? 0 : 5;
  }

  console.log('正在打开带货助手登录页（微信小店带货助手），请用管理员/运营者微信扫码…');
  const win = new BrowserWindow({
    width: 1180,
    height: 830,
    show: Boolean(show),
    focusable: Boolean(show),
    title: `带货助手登录 ${part}`,
    autoHideMenuBar: true,
    webPreferences: {
      partition: part,
      contextIsolation: true,
      nodeIntegration: false,
      webViewTag: false,
      devTools: true,
      backgroundThrottling: false,
    },
  });
  if (show) {
    win.show();
    win.focus();
  }
  const ua = ptConfig?.['视频号']?.useragent;
  if (ua) {
    try {
      win.webContents.setUserAgent(ua);
    } catch (_) {}
  }

  try {
    await win.loadURL(TALENT_URL).catch(() => {});
    const deadline = Date.now() + timeoutMs;
    let lastHint = 0;
    let meta = null;
    while (Date.now() < deadline) {
      await sleep(2000);
      meta = await readTalentCookiesMeta(ses);
      if (meta.ok) break;
      if (Date.now() - lastHint > 20000) {
        lastHint = Date.now();
        const left = Math.round((deadline - Date.now()) / 1000);
        console.log(`等待扫码中…（剩 ${left}s，当前页 ${String(win.webContents.getURL()).slice(0, 80)}）`);
      }
      if (win.isDestroyed()) break;
    }

    if (!meta || !meta.ok) {
      console.error('带货助手登录超时，未拿到 talent_* 会话。');
      return 3;
    }

    const persisted = await persistTalentCookies(ses, 30);
    console.log(
      `带货助手登录成功，已持久化锚：${persisted.items.map((i) => `${i.name}:${i.action}`).join(', ') || '无'}`
    );

    const revived = await reviveSphViaTalent({ partition: part, phone, force: true });
    if (revived.ok) {
      console.log(`换票成功：视频号会话已就绪（${revived.ms}ms，finder=${revived.finder || '-'}）`);
      return 0;
    }
    console.error(`换票失败：${revived.result}${revived.errCode != null ? `（errCode=${revived.errCode}）` : ''}`);
    console.error('带货助手锚已保留，可稍后重试 cli keepalive revive；也可改用 cli login -p sph 扫码。');
    return 5;
  } finally {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch (_) {}
  }
}
