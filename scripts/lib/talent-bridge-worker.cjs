"use strict";

/**
 * 浏览器侧 worker（Electron 主进程，CommonJS —— Electron 24 / Node 18 不支持 ESM main）。
 *
 * 阶段 2C：纯网页「带货助手会话 → 视频号助手会话」换票实测。
 *
 * 顺序（每次失败都留痕，绝不丢已登录的 store 会话）：
 *   1) 打开 https://store.weixin.qq.com/talent，等扫码（或手动确认）
 *   2) 把 talent_* / biz_* 的 session cookie 补上过期时间并 flushStore 落盘
 *   3) 站内 GET /shop-faas/mmeckolbasenode/base/getBindChannelList 读绑定视频号
 *   4) 站内 GET /shop-faas/mmeckolbasenode/base/genSkipFinderPlatformCode?toFinderusername=… 取 code
 *   5) 同 partition 打开 channels/platform?external_token=<code>&external_scene=8&external_type=8
 *   6) 轮询 auth_data 到 errCode=0 → flushStore；否则按 --fallback-sph-login 打开视频号登录页
 *
 * 红线：全程真实桌面网页会话（同源 fetch + credentials:include）。
 * 不伪造小程序 UA、不带 servicewechat Referer、不调用 bizLoginV2。
 * 绝不打印 cookie / token / code 的明文，只打码与长度。
 */

const fs = require("fs");
const { app, BrowserWindow, session, net } = require("electron");
const pie = require("puppeteer-in-electron");
const puppeteer = require("puppeteer-core");

/* ---------------------------------------------------------------- 入参 */

function readConfig() {
  const argv = process.argv.slice(1);
  const candidate = argv.reverse().find((a) => typeof a === "string" && a.endsWith(".json") && fs.existsSync(a));
  if (!candidate) throw new Error("worker 缺少配置文件参数（应为 JSON 路径）");
  const cfg = JSON.parse(fs.readFileSync(candidate, "utf8"));
  for (const key of ["partition", "userDataDir", "resultFile"]) {
    if (!cfg[key]) throw new Error(`worker 配置缺少 ${key}`);
  }
  return cfg;
}

const CFG = readConfig();

const CHANNELS_ORIGIN = "https://channels.weixin.qq.com";
const AUTH_URL = `${CHANNELS_ORIGIN}/cgi-bin/mmfinderassistant-bin/auth/auth_data`;
const CHANNELS_PLATFORM = CFG.channelsPlatform || `${CHANNELS_ORIGIN}/platform`;
const CHANNELS_LOGIN = CFG.channelsLogin || `${CHANNELS_ORIGIN}/login.html`;
const LOGIN_URL_RE = /channels\.weixin\.qq\.com\/(login\.html|login\/)/i;

const TALENT_HOME = "https://store.weixin.qq.com/talent/home";
const API_BIND_CHANNELS = "/shop-faas/mmeckolbasenode/base/getBindChannelList";
const API_SKIP_CODE = "/shop-faas/mmeckolbasenode/base/genSkipFinderPlatformCode";

const WATCHED = [
  "commGetAccessTokenByCode",
  "compassGetAccessTokenByCode",
  "auth_with_external",
  "auth_with_oauth",
  "auth_data",
  "genSkipFinderPlatformCode",
  "getBindChannelList",
];

const LOG = [];
function log(...args) {
  const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  LOG.push(line);
  process.stdout.write(`[bridge] ${line}\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadUrl(win, url, opts = {}, timeoutMs = 30000) {
  try {
    await Promise.race([win.loadURL(url, opts), sleep(timeoutMs)]);
    return true;
  } catch (error) {
    log("loadURL 失败:", redactUrl(url), error && error.message);
    return false;
  }
}

/* ---------------------------------------------------------------- 脱敏 */

function redactUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw));
    const keys = [...u.searchParams.keys()];
    const query = keys.length ? `?{${keys.join(",")}}` : "";
    return `${u.origin}${u.pathname}${query}${u.hash ? "#{…}" : ""}`;
  } catch {
    return String(raw).slice(0, 200);
  }
}

/** 值打码：前 4 + 后 4 + 长度（用于 code/token，绝不输出全文） */
function maskValue(v) {
  const s = String(v == null ? "" : v);
  if (!s) return { len: 0, masked: "" };
  if (s.length <= 12) return { len: s.length, masked: `${s.slice(0, 2)}…${s.slice(-2)}` };
  return { len: s.length, masked: `${s.slice(0, 4)}…${s.slice(-4)}` };
}

function hostOf(raw) {
  try {
    return new URL(String(raw)).hostname;
  } catch {
    return "";
  }
}

/* ---------------------------------------------------------------- 启动 */

app.setName("zen-flowcast");
app.setPath("userData", CFG.userDataDir);
app.commandLine.appendSwitch("disable-features", "OutOfBlinkCors");
app.on("window-all-closed", () => {
  /* 保持进程存活，由脚本自己 app.exit() */
});

// puppeteer-in-electron 必须在 app ready 之前 initialize，否则 connect 会报
// "The electron application was not setup to listen on a port"
const pieReady = pie.initialize(app);

let result = { bridge: { ok: false, result: "aborted" }, store: null, codePath: null, network: null, notes: [] };
let finished = false;

function finish(code) {
  if (finished) return;
  finished = true;
  const payload = {
    ...result,
    finishedAt: Date.now(),
    log: LOG.slice(-500),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  };
  try {
    fs.writeFileSync(CFG.resultFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  } catch (error) {
    process.stderr.write(`[bridge] 写结果失败: ${error.message}\n`);
  }
  app.exit(code);
}

process.on("uncaughtException", (error) => {
  log("uncaughtException:", error && (error.stack || error.message || String(error)));
  result.notes.push(`uncaught: ${error && error.message}`);
  finish(1);
});

/* ---------------------------------------------------------------- auth_data 探针 */

function probeAuth(ses, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    let request = null;
    let timer = null;
    const done = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => {
      try {
        if (request) request.abort();
      } catch {}
      done({ ok: false, reason: "timeout" });
    }, timeoutMs);
    try {
      request = net.request({
        method: "POST",
        url: AUTH_URL,
        session: ses,
        useSessionCookies: true,
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          Origin: CHANNELS_ORIGIN,
          Referer: `${CHANNELS_ORIGIN}/platform/post/list`,
        },
      });
    } catch (error) {
      return done({ ok: false, reason: `create_failed:${error.message}` });
    }
    request.on("redirect", (statusCode, method, redirectUrl) => {
      if (LOGIN_URL_RE.test(String(redirectUrl))) {
        try {
          request.abort();
        } catch {}
        return done({ ok: true, loggedIn: false, errCode: null, reason: "redirect_login", statusCode });
      }
      try {
        request.followRedirect();
      } catch {
        done({ ok: false, reason: "follow_failed" });
      }
    });
    request.on("response", (response) => {
      let raw = "";
      response.on("data", (chunk) => {
        raw += chunk;
      });
      response.on("end", () => {
        let payload = null;
        try {
          payload = JSON.parse(raw);
        } catch {
          return done({
            ok: false,
            reason: "non_json",
            statusCode: response.statusCode,
            contentType: String(response.headers?.["content-type"] || ""),
          });
        }
        const code = payload.errCode != null ? payload.errCode : payload.errcode;
        done({ ok: true, loggedIn: Number(code) === 0, errCode: Number(code), statusCode: response.statusCode });
      });
    });
    request.on("error", (error) => done({ ok: false, reason: `error:${error && error.message}` }));
    request.write("{}");
    request.end();
  });
}

/* ---------------------------------------------------------------- cookie 工具 */

function cookieHostMatches(hostKey, host) {
  const h = String(hostKey || "").replace(/^\./, "");
  return h === host || h.endsWith(`.${host}`);
}

/** 带货助手的会话 cookie：talent_token / talent_rand / talent_magic（及 biz_ 变体） */
const STORE_SESSION_RE = /^(talent|biz)_(token|rand|magic)$/;

async function storeCookies(ses) {
  const cookies = await ses.cookies.get({});
  return cookies.filter((c) => cookieHostMatches(c.domain, "store.weixin.qq.com"));
}

function describeCookie(c) {
  return {
    domain: c.domain,
    name: c.name,
    hostOnly: Boolean(c.hostOnly),
    path: c.path,
    expirationDate: c.expirationDate != null ? c.expirationDate : null,
    session: c.session === true || c.expirationDate == null,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: c.sameSite || null,
    valueLen: c.value ? c.value.length : 0,
  };
}

/**
 * 把 store 的 session cookie 补上明确过期时间再写回同一个 partition。
 * Chromium 把没有 expires 的 cookie 当 session cookie，进程退出即丢；
 * 补上 expirationDate 后才会随 Cookies SQLite 落盘，重启后锚还在。
 */
async function persistStoreCookies(ses, days = 30) {
  const all = await storeCookies(ses);
  const targets = all.filter((c) => STORE_SESSION_RE.test(String(c.name || "")));
  const out = [];
  const expiresAt = Date.now() + days * 86400 * 1000;
  for (const c of targets) {
    const already = c.expirationDate != null && c.expirationDate * 1000 > Date.now() + 86400 * 1000;
    if (already) {
      out.push({ name: c.name, action: "keep", expirationDate: c.expirationDate });
      continue;
    }
    const domain = String(c.domain || "").replace(/^\./, "");
    const payload = {
      url: `https://${domain}${c.path || "/"}`,
      name: c.name,
      value: c.value,
      path: c.path || "/",
      httpOnly: Boolean(c.httpOnly),
      secure: c.secure !== false,
      expirationDate: Math.floor(expiresAt / 1000),
    };
    if (c.sameSite) {
      payload.sameSite = { strict: "strict", lax: "lax", no_restriction: "no_restriction" }[c.sameSite] || c.sameSite;
    }
    if (c.hostOnly === false || String(c.domain || "").startsWith(".")) payload.domain = c.domain;
    try {
      await ses.cookies.set(payload);
      out.push({ name: c.name, action: "persisted", expiresAt });
    } catch (error) {
      out.push({ name: c.name, action: "failed", error: error && error.message });
    }
  }
  if (targets.length) {
    try {
      await ses.cookies.flushStore();
    } catch {}
    try {
      await Promise.resolve(ses.flushStorageData());
    } catch {}
  }
  return { matched: targets.length, items: out };
}

/* ---------------------------------------------------------------- 网络抓包 */

function startNetworkCapture(webContents, sink) {
  try {
    webContents.debugger.attach("1.3");
  } catch (error) {
    sink.attachError = error.message;
    return { detach() {} };
  }
  const send = (method, params, cb) => {
    try {
      webContents.debugger.sendCommand(method, params, cb);
    } catch {}
  };
  send("Network.enable");

  const onMessage = (event, method, params) => {
    try {
      if (method === "Network.requestWillBeSent") {
        const url = String(params?.request?.url || "");
        const host = hostOf(url);
        if (!/weixin\.qq\.com$/.test(host)) return;
        const hit = WATCHED.find((k) => url.includes(k));
        sink.requests.push({ host, url: redactUrl(url), method: params.request.method, watched: hit || null, at: Date.now() });
        if (sink.requests.length > 600) sink.requests.splice(0, 100);
      } else if (method === "Network.responseReceived") {
        const url = String(params?.response?.url || "");
        const host = hostOf(url);
        if (!/weixin\.qq\.com$/.test(host)) return;
        const hit = WATCHED.find((k) => url.includes(k));
        sink.responses.push({ host, url: redactUrl(url), status: params.response.status, watched: hit || null, at: Date.now() });
        if (hit) {
          // 抓响应体，只留 errCode / errMsg / 顶层 key；可能含 token 的字段只留长度与打码值
          send("Network.getResponseBody", { requestId: params.requestId }, (err, body) => {
            if (err || !body) return;
            let text = body.body || "";
            if (body.base64Encoded) {
              try {
                text = Buffer.from(text, "base64").toString("utf8");
              } catch {
                text = "";
              }
            }
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            const entry = { name: hit, url: redactUrl(url), status: params.response.status, at: Date.now() };
            if (parsed && typeof parsed === "object") {
              entry.errCode =
                parsed.errCode != null ? parsed.errCode : parsed.errcode != null ? parsed.errcode : parsed.respStatusCode ?? null;
              entry.errMsg = String(parsed.errMsg || parsed.msg || parsed.message || "").slice(0, 120);
              entry.keys = Object.keys(parsed).slice(0, 12);
              if (parsed.code) entry.codeMask = maskValue(parsed.code);
              if (parsed.token) entry.tokenMask = maskValue(parsed.token);
              const dl = parsed.data && typeof parsed.data === "object" ? parsed.data : null;
              if (dl) {
                entry.dataKeys = Object.keys(dl).slice(0, 12);
                if (dl.accessToken) entry.accessTokenMask = maskValue(dl.accessToken);
                if (dl.code) entry.dataCodeMask = maskValue(dl.code);
              }
            } else {
              entry.textLen = text.length;
            }
            sink.watched.push(entry);
            if (sink.watched.length > 60) sink.watched.splice(0, 20);
          });
        }
        if (sink.responses.length > 600) sink.responses.splice(0, 100);
      } else if (method === "Network.responseReceivedExtraInfo") {
        const headers = params?.headers || {};
        const setCookie = headers["set-cookie"] || headers["Set-Cookie"] || "";
        if (!setCookie) return;
        const joined = Array.isArray(setCookie) ? setCookie.join(";") : String(setCookie);
        sink.extraInfo.push({
          statusCode: params.statusCode,
          at: Date.now(),
          setCookieCount: Array.isArray(setCookie) ? setCookie.length : 1,
          mentionsSessionid: /sessionid/i.test(joined),
          mentionsStore: /talent_|biz_/i.test(joined),
        });
        if (sink.extraInfo.length > 200) sink.extraInfo.splice(0, 50);
      }
    } catch {}
  };
  webContents.debugger.on("message", onMessage);
  return {
    detach() {
      try {
        webContents.debugger.removeListener("message", onMessage);
      } catch {}
      try {
        webContents.debugger.detach();
      } catch {}
    },
  };
}

/* ---------------------------------------------------------------- 页面内同源请求 */

/**
 * 在真实页面上下文里用 fetch(credentials:'include') 发同源请求。
 * 不注入任何伪造 UA / Referer —— 完全走浏览器自己的请求头。
 */
async function inPageJson(win, url, { method = "GET", body = null, headers = null } = {}) {
  const started = Date.now();
  const out = await win.webContents.executeJavaScript(
    `(async () => {
      try {
        const init = { method: ${JSON.stringify(method)}, credentials: 'include',
                       headers: Object.assign({ Accept: 'application/json, text/plain, */*' },
                         ${JSON.stringify(headers || {})}) };
        ${body ? `init.headers['Content-Type'] = 'application/json'; init.body = ${JSON.stringify(JSON.stringify(body))};` : ""}
        const res = await fetch(${JSON.stringify(url)}, init);
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        return JSON.stringify({ status: res.status, ok: res.ok,
          contentType: res.headers.get('content-type') || '',
          textLen: text.length, textHead: text.slice(0, 240), json });
      } catch (e) {
        return JSON.stringify({ error: String((e && e.message) || e) });
      }
    })()`,
    true
  );
  let parsed = null;
  try {
    parsed = JSON.parse(out);
  } catch {
    parsed = { error: "unparsable-result" };
  }
  return { ...parsed, url: redactUrl(url), ms: Date.now() - started };
}

/** 从 getBindChannelList 结果里挑出目标视频号 */
function pickFinder(json, hint, accountHint = "") {
  const list = (json && (json.finderList || (json.data && json.data.finderList))) || [];
  if (!Array.isArray(list) || !list.length) return { list: [], picked: null, hintMatched: false };
  const flat = list.map((f) => ({
    finderUsername: f.finderUsername || f.username || f.finder_username || "",
    nickname: f.nickname || f.nickName || f.name || "",
    bindStatus: f.bindStatus != null ? f.bindStatus : null,
    otherKeys: Object.keys(f).slice(0, 12),
  }));
  const h = String(hint || "").trim();
  const ah = String(accountHint || "").trim();
  let picked = null;
  if (h) {
    picked = flat.find((f) => f.finderUsername && f.finderUsername === h) || null;
    if (!picked) picked = flat.find((f) => f.nickname && h.includes(f.nickname)) || null;
  }
  if (!picked && ah) picked = flat.find((f) => f.nickname && ah.includes(f.nickname)) || null;
  if (!picked && flat.length === 1) picked = flat[0];
  return { list: flat, picked, hintMatched: Boolean(picked && h && picked.finderUsername === h) };
}

/* ---------------------------------------------------------------- magic 头 */

/**
 * 带货助手前端（vendor.6eb3915d.chunk.js）的拦截器原文：
 *
 *   ["biz_magic","mcn_magic","talent_magic","wecom_magic"].forEach(name => {
 *     headers[name] = document.cookie 里 name 的值（取不到则 ""）
 *   })
 *
 * 也就是：这些值是**以 cookie 同名做 HTTP Header** 发出去的，不是 query 参数。
 * talent_token / talent_rand 是 httpOnly（JS 读不到），talent_magic 不是 httpOnly
 * —— 这正是双提交 CSRF 的标准形态，也是上轮 "mcn magic invalid" 的根因：
 * 裸 fetch 没带 header。
 */
const MAGIC_HEADER_NAMES = ["biz_magic", "mcn_magic", "talent_magic", "wecom_magic"];

async function readMagicHeaders(win) {
  const raw = await win.webContents.executeJavaScript(
    `(() => {
      const get = (n) => {
        const hit = document.cookie.split('; ').find(c => c.startsWith(n + '='));
        return hit ? hit.split('=').slice(1).join('=') : '';
      };
      const out = {};
      ${JSON.stringify(MAGIC_HEADER_NAMES)}.forEach(n => { out[n] = get(n); });
      out.__hasTalentMagic = document.cookie.indexOf('talent_magic=') >= 0;
      return JSON.stringify(out);
    })()`,
    true
  );
  let parsed = {};
  try {
    parsed = JSON.parse(raw);
  } catch {}
  const hasTalentMagic = Boolean(parsed.__hasTalentMagic);
  delete parsed.__hasTalentMagic;
  const present = Object.keys(parsed).filter((k) => parsed[k]);
  return {
    headers: {
      ...parsed,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    },
    meta: {
      hasTalentMagic,
      readable: present,
      lengths: Object.fromEntries(MAGIC_HEADER_NAMES.map((n) => [n, (parsed[n] || "").length])),
      masked: parsed.talent_magic ? maskValue(parsed.talent_magic).masked : null,
    },
  };
}

/* ---------------------------------------------------------------- 空白分区换票 */

const BLANK_PARTITION = "persist:zen-talent-bridge-code-verify";

/**
 * 用一枚 code 在「纯空白分区」里换票：不碰真实分区的 channels sessionid。
 * 只做验证，验证完由上层清理该分区目录。
 */
async function exchangeInBlankPartition(browser, code) {
  const out = { partition: BLANK_PARTITION, steps: {} };
  const ses2 = session.fromPartition(BLANK_PARTITION);
  const sink2 = { requests: [], responses: [], extraInfo: [], watched: [], attachError: null };
  const win2 = new BrowserWindow({
    show: false,
    width: 1000,
    height: 760,
    webPreferences: {
      partition: BLANK_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const capture2 = startNetworkCapture(win2.webContents, sink2);
  try {
    if (CFG.ua) {
      try {
        win2.webContents.setUserAgent(CFG.ua);
      } catch {}
      try {
        const p2 = await pie.getPage(browser, win2);
        await p2.setUserAgent(CFG.ua);
      } catch {}
    }
    const before = (await ses2.cookies.get({})).length;
    out.steps.cookiesBefore = before;

    const target = `${CHANNELS_PLATFORM}?external_token=${encodeURIComponent(code)}&external_scene=8&external_type=8`;
    log("[blank] 空白分区打开 external_token 链接");
    await loadUrl(win2, target, {}, 30000);

    let auth = null;
    for (let i = 0; i < 10; i++) {
      await sleep(2000);
      auth = await probeAuth(ses2);
      log(`[blank] 轮询 ${i + 1}：${redactUrl(win2.webContents.getURL())} loggedIn=${auth.loggedIn === true} errCode=${auth.errCode != null ? auth.errCode : "null"}`);
      if (auth.loggedIn === true) break;
    }
    out.steps.finalUrl = redactUrl(win2.webContents.getURL());
    out.steps.auth = {
      loggedIn: auth ? auth.loggedIn === true : false,
      errCode: auth && auth.errCode != null ? auth.errCode : null,
      reason: auth ? auth.reason || null : null,
    };

    try {
      await ses2.cookies.flushStore();
    } catch {}
    const all = await ses2.cookies.get({});
    out.steps.cookiesAfter = all.length;
    out.steps.channels = all
      .filter((c) => cookieHostMatches(c.domain, "channels.weixin.qq.com"))
      .map(describeCookie);
    out.steps.sessionid = out.steps.channels.find((c) => c.name === "sessionid") || null;
    out.ok = Boolean(out.steps.auth.loggedIn && out.steps.sessionid);
  } catch (error) {
    out.error = error && (error.stack || error.message);
  } finally {
    capture2.detach();
    out.network = { watched: sink2.watched, extraInfo: sink2.extraInfo.slice(-20) };
    try {
      win2.destroy();
    } catch {}
  }
  return out;
}

/* ---------------------------------------------------------------- 自检 */

/**
 * 免扫码模式：完全复用 partition 里已落盘的 talent_* 会话，隐藏窗口，只发只读/换票请求。
 * 全程不写 store cookie、不碰 channels sessionid（换票在纯空白分区做）。
 */
async function runReuseStoreCookie() {
  let browser = null;
  try {
    browser = await pie.connect(app, puppeteer);
  } catch (error) {
    result.bridge = { ok: false, result: "pie_connect_failed" };
    log("pie.connect 失败:", error && error.message);
    return finish(1);
  }

  const ses = session.fromPartition(CFG.partition);
  const before = await storeCookies(ses);
  const anchors = before.filter((c) => STORE_SESSION_RE.test(String(c.name || "")));
  result.store = { reuse: true, anchorsBefore: anchors.map(describeCookie) };
  log(`复用会话：store cookie ${before.length} 个，其中锚 ${anchors.length} 个（${anchors.map((c) => c.name).join(", ")}）`);
  if (!anchors.length) {
    result.bridge = { ok: false, result: "no_store_anchor" };
    log("partition 里没有 talent_* 锚 cookie，无法免扫码");
    return finish(1);
  }

  const sink = { requests: [], responses: [], extraInfo: [], watched: [], attachError: null };
  const win = new BrowserWindow({
    show: false,
    width: 1180,
    height: 830,
    webPreferences: {
      partition: CFG.partition,
      contextIsolation: true,
      nodeIntegration: false,
      webViewTag: false,
      backgroundThrottling: false,
    },
  });
  const capture = startNetworkCapture(win.webContents, sink);
  try {
    if (CFG.ua) {
      try {
        win.webContents.setUserAgent(CFG.ua);
      } catch {}
      try {
        const pg = await pie.getPage(browser, win);
        await pg.setUserAgent(CFG.ua);
      } catch (error) {
        log("reuse: getPage/setUserAgent 失败:", error && error.message);
      }
    }

    log("reuse: 加载 /talent/home 验证跨重启是否仍在线");
    await loadUrl(win, TALENT_HOME, {}, 30000);
    await sleep(2500);
    const finalUrl = win.webContents.getURL();
    const onLoginPage = /login|passport/i.test(finalUrl);
    result.store.finalUrl = redactUrl(finalUrl);
    result.store.online = !onLoginPage;
    log(`reuse: 落地 ${redactUrl(finalUrl)} → ${onLoginPage ? "疑似登录页" : "已登录"}`);
    if (onLoginPage) {
      result.bridge = { ok: false, result: "store_session_expired" };
      return finish(1);
    }

    /* magic 头 */
    const magic = await readMagicHeaders(win);
    result.magic = magic.meta;
    log(
      `reuse: magic headers → talent_magic=${magic.meta.hasTalentMagic ? magic.meta.masked : "(JS 读不到)"} 可读=${magic.meta.readable.join(",") || "无"}`
    );

    /* getBindChannelList */
    const bind = await inPageJson(win, API_BIND_CHANNELS, { headers: magic.headers });
    const picked = pickFinder(bind.json, CFG.finderUsernameHint, CFG.accountNameHint);
    result.codePath = {
      bindChannels: {
        status: bind.status != null ? bind.status : null,
        ok: bind.ok != null ? bind.ok : null,
        error: bind.error || null,
        errCode:
          bind.json && (bind.json.errCode != null || bind.json.respStatusCode != null)
            ? bind.json.errCode ?? bind.json.respStatusCode ?? null
            : null,
        errMsg: bind.json ? String(bind.json.errMsg || bind.json.msg || "").slice(0, 140) : null,
        keys: bind.json && typeof bind.json === "object" ? Object.keys(bind.json).slice(0, 12) : [],
        finderCount: picked.list.length,
        finders: picked.list.map((f) => ({
          finderUsernameMask: maskValue(f.finderUsername),
          nickname: f.nickname || null,
          otherKeys: f.otherKeys,
        })),
        pickedMask: picked.picked ? maskValue(picked.picked.finderUsername) : null,
        pickedNickname: picked.picked ? picked.picked.nickname : null,
        hintMatched: picked.hintMatched,
      },
    };
    log(
      `reuse: getBindChannelList status=${bind.status != null ? bind.status : "-"} errCode=${result.codePath.bindChannels.errCode ?? "-"} finder=${picked.list.length} 个`
    );

    /* genSkipFinderPlatformCode */
    const finder = (picked.picked && picked.picked.finderUsername) || CFG.finderUsernameHint || "";
    const attempts = [];
    let code = null;
    const plan = [];
    if (finder) plan.push({ label: "toFinderusername", query: `?toFinderusername=${encodeURIComponent(finder)}` });
    plan.push({ label: "empty", query: "" });

    for (const step of plan) {
      if (code) break;
      if (attempts.length) await sleep(2100);
      const res = await inPageJson(win, API_SKIP_CODE + step.query, { headers: magic.headers });
      const json = res.json || {};
      const got = json.code || json.token || (json.data && (json.data.code || json.data.token)) || null;
      attempts.push({
        params: step.label,
        status: res.status != null ? res.status : null,
        errCode: json.errCode != null ? json.errCode : json.respStatusCode != null ? json.respStatusCode : null,
        errMsg: String(json.errMsg || json.msg || json.message || "").slice(0, 140),
        keys: Object.keys(json).slice(0, 12),
        dataKeys: json.data && typeof json.data === "object" ? Object.keys(json.data).slice(0, 12) : [],
        codeMask: got ? maskValue(got) : null,
        textHead: res.textHead || null,
      });
      log(
        `reuse: genSkipFinderPlatformCode[${step.label}] status=${res.status} errCode=${json.errCode ?? json.respStatusCode ?? "-"} ${
          json.errMsg || json.msg || ""
        }${got ? ` code=${maskValue(got).masked}` : ""}`
      );
      if (got) code = got;
    }
    result.codePath.skipCode = { finderUsedMask: finder ? maskValue(finder).masked : null, attempts, gotCode: Boolean(code) };

    /* 空白分区换票 */
    if (code) {
      result.codeExchange = await exchangeInBlankPartition(browser, code);
      log(
        `reuse: 空白分区换票 → ok=${result.codeExchange.ok} auth=${result.codeExchange.steps.auth ? result.codeExchange.steps.auth.loggedIn : "?"} sessionidLen=${
          result.codeExchange.steps.sessionid ? result.codeExchange.steps.sessionid.valueLen : "无"
        }`
      );
    } else {
      log("reuse: 没拿到 code，跳过空白分区换票");
    }

    result.bridge = {
      ok: Boolean(result.codeExchange && result.codeExchange.ok),
      result: result.codeExchange && result.codeExchange.ok ? "code_exchange_ok" : code ? "code_exchange_failed" : "skip_code_failed",
    };
    return finish(result.bridge.ok ? 0 : 2);
  } catch (error) {
    log("reuse 异常:", error && (error.stack || error.message));
    result.bridge = { ok: false, result: "worker_error" };
    return finish(1);
  } finally {
    capture.detach();
    result.network = { requests: sink.requests, responses: sink.responses, extraInfo: sink.extraInfo.slice(-20), watched: sink.watched };
    try {
      win.destroy();
    } catch {}
  }
}

async function runSelftest() {
  const out = {
    selftest: true,
    ok: true,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    userData: app.getPath("userData"),
    partition: CFG.partition,
    steps: {},
  };
  try {
    // 1) pie.connect 必须在建窗之前
    const browser = await pie.connect(app, puppeteer);
    out.steps.pieConnectBeforeWindow = Boolean(browser);

    // 2) 建窗（backgroundThrottling:false）+ getPage
    const win = new BrowserWindow({
      show: false,
      width: 900,
      height: 700,
      webPreferences: {
        partition: CFG.partition,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const page = await pie.getPage(browser, win);
    out.steps.pieGetPage = Boolean(page);
    out.steps.backgroundThrottling = win.webContents.getBackgroundThrottling();

    // 3) UA 覆写是否落到 navigator.userAgent
    if (CFG.ua && page) {
      await page.setUserAgent(CFG.ua);
      await win.webContents.loadURL("about:blank");
      await sleep(400);
      const ua = await win.webContents.executeJavaScript("navigator.userAgent", true);
      out.steps.uaRequested = maskValue(CFG.ua).masked;
      out.steps.uaEffective = String(ua || "").includes("MicroMessenger");
      out.steps.uaTail = String(ua || "").slice(-48);
    }

    // 4) 模拟一个 session cookie → 补过期时间 → 读回（Node 侧退出后再查 SQLite）
    const ses = session.fromPartition(CFG.partition);
    const probeName = "talent_token";
    const probeValue = "selftest-" + Date.now();
    const expiresAt = Math.floor((Date.now() + 30 * 86400 * 1000) / 1000);
    await ses.cookies.set({
      url: "https://store.weixin.qq.com/",
      name: probeName,
      value: probeValue,
      path: "/",
      secure: true,
      httpOnly: true,
      expirationDate: expiresAt,
    });
    await ses.cookies.flushStore();
    try {
      await Promise.resolve(ses.flushStorageData());
    } catch {}
    const back = (await ses.cookies.get({ url: "https://store.weixin.qq.com/" })).filter((c) => c.name === probeName);
    out.steps.cookieWritten = back.length;
    out.steps.cookieExpirationDate = back[0] && back[0].expirationDate != null ? back[0].expirationDate : null;
    out.steps.cookieHasExpires = Boolean(back[0] && back[0].expirationDate != null);
    out.steps.cookieValueLen = back[0] && back[0].value ? back[0].value.length : 0;

    try {
      win.destroy();
    } catch {}
    try {
      if (browser && typeof browser.disconnect === "function") browser.disconnect();
    } catch {}
  } catch (error) {
    out.ok = false;
    out.error = error && (error.stack || error.message);
  }
  result = { ...result, selftest: out, bridge: { ok: out.ok, result: "selftest" } };
  log(
    `selftest: ok=${out.ok} pieConnect=${out.steps.pieConnectBeforeWindow} throttle=${out.steps.backgroundThrottling} uaEffective=${out.steps.uaEffective} cookieHasExpires=${out.steps.cookieHasExpires}`
  );
  return finish(out.ok ? 0 : 1);
}

/* ---------------------------------------------------------------- 主流程 */

async function main() {
  await pieReady;
  await app.whenReady();
  if (CFG.selftest) return runSelftest();
  if (CFG.reuseStoreCookie) return runReuseStoreCookie();

  // pie.connect 必须在建窗前完成，否则 getPage 会报 Unable to find puppeteer Page
  let browser = null;
  try {
    browser = await pie.connect(app, puppeteer);
  } catch (error) {
    log("pie.connect 失败:", error && error.message);
    result.bridge = { ok: false, result: "pie_connect_failed" };
    return finish(1);
  }

  const ses = session.fromPartition(CFG.partition);
  const sink = { requests: [], responses: [], extraInfo: [], watched: [], attachError: null };

  const win = new BrowserWindow({
    width: 1180,
    height: 830,
    show: true,
    focusable: true,
    title: `带货助手换票实测 ${CFG.partition}`,
    autoHideMenuBar: true,
    webPreferences: {
      partition: CFG.partition,
      contextIsolation: true,
      nodeIntegration: false,
      webViewTag: false,
      devTools: true,
      // 关键：不打这个开关，窗口被遮挡时定时器/网络会被节流，
      // 登录页二维码 iframe 会卡在「加载失败，点击重试」
      backgroundThrottling: false,
    },
  });
  win.show();
  win.focus();

  let page = null;
  try {
    page = await pie.getPage(browser, win);
  } catch (error) {
    log("pie.getPage 失败:", error && error.message);
  }
  const uaApplied = { requested: Boolean(CFG.ua), page: false, webContents: false };
  if (CFG.ua) {
    try {
      if (page) {
        await page.setUserAgent(CFG.ua);
        uaApplied.page = true;
      }
    } catch (error) {
      log("page.setUserAgent 失败:", error && error.message);
    }
    try {
      win.webContents.setUserAgent(CFG.ua);
      uaApplied.webContents = true;
    } catch (error) {
      log("webContents.setUserAgent 失败:", error && error.message);
    }
  }

  const popups = [];
  try {
    win.webContents.setWindowOpenHandler(({ url }) => {
      popups.push(redactUrl(url));
      log("拦截 window.open →", redactUrl(url));
      return { action: "deny" };
    });
  } catch {}

  const capture = startNetworkCapture(win.webContents, sink);
  if (sink.attachError) log("debugger 附加失败（网络抓包不可用）:", sink.attachError);

  result.uaApplied = uaApplied;
  result.backgroundThrottling = win.webContents.getBackgroundThrottling();

  /* ---- 1) 打开带货助手 ---- */
  const storeAttempts = [];
  for (const url of CFG.storeUrls) {
    log("打开", url);
    await loadUrl(win, url, {}, 30000);
    await sleep(2500);
    const finalUrl = win.webContents.getURL();
    let body = "";
    try {
      body = await win.webContents.executeJavaScript(
        "(document.body && document.body.innerText || '').replace(/\\s+/g,' ').slice(0,300)",
        true
      );
    } catch {}
    const denied = /无权限|暂无权限|没有权限|无法访问|页面找不到了/.test(body);
    storeAttempts.push({ requested: redactUrl(url), finalUrl: redactUrl(finalUrl), denied, snippet: body.slice(0, 120) });
    log(`  → ${redactUrl(finalUrl)}${denied ? "（疑似无权限）" : ""}`);
    if (!denied) break;
  }
  result.store = { attempts: storeAttempts };

  /* ---- 2) 等扫码 ---- */
  const deadline = Date.now() + CFG.timeoutMs;
  let cookies = [];
  let loginDetected = false;
  let confirmSeen = false;
  let lastHint = 0;
  let lastNames = "";

  while (Date.now() < deadline) {
    cookies = await storeCookies(ses);
    const hasSession = cookies.some((c) => c.value && STORE_SESSION_RE.test(String(c.name || "")));
    if (hasSession) {
      loginDetected = true;
      break;
    }
    if (CFG.loginDetect === "manual" && fs.existsSync(CFG.confirmFile)) {
      confirmSeen = true;
      loginDetected = true;
      break;
    }
    const names = cookies.map((c) => c.name).sort().join(",");
    if (names !== lastNames) {
      lastNames = names;
      log(`已发现 store cookie：${names || "（无）"}`);
    }
    if (Date.now() - lastHint > 15000) {
      lastHint = Date.now();
      log(`等待扫码中… 剩余 ${Math.round((deadline - Date.now()) / 1000)}s | 当前页 ${redactUrl(win.webContents.getURL())}`);
    }
    await sleep(2000);
  }

  if (!loginDetected) {
    result.bridge = { ok: false, result: "store_login_timeout" };
    result.store = { ...result.store, cookies: cookies.map(describeCookie), loginDetected: false };
    capture.detach();
    await maybeFallback(win, ses, "带货助手扫码超时");
    return finish(1);
  }

  result.store = {
    ...result.store,
    loginDetected: true,
    detectMode: confirmSeen ? "manual" : "auto",
    cookiesBeforePersist: cookies.map(describeCookie),
  };
  log(`带货助手已登录（${confirmSeen ? "手动确认" : "cookie 自动检测"}），store cookie ${cookies.length} 个`);

  /* ---- 3) session cookie 持久化 ---- */
  const persist = await persistStoreCookies(ses, CFG.cookieDays || 30);
  result.store.persist = persist;
  log(`session cookie 持久化：匹配 ${persist.matched} 个 → ${persist.items.map((i) => `${i.name}:${i.action}`).join(", ") || "无"}`);
  result.store.cookiesAfterPersist = (await storeCookies(ses)).map(describeCookie);

  await sleep(1200); // 等 /talent/home SSR 渲染稳定再发站内请求

  // 站内请求必须是 store 同源；如果扫码后被带到别的域，先回 /talent/home
  const hostNow = hostOf(win.webContents.getURL());
  if (hostNow !== "store.weixin.qq.com") {
    log(`当前不在 store 域（${hostNow || "?"}），回到 /talent/home 再发站内请求`);
    await loadUrl(win, TALENT_HOME, {}, 25000);
    await sleep(1500);
  }

  /* ---- 4) 读绑定视频号 ---- */
  const bind = await inPageJson(win, API_BIND_CHANNELS);
  const picked = pickFinder(bind.json, CFG.finderUsernameHint, CFG.accountNameHint);
  result.codePath = {
    bindChannels: {
      status: bind.status != null ? bind.status : null,
      ok: bind.ok != null ? bind.ok : null,
      error: bind.error || null,
      errCode:
        bind.json && (bind.json.errCode != null || bind.json.respStatusCode != null)
          ? bind.json.errCode ?? bind.json.respStatusCode ?? null
          : null,
      errMsg: bind.json ? String(bind.json.errMsg || bind.json.msg || "").slice(0, 120) : null,
      keys: bind.json && typeof bind.json === "object" ? Object.keys(bind.json).slice(0, 12) : [],
      finderCount: picked.list.length,
      finders: picked.list.map((f) => ({
        finderUsernameMask: maskValue(f.finderUsername),
        nickname: f.nickname || null,
        otherKeys: f.otherKeys,
      })),
      pickedMask: picked.picked ? maskValue(picked.picked.finderUsername) : null,
      pickedNickname: picked.picked ? picked.picked.nickname : null,
      hintMatched: picked.hintMatched,
    },
  };
  log(
    `getBindChannelList：status=${bind.status != null ? bind.status : "-"} finder=${picked.list.length} 个${
      picked.picked ? `，选中 ${maskValue(picked.picked.finderUsername).masked}` : ""
    }`
  );

  /* ---- 5) 取 code ---- */
  const finder = (picked.picked && picked.picked.finderUsername) || CFG.finderUsernameHint || "";
  const codeAttempts = [];
  let code = null;
  const paramsToTry = [];
  if (finder) paramsToTry.push({ label: "toFinderusername", query: `?toFinderusername=${encodeURIComponent(finder)}` });
  paramsToTry.push({ label: "empty", query: "" });

  for (const attempt of paramsToTry) {
    if (code) break;
    if (codeAttempts.length) await sleep(2100); // 低频：每步 ≥2s
    const res = await inPageJson(win, API_SKIP_CODE + attempt.query);
    const json = res.json || {};
    const got = json.code || json.token || (json.data && (json.data.code || json.data.token)) || null;
    const entry = {
      params: attempt.label,
      status: res.status != null ? res.status : null,
      ok: res.ok != null ? res.ok : null,
      error: res.error || null,
      errCode: json.errCode != null ? json.errCode : json.respStatusCode != null ? json.respStatusCode : null,
      errMsg: String(json.errMsg || json.msg || json.message || "").slice(0, 140),
      keys: Object.keys(json).slice(0, 12),
      dataKeys: json.data && typeof json.data === "object" ? Object.keys(json.data).slice(0, 12) : [],
      codeMask: got ? maskValue(got) : null,
      textHead: res.textHead || null,
    };
    codeAttempts.push(entry);
    log(
      `genSkipFinderPlatformCode[${attempt.label}]：status=${entry.status} errCode=${entry.errCode != null ? entry.errCode : "-"} ${
        entry.errMsg || ""
      }${got ? ` code=${entry.codeMask.masked}` : ""}`
    );
    if (got) code = got;
  }
  result.codePath.skipCode = {
    finderUsedMask: finder ? maskValue(finder).masked : null,
    attempts: codeAttempts,
    gotCode: Boolean(code),
  };

  /* ---- 6) 用 code 换视频号会话 ---- */
  const beforeAuth = await probeAuth(ses);
  result.codePath.authBefore = {
    loggedIn: beforeAuth.loggedIn === true,
    errCode: beforeAuth.errCode != null ? beforeAuth.errCode : null,
    reason: beforeAuth.reason || null,
  };
  log(`换票前 auth_data：loggedIn=${beforeAuth.loggedIn === true} errCode=${beforeAuth.errCode != null ? beforeAuth.errCode : "null"}`);

  let exchanged = false;
  if (code) {
    const target = `${CHANNELS_PLATFORM}?external_token=${encodeURIComponent(code)}&external_scene=8&external_type=8`;
    log("带 external_token 打开视频号助手");
    await loadUrl(win, target, {}, 30000);
    for (let i = 0; i < 12; i++) {
      await sleep(2000);
      const auth = await probeAuth(ses);
      if (auth.loggedIn === true) {
        exchanged = true;
        result.codePath.authAfter = { loggedIn: true, errCode: 0, iterations: i + 1 };
        break;
      }
      const finalUrl = win.webContents.getURL();
      if (i === 0 || i === 5) log(`  轮询 ${i + 1}：${redactUrl(finalUrl)} errCode=${auth.errCode != null ? auth.errCode : "null"}`);
      if (i === 11) result.codePath.authAfter = { loggedIn: false, errCode: auth.errCode ?? null, finalUrl: redactUrl(finalUrl) };
    }
  }

  if (exchanged) {
    await persistStoreCookies(ses, CFG.cookieDays || 30); // 再刷一次，确保锚落盘
    await flushSession(ses);
    result.channelsCookies = (await ses.cookies.get({}))
      .filter((c) => cookieHostMatches(c.domain, "channels.weixin.qq.com"))
      .map(describeCookie);
    result.bridge = { ok: true, entry: "external_token", result: "ok" };
    log("换票成功：channels 会话已可用，已 flushStore");
    capture.detach();
    result.network = { requests: sink.requests, responses: sink.responses, extraInfo: sink.extraInfo, watched: sink.watched, popups };
    return finish(0);
  }

  /* ---- 7) 失败：留痕 + 兜底 ---- */
  const direct = await probeAuth(ses);
  await loadUrl(win, CHANNELS_PLATFORM, {}, 20000);
  await sleep(1500);
  const directUrl = win.webContents.getURL();
  result.codePath.directPlatform = {
    finalUrl: redactUrl(directUrl),
    loggedIn: direct.loggedIn === true,
    errCode: direct.errCode != null ? direct.errCode : null,
  };
  log(`直接开 /platform：${redactUrl(directUrl)} errCode=${direct.errCode != null ? direct.errCode : "null"}`);

  result.bridge = { ok: false, result: code ? "external_token_failed" : "skip_code_failed" };
  capture.detach();
  result.network = { requests: sink.requests, responses: sink.responses, extraInfo: sink.extraInfo, watched: sink.watched, popups };
  log("换票未成立：", result.bridge.result);
  await maybeFallback(win, ses, "换票未成立");
  return finish(2);
}

async function flushSession(ses) {
  try {
    await ses.cookies.flushStore();
  } catch (error) {
    log("flushStore 失败:", error && error.message);
  }
  try {
    await Promise.resolve(ses.flushStorageData());
  } catch (error) {
    log("flushStorageData 失败:", error && error.message);
  }
  await sleep(800);
}

/**
 * 换票失败后可选顺手补扫视频号：只导航到登录页并等新 sessionid，
 * 不自动点击、不自动确认；扫不扫由人决定。
 */
async function maybeFallback(win, ses, why) {
  if (!CFG.fallbackSphLogin) {
    result.fallback = { enabled: false, reason: why };
    return;
  }
  log("按 --fallback-sph-login 打开视频号登录页，可顺手补扫");
  win.show();
  win.focus();
  await loadUrl(win, CHANNELS_LOGIN, {}, 25000);
  const before = (await ses.cookies.get({})).filter(
    (c) => cookieHostMatches(c.domain, "channels.weixin.qq.com") && c.name === "sessionid"
  );
  const beforeValue = before[0]?.value || null;
  const deadline = Date.now() + (CFG.fallbackTimeoutMs || 300000);
  let detected = false;
  while (Date.now() < deadline) {
    await sleep(2500);
    const now = (await ses.cookies.get({})).filter(
      (c) => cookieHostMatches(c.domain, "channels.weixin.qq.com") && c.name === "sessionid"
    );
    const value = now[0]?.value || null;
    if (value && value !== beforeValue) {
      const auth = await probeAuth(ses);
      if (auth.loggedIn === true) {
        detected = true;
        break;
      }
    }
  }
  result.fallback = { enabled: true, reason: why, detected };
  if (detected) {
    await flushSession(ses);
    result.channelsCookies = (await ses.cookies.get({}))
      .filter((c) => cookieHostMatches(c.domain, "channels.weixin.qq.com"))
      .map(describeCookie);
    result.bridge = { ok: true, entry: "fallback_sph_scan", result: "ok" };
    log("补扫成功，视频号会话已恢复");
  } else {
    log("补扫未完成（窗口关闭或超时）");
  }
}

main().catch((error) => {
  log("worker 异常:", error && (error.stack || error.message));
  result.bridge = { ok: false, result: "worker_error" };
  result.notes.push(String(error && error.message));
  finish(1);
});
