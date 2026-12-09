"use strict";

import { createHash } from "node:crypto";

const HOST = "channels.weixin.qq.com";
const pending = new WeakMap();

/**
 * 只认视频号助手自己的 host。
 *
 * 历史实现把 `weixin.qq.com` 与 `channels.weixin.qq.com` 都当成视频号 cookie，
 * 于是 --force 重登、会话整理都会顺手清掉同 partition 里店铺域下的 cookie。
 * 带货助手（store.weixin.qq.com）的 talent_token / talent_rand / talent_magic
 * 是长续航锚，一旦被误清就再也换不出新 sessionid，因此这里只保留 host 精确匹配。
 */
export function isSphCookie(cookie) {
  const domain = String(cookie.domain || "").replace(/^\./, "");
  return domain === HOST;
}

/* ------------------------------------------------------------------ 带货助手锚 */

/** store 域的带货助手会话 cookie（talent_* / biz_*） */
const TALENT_COOKIE_RE = /^(talent|biz)_(token|rand|magic)$/;

function isStoreHost(domain) {
  return String(domain || "").replace(/^\./, "") === "store.weixin.qq.com";
}

/**
 * 把带货助手的 session cookie 补上明确过期时间再写回同一 partition。
 * Chromium 把没有 expires 的 cookie 当 session cookie，进程退出即丢；
 * 补上 expirationDate 才会随 Cookies SQLite 落盘，重启后锚还在。
 *
 * @returns {Promise<{matched:number, items:Array<{name:string,action:string}>}>}
 */
export async function persistTalentCookies(ses, days = 30) {
  const all = await ses.cookies.get({});
  const targets = all.filter((c) => isStoreHost(c.domain) && TALENT_COOKIE_RE.test(String(c.name || "")) && c.value);
  const items = [];
  const expiresAt = Date.now() + Math.max(1, Number(days) || 30) * 86400 * 1000;
  for (const cookie of targets) {
    const already =
      cookie.expirationDate != null && cookie.expirationDate * 1000 > Date.now() + 86400 * 1000;
    if (already) {
      items.push({ name: cookie.name, action: "keep" });
      continue;
    }
    const domain = String(cookie.domain || "").replace(/^\./, "");
    const payload = {
      url: `https://${domain}${cookie.path || "/"}`,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || "/",
      httpOnly: Boolean(cookie.httpOnly),
      secure: cookie.secure !== false,
      expirationDate: Math.floor(expiresAt / 1000),
    };
    if (cookie.sameSite) {
      payload.sameSite =
        { strict: "strict", lax: "lax", no_restriction: "no_restriction" }[cookie.sameSite] || cookie.sameSite;
    }
    if (cookie.hostOnly === false || String(cookie.domain || "").startsWith(".")) payload.domain = cookie.domain;
    try {
      await ses.cookies.set(payload);
      items.push({ name: cookie.name, action: "persisted" });
    } catch (error) {
      items.push({ name: cookie.name, action: "failed", error: String((error && error.message) || error).slice(0, 80) });
    }
  }
  if (targets.length) {
    try {
      await ses.cookies.flushStore();
    } catch (_) {}
    try {
      await Promise.resolve(ses.flushStorageData());
    } catch (_) {}
  }
  return { matched: targets.length, items };
}

/**
 * 只读检查带货助手锚：是否三个都在、是否已持久化（不打印 value，仅计算不可逆指纹用于变更判定）。
 */
export async function readTalentCookiesMeta(ses, nowMs = Date.now()) {
  const all = await ses.cookies.get({});
  const active = all.filter(
    (c) =>
      isStoreHost(c.domain) &&
      TALENT_COOKIE_RE.test(String(c.name || "")) &&
      Boolean(c.value) &&
      (c.expirationDate == null || c.expirationDate * 1000 > nowMs)
  );
  const anchors = active.map((c) => ({
    name: c.name,
    hostOnly: Boolean(c.hostOnly),
    expires: c.expirationDate != null ? Math.round(c.expirationDate * 1000) : null,
    persistent: c.expirationDate != null,
    valueLen: c.value ? c.value.length : 0,
  }));
  const names = anchors.map((a) => a.name);
  const required = ["talent_token", "talent_rand", "talent_magic"];
  const ok = required.every((n) => names.includes(n));
  const earliest = anchors.filter((a) => a.expires).map((a) => a.expires);
  const tokenCookie = active.find((c) => c.name === "talent_token");
  const tokenFingerprint = tokenCookie
    ? createHash("sha256").update(String(tokenCookie.value)).digest("hex").slice(0, 16)
    : null;
  return {
    ok,
    anchors,
    missing: required.filter((n) => !names.includes(n)),
    expiresAt: earliest.length ? Math.min(...earliest) : null,
    tokenFingerprint,
  };
}

function cookieUrl(cookie) {
  return "https://" + String(cookie.domain || HOST).replace(/^\./, "") + (cookie.path || "/");
}

/** 保留 host-only、path 与真实有效期，不能把 host-only Cookie 扩成域 Cookie。 */
export function toSphSetCookie(cookie) {
  const value = {
    url: cookieUrl(cookie), name: cookie.name, value: cookie.value,
    path: cookie.path || "/", httpOnly: Boolean(cookie.httpOnly), secure: Boolean(cookie.secure),
  };
  if (cookie.hostOnly === false || String(cookie.domain).startsWith(".")) value.domain = cookie.domain;
  const expires = cookie.expirationDate == null ? cookie.expires : cookie.expirationDate;
  if (expires > 0) value.expirationDate = expires;
  const sameSite = { Strict: "strict", Lax: "lax", None: "no_restriction" };
  if (cookie.sameSite) value.sameSite = sameSite[cookie.sameSite] || cookie.sameSite;
  return value;
}

function locked(ses, work) {
  const previous = pending.get(ses) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  pending.set(ses, next);
  const cleanup = () => { if (pending.get(ses) === next) pending.delete(ses); };
  next.then(cleanup, cleanup);
  return next;
}

function cookieIdentity(cookie) {
  let domain = String(cookie.domain || "");
  if (cookie.hostOnly === false && !domain.startsWith(".")) domain = "." + domain;
  return domain + "|" + (cookie.path || "/") + "|" + cookie.name;
}

async function clearSphCookies(ses, wanted = []) {
  const cookies = (await ses.cookies.get({})).filter(isSphCookie);
  const retained = new Set(wanted.map(cookieIdentity));
  // remove(url, name) 会同时删除适用于该 URL 的父域同名 Cookie。
  // 用相同 domain/path identity 的过期写入精确删除，保留 .qq.com 等其他作用域。
  for (const cookie of cookies) {
    if (!retained.has(cookieIdentity(cookie))) {
      await ses.cookies.set({ ...toSphSetCookie(cookie), expirationDate: 1 });
    }
  }
}

async function writeSphCookies(ses, cookies) {
  for (const cookie of cookies) await ses.cookies.set(toSphSetCookie(cookie));
  await ses.cookies.flushStore();
  await ses.flushStorageData();
}

async function replace(ses, cookies) {
  const snapshot = (await ses.cookies.get({})).filter(isSphCookie);
  const restore = async () => {
    try {
      await clearSphCookies(ses, snapshot);
      await writeSphCookies(ses, snapshot);
    } catch (_) {
      throw new Error("恢复视频号会话失败，请重新登录该账号");
    }
  };
  try {
    await clearSphCookies(ses, cookies);
    await writeSphCookies(ses, cookies.filter(isSphCookie));
  } catch (_) {
    await restore();
    throw new Error("写入视频号会话失败，已恢复原会话");
  }
  return restore;
}

/** 完整替换同一视频号分区的 Cookie，返回失败时可调用的回滚函数。 */
export function replaceSphCookies(ses, cookies) {
  return locked(ses, () => replace(ses, cookies)).then(restore => () => locked(ses, restore));
}

/**
 * 旧域 Cookie 与扫码写入的 host-only sessionid 并存时，旧值会随请求一起发送。
 * 候选会话须先通过服务端鉴权，替换后原生鉴权仍需通过；未知/拒绝结果不提交整理。
 */
export function reconcileSphCookies(ses, verifySession) {
  return locked(ses, async () => {
    const cookies = (await ses.cookies.get({})).filter(isSphCookie);
    const sessions = cookies.filter(c => c.name === "sessionid");
    if (sessions.length < 2 || typeof verifySession !== "function") return { changed: false };
    const candidates = sessions.filter(c => (c.path || "/") === "/" && c.value &&
      (!(c.expirationDate > 0) || c.expirationDate * 1000 > Date.now()));
    candidates.sort((a, b) => Number(b.hostOnly && b.domain === HOST) - Number(a.hostOnly && a.domain === HOST));
    for (const candidate of candidates) {
      const selected = cookies.filter(c => c.name !== "sessionid" || c === candidate);
      const verdict = await verifySession(selected);
      if (!verdict.ok || verdict.loggedIn !== true) continue;
      const restore = await replace(ses, selected);
      try {
        const actual = await verifySession();
        if (actual.ok && actual.loggedIn === true) return { changed: true, verified: true, removed: sessions.length - 1 };
      } catch (_) {
        // 仍需恢复，不能因探测错误销毁原会话。
      }
      await restore();
    }
    return { changed: false };
  });
}
