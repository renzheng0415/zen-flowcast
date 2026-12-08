#!/usr/bin/env node
"use strict";

/**
 * 阶段 2A：视频号 ↔ 微信小店带货助手「借道保活」一次扫码实测 + 会话恢复
 *
 * 目标（扫码 1 次同时完成）：
 *   1. 在目标视频号账号的真实 Electron partition 里登录
 *      https://store.weixin.qq.com/talent（无权限/302 时自动退到 /shop）；
 *   2. 脱敏 dump store 域 cookie 元信息，并枚举页面里所有能跳进
 *      channels.weixin.qq.com 的真实入口（链接/导航/点击后跳转/新窗口/网络 auth 响应）；
 *   3. 任一路径让 /platform 就绪且 auth_data errCode=0 时 flushStore，
 *      对比 sessionid 的 creation_utc 判断「新发 or 旧值」，并更新 status.json 恢复会话；
 *   4. 全部失败时保留 store 会话，输出脱敏报告，可选 --fallback-sph-login 顺手补扫视频号。
 *
 * 默认是 --dry-run：只读自检，不建窗、不写 Cookie/status.json、不联网。
 * 只有显式 --run 才会打开可见窗口（视为操作人本人确认），且会先校验桌面 App 已退出。
 *
 * 用法：
 *   node scripts/verify-talent-bridge.mjs --dry-run
 *   node scripts/verify-talent-bridge.mjs --run --pause-jobs --quit-app
 *   node scripts/verify-talent-bridge.mjs --run --login-detect manual
 *   node scripts/verify-talent-bridge.mjs --run --fallback-sph-login
 *
 * 说明：本脚本不改动 src/ 业务代码，只放在 scripts/ 下，可随时删。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const requireFromHere = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

/* ---------------------------------------------------------------- 常量 */

const HOME = os.homedir();
/** 与 src/main/index.js:56-59 一致：app.name 被强制成 zen-flowcast，userData 因此固定 */
const USER_DATA_DIR = path.join(HOME, "Library", "Application Support", "zen-flowcast");
/** 业务数据根：与 src/main/server/utils.js 的 PERSISTENT_DATA_ROOT("Zen FlowCast") 一致 */
const DATA_ROOT = resolveDataRoot();
const ACCOUNT_DIR = path.join(DATA_ROOT, "data", "account");
const DATA_STATS_DIR = path.join(USER_DATA_DIR, "data-stats");
const KEEPALIVE_DIR = path.join(USER_DATA_DIR, "keepalive");
const STATUS_FILE = path.join(KEEPALIVE_DIR, "status.json");
const REPORT_DIR = path.join(HOME, "Library", "Logs", "zen-flowcast", "verify-talent-bridge");

const PT = "视频号";
const TARGET_PHONES = process.env.ZEN_TALENT_PHONE ? [process.env.ZEN_TALENT_PHONE] : [];

const CHANNELS_HOST = "channels.weixin.qq.com";
const CHANNELS_PLATFORM = `https://${CHANNELS_HOST}/platform`;
const CHANNELS_LOGIN = `https://${CHANNELS_HOST}/login.html`;
const STORE_HOST = "store.weixin.qq.com";
const STORE_URLS = ["https://store.weixin.qq.com/talent", "https://store.weixin.qq.com/shop"];

const SQLITE3 = "/usr/bin/sqlite3";
/** 安装目录里 App 的 bundle 名有 "Zen FlowCast.app" / "Zen Flow Cast.app" 两种历史写法 */
function resolveDesktopApp() {
  const direct = [
    "/Applications/Zen FlowCast.app",
    "/Applications/Zen Flow Cast.app",
  ];
  for (const p of direct) if (dirExists(p)) return p;
  try {
    for (const name of fs.readdirSync("/Applications")) {
      if (/^Zen\s*Flow\s*Cast\.app$/i.test(name) || /^Zen.*FlowCast\.app$/i.test(name)) {
        return path.join("/Applications", name);
      }
    }
  } catch {}
  return direct[0];
}
const DESKTOP_APP = resolveDesktopApp();
const DESKTOP_BIN = path.join(DESKTOP_APP, "Contents", "MacOS", "zen-flowcast");
const LAUNCHD_LABELS = ["com.zenflowcast.keepalive", "com.zenflowcast.stats-sync"];
const WORKER_REL = "scripts/lib/talent-bridge-worker.cjs";
const ASAR_CLI = path.join(REPO_ROOT, "node_modules", ".bin", "asar");

const COOKIE_SQL = [
  "select host_key, name, path, creation_utc, last_access_utc, expires_utc,",
  "  is_persistent, has_expires, is_secure, is_httponly,",
  "  length(value) as value_len, length(encrypted_value) as enc_len",
  "from cookies order by host_key, name",
].join(" ");

/* ---------------------------------------------------------------- 小工具 */

function resolveDataRoot() {
  // 仓库 utils.js 里常量是 "Zen FlowCast"；历史上也有 "Zen Flow Cast" 写法，两个都试
  const roots = [
    path.join(HOME, "Documents", "Zen FlowCast"),
    path.join(HOME, "Documents", "Zen Flow Cast"),
  ];
  for (const root of roots) {
    if (dirExists(path.join(root, "data", "account"))) return root;
  }
  return roots[0];
}

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
};

const problems = [];
const notes = [];

function say(line = "") {
  process.stdout.write(line + "\n");
}
function head(n, title) {
  say(`\n${C.bold(`[${n}] ${title}`)}`);
}
function ok(msg) {
  say(`  ${C.green("✓")} ${msg}`);
}
function warn(msg) {
  say(`  ${C.yellow("!")} ${msg}`);
  notes.push(msg);
}
function fatal(msg) {
  say(`  ${C.red("✗")} ${msg}`);
  problems.push(msg);
}
function info(msg) {
  say(`  ${C.dim("·")} ${msg}`);
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { __error: error.message };
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Chromium 内部时间：1601-01-01 起的微秒 → 本地时间字符串 */
function chromiumTime(us) {
  const n = Number(us);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = (n / 1e6 - 11644473600) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

/** 普通毫秒时间戳 → 本地时间字符串（status.json 的 firstConfirmedAt/lastOkAt 均是毫秒） */
function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  return new Date(n).toLocaleString("zh-CN", { hour12: false });
}

function hostMatches(hostKey, host) {
  const h = String(hostKey || "").replace(/^\./, "");
  return h === host || h.endsWith(`.${host}`);
}

function sha16(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout: String(r.stdout || ""),
    stderr: String(r.stderr || r.error?.message || ""),
    error: r.error,
  };
}

function fileExists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- 参数 */

const HELP = `阶段 2C：带货助手会话 → 视频号助手会话「纯网页换票」实测

默认（不带 --run）是 --dry-run：只读自检，不建窗、不写 Cookie 与 status.json、不联网。

  --dry-run                 仅自检（默认）
  --run                     真正打开可见窗口，需要扫 1 次码
  --fallback-sph-login      换票失败后，在同一窗口打开视频号登录页顺手补扫（不自动操作）
  --finder <username>       手动指定 finderUsername（默认自动从本地 Local Storage / getBindChannelList 取）
  --cookie-days <n>         store session cookie 持久化天数，默认 30
  --store-url <url>         指定带货助手入口，默认 /talent
  --login-detect <auto|manual>  默认 auto（检测 store 域会话 cookie）；manual 用回车确认
  --pause-jobs              --run 期间 bootout 两个 launchd 定时任务，退出时自动恢复
  --quit-app                --run 前用 osascript 优雅退出桌面 App（含确认弹窗提示）
  --allow-desktop-running   --run 时不强制要求桌面 App 已退出（不推荐，会争抢 profile）
  --use-bundled-electron    用已安装 App 的 Electron 24.8.8 克隆副本运行
  --selftest                只跑运行时自检（pie 顺序 / UA / 不节流 / session cookie 持久化落盘）
  --reuse-store-cookie      免扫码模式：复用已落盘的 talent_* 会话，隐藏窗口，直接换票实测
  --electron-bin <path>     指定 electron 可执行文件
  --phone <phone>           覆盖账号匹配（默认取最新视频号账号，也可用 ZEN_TALENT_PHONE 指定）
  --timeout-sec <n>         扫码等待上限，默认 600
  --report-dir <dir>        报告 JSON 目录（默认 ~/Library/Logs/zen-flowcast/verify-talent-bridge）
  -h, --help`;
function parseArgs(argv) {
  const cfg = {
    run: false,
    storeUrls: [...STORE_URLS],
    loginDetect: "auto",
    fallbackSphLogin: false,
    pauseJobs: false,
    quitApp: false,
    allowDesktopRunning: false,
    useBundledElectron: false,
    electronBin: process.env.ELECTRON_BIN || "",
    phone: "",
    timeoutSec: 600,
    reportDir: REPORT_DIR,
    selftest: false,
    reuseStoreCookie: false,
    finder: "",
    cookieDays: 30,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--run") cfg.run = true;
    else if (a === "--dry-run") cfg.run = false;
    else if (a === "--store-url") cfg.storeUrls = [argv[++i]].filter(Boolean);
    else if (a === "--login-detect") {
      const v = argv[++i];
      if (!["auto", "manual"].includes(v)) throw new Error("--login-detect 只接受 auto|manual");
      cfg.loginDetect = v;
    } else if (a === "--fallback-sph-login") cfg.fallbackSphLogin = true;
    else if (a === "--pause-jobs") cfg.pauseJobs = true;
    else if (a === "--quit-app") cfg.quitApp = true;
    else if (a === "--allow-desktop-running") cfg.allowDesktopRunning = true;
    else if (a === "--use-bundled-electron") cfg.useBundledElectron = true;
    else if (a === "--selftest") cfg.selftest = true;
    else if (a === "--reuse-store-cookie") cfg.reuseStoreCookie = true;
    else if (a === "--electron-bin") cfg.electronBin = argv[++i] || "";
    else if (a === "--phone") cfg.phone = argv[++i] || "";
    else if (a === "--timeout-sec") cfg.timeoutSec = Math.max(30, Number(argv[++i]) || 600);
    else if (a === "--finder") cfg.finder = argv[++i] || "";
    else if (a === "--cookie-days") cfg.cookieDays = Math.min(400, Math.max(1, Number(argv[++i]) || 30));
    else if (a === "--report-dir") cfg.reportDir = path.resolve(argv[++i] || REPORT_DIR);
    else if (a === "-h" || a === "--help") cfg.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  return cfg;
}

/* ---------------------------------------------------------------- 1. 账号记录 */

function loadAccountRecords() {
  if (!dirExists(ACCOUNT_DIR)) return [];
  const rows = [];
  for (const name of fs.readdirSync(ACCOUNT_DIR)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
    const file = path.join(ACCOUNT_DIR, name);
    const list = readJson(file);
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      if (!row || !row.phone || !row.pt) continue;
      rows.push({ ...row, __file: file });
    }
  }
  // 同名记录取最新 createTime（与 accountLookup.listAllAccountRecords 一致）
  const seen = new Map();
  for (const row of rows) {
    const key = `${row.phone}__${row.pt}`;
    const prev = seen.get(key);
    if (!prev || (row.createTime || 0) > (prev.createTime || 0)) seen.set(key, row);
  }
  return [...seen.values()];
}

function pickAccount(records, phoneOverride) {
  const wanted = phoneOverride ? [phoneOverride] : TARGET_PHONES;
  const sph = records.filter((r) => r.pt === PT);
  for (const phone of wanted) {
    const hit = sph.find((r) => r.phone === phone);
    if (hit) return hit;
  }
  return sph.sort((a, b) => (b.createTime || 0) - (a.createTime || 0))[0] || null;
}

/* ---------------------------------------------------------------- 2. partition 推导 */

function localPartitionOf(record) {
  // 与 src/shared/accountIdentity.js:buildAccountPartitionOf 同规则：
  // sanitize(accountKey || phone "-" 前缀) + 平台后缀
  const sanitize = (s) => String(s || "").replace(/[\s\-－—–]+/g, "").trim();
  const key = sanitize(record.accountKey) || sanitize(String(record.phone || "").split("-")[0]);
  return `persist:${key}${PT}`;
}

function resolvePartition(record) {
  let derivedByRepo = null;
  let repoError = null;
  try {
    // 仓库共享模块是 ESM 语法但 package.json 没写 type:module，Node 会打
    // MODULE_TYPELESS_PACKAGE_JSON 警告；这里临时静音，避免污染 dry-run 输出
    const originalEmitWarning = process.emitWarning;
    process.emitWarning = () => {};
    try {
      const shared = requireFromHere(path.join(REPO_ROOT, "src/shared/accountIdentity.js"));
      derivedByRepo = shared.buildAccountPartitionOf(record, PT);
    } finally {
      process.emitWarning = originalEmitWarning;
    }
  } catch (error) {
    repoError = error.message;
  }
  const derivedLocal = localPartitionOf(record);
  return {
    partition: derivedByRepo || derivedLocal,
    derivedByRepo,
    derivedLocal,
    agree: derivedByRepo ? derivedByRepo === derivedLocal : null,
    repoError,
  };
}

/**
 * 取视频号登录用的微信内置 UA。
 * 直接读仓库 src/main/config/ptConfig.js（仓库改 UA 时脚本自动跟随），失败才退回内置常量。
 */
const FALLBACK_SPH_UA =
  "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF";
function resolveSphUA() {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try {
    const mod = requireFromHere(path.join(REPO_ROOT, "src/main/config/ptConfig.js"));
    const cfg = (mod && mod.default) || mod;
    const ua = cfg && cfg["视频号"] && cfg["视频号"].useragent;
    if (ua && /MicroMessenger/.test(ua)) return { ua, source: "ptConfig.视频号.useragent" };
    return { ua: FALLBACK_SPH_UA, source: "fallback(ptConfig 未命中)" };
  } catch (error) {
    return { ua: FALLBACK_SPH_UA, source: `fallback(${error.message.slice(0, 60)})` };
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

/** Chromium 把 partition 名（去掉 persist: 后）按 URL 编码做目录名 */
function partitionDirOf(partition) {
  const name = String(partition).replace(/^persist:/, "");
  return path.join(USER_DATA_DIR, "Partitions", encodeURIComponent(name));
}

/* ---------------------------------------------------------------- 3. Cookie 只读快照 */

function snapshotCookies(partitionDir) {
  const dbPath = path.join(partitionDir, "Cookies");
  if (!fileExists(dbPath)) return { ok: false, reason: `Cookies 不存在：${dbPath}` };
  const tmp = path.join(os.tmpdir(), `zen-talent-cookies-${process.pid}-${Date.now()}.db`);
  try {
    fs.copyFileSync(dbPath, tmp);
    const journal = `${dbPath}-journal`;
    let journalSize = 0;
    try {
      journalSize = fs.statSync(journal).size;
    } catch {
      journalSize = 0;
    }
    const res = run(SQLITE3, ["-json", tmp, COOKIE_SQL]);
    if (!res.ok) return { ok: false, reason: `sqlite3 读取失败：${res.stderr.trim() || res.status}` };
    let rows = [];
    try {
      rows = JSON.parse(res.stdout || "[]");
    } catch (error) {
      return { ok: false, reason: `sqlite3 输出不是 JSON：${error.message}` };
    }
    const map = (r) => ({
      host: r.host_key,
      name: r.name,
      path: r.path,
      hostOnly: String(r.host_key || "").startsWith(".") === false,
      created: chromiumTime(r.creation_utc),
      createdAtUs: Number(r.creation_utc) || 0,
      lastAccess: chromiumTime(r.last_access_utc),
      expires: chromiumTime(r.expires_utc),
      persistent: Number(r.is_persistent) === 1,
      hasExpires: Number(r.has_expires) === 1,
      secure: Number(r.is_secure) === 1,
      httpOnly: Number(r.is_httponly) === 1,
      valueLen: Number(r.value_len) || 0,
      encLen: Number(r.enc_len) || 0,
    });
    const all = rows.map(map);
    return {
      ok: true,
      dbPath,
      journalSize,
      total: all.length,
      channels: all.filter((c) => hostMatches(c.host, CHANNELS_HOST)),
      store: all.filter((c) => hostMatches(c.host, STORE_HOST)),
      weixinDomain: all.filter((c) => String(c.host).replace(/^\./, "") === "weixin.qq.com"),
      all,
      plaintext: all.length > 0 ? all.every((c) => c.encLen === 0 && c.valueLen > 0) : null,
    };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** 账号值打码：前 6 后 4（finderUsername 只用这种方式展示） */
function maskFinder(v) {
  const s = String(v || "");
  if (!s) return "";
  if (s.length <= 14) return `${s.slice(0, 3)}…${s.slice(-3)}`;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/**
 * 从本机既有合法数据里找视频号 finderUsername（v2_…@finder）。
 * 只看两类相对稳定的来源：
 *   1) 该 partition 的 Local Storage / leveldb（登录页会把 finder_username 写进 localStorage）
 *   2) data-stats 里曾经落过的 finderUsername 字段
 * 只做只读正则匹配，不解析 snappy 块。
 */
function discoverFinderUsername(partitionDir, dataStatsDir) {
  const found = new Map(); // value -> sources[]
  const add = (value, source) => {
    if (!value) return;
    const clean = String(value).trim();
    if (!/^v2_[A-Za-z0-9_]{8,}@finder$/.test(clean)) return;
    const list = found.get(clean) || [];
    if (!list.includes(source)) list.push(source);
    found.set(clean, list);
  };

  const scanTree = (dir, depth, matcher) => {
    if (depth < 0 || !dirExists(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanTree(full, depth - 1, matcher);
        continue;
      }
      let buf = null;
      try {
        const st = fs.statSync(full);
        if (st.size > 40 * 1024 * 1024) continue;
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      matcher(buf, full);
    }
  };

  if (partitionDir) {
    const ls = path.join(partitionDir, "Local Storage");
    scanTree(ls, 2, (buf, file) => {
      const text = buf.toString("latin1");
      const re = /v2_[A-Za-z0-9_]{8,}@finder/g;
      let m;
      while ((m = re.exec(text))) add(m[0], `local-storage:${path.basename(file)}`);
    });
  }

  if (dirExists(dataStatsDir)) {
    scanTree(dataStatsDir, 3, (buf, file) => {
      const text = buf.toString("utf8");
      for (const m of text.matchAll(/"finder_?[Uu]sername"\s*:\s*"([^"]+)"/g)) add(m[1], `data-stats:${path.relative(dataStatsDir, file)}`);
      const re = /v2_[A-Za-z0-9_]{8,}@finder/g;
      let m2;
      while ((m2 = re.exec(text))) add(m2[0], `data-stats:${path.relative(dataStatsDir, file)}`);
    });
  }

  const list = [...found.entries()].map(([value, sources]) => ({ value, sources }));
  return { list, best: list.length ? list[0].value : "" };
}

function describeCookie(c) {
  const flags = [
    c.hostOnly ? "host-only" : "domain",
    c.hasExpires ? `expires=${c.expires}` : "session",
    c.httpOnly ? "httpOnly" : null,
    c.secure ? "secure" : null,
  ].filter(Boolean);
  return `${c.host} | ${c.name} | ${flags.join(" ")} | created=${c.created} | last=${c.lastAccess} | valueLen=${c.valueLen} encLen=${c.encLen}`;
}

/* ---------------------------------------------------------------- 4. 桌面 App / launchd */

function desktopState() {
  // 用 bundle 内部可执行文件路径的尾部匹配，兼容 "Zen FlowCast.app" / "Zen Flow Cast.app"
  const unix = run("pgrep", ["-f", "Contents/MacOS/zen-flowcast"]);
  const pids = unix.stdout.split(/\s+/).filter(Boolean);
  const lock = path.join(USER_DATA_DIR, "SingletonLock");
  let lockTarget = null;
  try {
    lockTarget = fs.readlinkSync(lock);
  } catch {
    lockTarget = null;
  }
  return { running: pids.length > 0, pids, singletonLock: Boolean(lockTarget), singletonLockTarget: lockTarget };
}

function launchdState() {
  const uid = process.getuid?.() ?? 501;
  return LAUNCHD_LABELS.map((label) => {
    const r = run("launchctl", ["print", `gui/${uid}/${label}`]);
    return { label, loaded: r.ok };
  });
}

function pauseJobs() {
  const uid = process.getuid?.() ?? 501;
  const out = [];
  for (const { label, loaded } of launchdState()) {
    if (!loaded) {
      out.push({ label, action: "skip", reason: "未加载" });
      continue;
    }
    const r = run("launchctl", ["bootout", `gui/${uid}/${label}`]);
    out.push({ label, action: "bootout", ok: r.ok, error: r.ok ? null : r.stderr.trim() });
  }
  return out;
}

function resumeJobs(paused) {
  const uid = process.getuid?.() ?? 501;
  const out = [];
  for (const item of paused) {
    if (item.action !== "bootout" || !item.ok) continue;
    const plist = path.join(HOME, "Library", "LaunchAgents", `${item.label}.plist`);
    if (!fileExists(plist)) {
      out.push({ label: item.label, action: "bootstrap", ok: false, error: `plist 缺失：${plist}` });
      continue;
    }
    const r = run("launchctl", ["bootstrap", `gui/${uid}`, plist]);
    out.push({ label: item.label, action: "bootstrap", ok: r.ok, error: r.ok ? null : r.stderr.trim() });
  }
  return out;
}

function desktopAppName() {
  const r = run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleName", path.join(DESKTOP_APP, "Contents", "Info.plist")]);
  if (r.ok && r.stdout.trim()) return r.stdout.trim();
  return path.basename(DESKTOP_APP, ".app");
}

/** 检测 App 的「退出会停止正在发布的视频」确认弹窗（只读 AX 查询，不点按钮） */
function detectQuitDialog(processName) {
  const script =
    'tell application "System Events" to tell process ' +
    JSON.stringify(processName) +
    ' to get name of every button of every window';
  const r = run("osascript", ["-e", script]);
  if (!r.ok) return { ok: false, error: r.stderr.trim().slice(0, 120) };
  const buttons = r.stdout.trim();
  return { ok: true, hasQuitButton: /退出/.test(buttons), buttons: buttons.slice(0, 160) };
}

function quitDesktopApp(waitMs = 180000) {
  const appName = desktopAppName();
  const procName = path.basename(DESKTOP_BIN);
  say(`  ${C.dim("·")} 发送 AppleScript quit 给「${appName}」…`);
  const r = spawn("osascript", ["-e", `tell application ${JSON.stringify(appName)} to quit`], { stdio: "ignore" });
  r.on("error", () => {});

  const startedAt = Date.now();
  const deadline = startedAt + waitMs;
  let lastReport = 0;
  let hinted = false;

  while (Date.now() < deadline) {
    if (!desktopState().running) {
      try { r.kill(); } catch {}
      return { ok: true, forced: false, waitedMs: Date.now() - startedAt };
    }

    const elapsed = Date.now() - startedAt;
    // 3 秒还没退：先看是不是弹了确认框，给一次醒目提示
    if (!hinted && elapsed >= 3000) {
      hinted = true;
      const dlg = detectQuitDialog(procName);
      if (dlg.ok && dlg.hasQuitButton) {
        say("");
        say(C.yellow(C.bold("  ⚠ App 弹出了「退出会停止正在发布的视频」确认框，请点「退出」按钮。")));
        say(C.dim(`    弹窗按钮：${dlg.buttons}`));
        say(C.dim("    窗口可能落在屏幕角落，用 Cmd+Tab 切到 Zen FlowCast 就能看到。"));
        say("");
      } else {
        say(`  ${C.dim("·")} 3s 未退出${dlg.ok ? "（暂未检测到确认框）" : "（确认框探测不可用）"}，继续等待…`);
      }
    }

    if (elapsed - lastReport >= 20000) {
      lastReport = elapsed;
      say(`  ${C.dim("·")} 等待桌面 App 退出…（已等 ${Math.round(elapsed / 1000)}s，剩余 ${Math.round((deadline - Date.now()) / 1000)}s）`);
    }
    spawnSync("sleep", ["1"]);
  }

  try { r.kill(); } catch {}
  // 优雅退出没成功：留给用户处理，绝不 kill 进程
  return {
    ok: false,
    error: `${Math.round(waitMs / 1000)}s 内未退出：App 会弹「退出会停止正在发布的视频」确认框，点「退出」后重试`,
  };
}

/* ---------------------------------------------------------------- 5. 运行环境 / iCloud */

function electronRuntime(cfg) {
  const devBinary = path.join(REPO_ROOT, "node_modules", "electron", "dist", "Electron.app",
    "Contents", "MacOS", "Electron");
  const candidates = [];
  if (cfg.electronBin) {
    candidates.push({ kind: "env", path: cfg.electronBin, available: fileExists(cfg.electronBin) });
  }
  candidates.push({ kind: "dev", path: devBinary, available: fileExists(devBinary) });
  candidates.push({
    kind: "bundled",
    path: `${DESKTOP_APP} (克隆副本)`,
    available: dirExists(DESKTOP_APP) && fileExists(ASAR_CLI),
    experimental: true,
  });
  const chosen = candidates.find((c) => c.available && (c.kind !== "bundled" || cfg.useBundledElectron));
  return { candidates, chosen: chosen || null, devDistIncomplete: dirExists(path.dirname(path.dirname(devBinary))) };
}

function icloudState() {
  const placeholders = [];
  const scan = (dir, depth) => {
    if (depth > 2) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".icloud") continue;
      if (entry.name.endsWith(".icloud")) placeholders.push(path.join(dir, entry.name));
      if (entry.isDirectory() && !entry.name.endsWith(".app")) scan(path.join(dir, entry.name), depth + 1);
    }
  };
  scan(REPO_ROOT, 1);
  const inICloud = REPO_ROOT.includes("/Documents/");
  return { repoRoot: REPO_ROOT, inICloud, placeholders: placeholders.slice(0, 10), placeholderCount: placeholders.length };
}

function collisionRisk() {
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const hits = [8 * 60 + 12, 21 * 60 + 12]
    .map((m) => ({ at: m, diff: Math.abs(m - minutes) }))
    .filter((x) => x.diff <= 20);
  return hits.map((x) => `${String(Math.floor(x.at / 60)).padStart(2, "0")}:12（还有 ${x.diff} 分钟）`);
}

/* ---------------------------------------------------------------- 6. status.json */

function readStatusState(partitionKey) {
  if (!fileExists(STATUS_FILE)) return { ok: false, reason: `status.json 不存在：${STATUS_FILE}` };
  const raw = readJson(STATUS_FILE);
  if (raw.__error) return { ok: false, reason: `status.json 解析失败：${raw.__error}` };
  const account = (raw.accounts || {})[partitionKey] || null;
  return { ok: true, raw, account, checkedAt: raw.checkedAt || null };
}

function applyStatusUpdate(partitionKey, fields, extra = {}) {
  const backup = `${STATUS_FILE}.bak-${stamp()}`;
  const raw = readJson(STATUS_FILE);
  if (raw.__error) throw new Error(`status.json 解析失败，拒绝覆盖：${raw.__error}`);
  fs.copyFileSync(STATUS_FILE, backup);
  const accounts = raw.accounts || {};
  accounts[partitionKey] = { ...(accounts[partitionKey] || {}), ...fields };
  const next = { ...raw, accounts, checkedAt: Date.now(), ...extra };
  writeAtomic(STATUS_FILE, JSON.stringify(next));
  return { backup, written: next };
}

/* ---------------------------------------------------------------- 7. 报告 */

function writeReport(cfg, payload) {
  const dir = cfg.reportDir;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `talent-bridge-${stamp()}.json`);
  writeAtomic(file, JSON.stringify(payload, null, 2));
  return file;
}

function redactCookie(c) {
  return {
    host: c.host,
    name: c.name,
    hostOnly: c.hostOnly,
    path: c.path,
    created: c.created,
    lastAccess: c.lastAccess,
    expires: c.expires,
    hasExpires: c.hasExpires,
    httpOnly: c.httpOnly,
    secure: c.secure,
    valueLen: c.valueLen,
    encLen: c.encLen,
  };
}

/* ---------------------------------------------------------------- 8. Worker */

function buildBundledElectron() {
  const copyDir = path.join(os.tmpdir(), "zen-talent-bridge.app");
  const shimDir = path.join(os.tmpdir(), "zen-talent-bridge-shim");
  say(`  ${C.dim("·")} 克隆 ${DESKTOP_APP} → ${copyDir}（约需数十秒）`);
  fs.rmSync(copyDir, { recursive: true, force: true });
  fs.cpSync(DESKTOP_APP, copyDir, { recursive: true, verbatimSymlinks: true });
  fs.rmSync(shimDir, { recursive: true, force: true });
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, "package.json"), JSON.stringify({ name: "zen-flowcast", main: "main.js" }));
  fs.writeFileSync(
    path.join(shimDir, "main.js"),
    '// 阶段 2A 临时引导：加载 scripts/lib/talent-bridge-worker.cjs，不改动原 App\n' +
      'require(process.env.ZEN_TALENT_WORKER);\n'
  );
  const asarPath = path.join(copyDir, "Contents", "Resources", "app.asar");
  const pack = run(ASAR_CLI, ["pack", shimDir, asarPath]);
  if (!pack.ok) throw new Error(`asar pack 失败：${pack.stderr.trim()}`);
  const sign = run("codesign", ["--force", "--sign", "-", "--deep", copyDir]);
  if (!sign.ok) warn(`ad-hoc 重签失败（可能仍能运行）：${sign.stderr.trim().slice(0, 200)}`);
  return path.join(copyDir, "Contents", "MacOS", "zen-flowcast");
}

function runWorker(cfg, ctx, electron, extra = {}) {
  const workerPath = path.join(REPO_ROOT, WORKER_REL);
  if (!fileExists(workerPath)) throw new Error(`worker 不存在：${workerPath}`);

  const cfgFile = path.join(os.tmpdir(), `zen-talent-bridge-cfg-${process.pid}-${Date.now()}.json`);
  const resultFile = path.join(os.tmpdir(), `zen-talent-bridge-result-${process.pid}-${Date.now()}.json`);
  const confirmFile = path.join(os.tmpdir(), `zen-talent-bridge-confirm-${process.pid}-${Date.now()}.flag`);
  const workerCfg = {
    partition: ctx.partition,
    userDataDir: USER_DATA_DIR,
    ua: ctx.ua,
    storeUrls: cfg.storeUrls,
    channelsPlatform: CHANNELS_PLATFORM,
    channelsLogin: CHANNELS_LOGIN,
    loginDetect: cfg.loginDetect,
    fallbackSphLogin: cfg.fallbackSphLogin,
    timeoutMs: cfg.timeoutSec * 1000,
    cookieDays: cfg.cookieDays,
    finderUsernameHint: ctx.finderUsername || cfg.finder || "",
    accountNameHint: (ctx.record && (ctx.record.accountName || ctx.record.phone)) || "",
    resultFile,
    confirmFile,
    ...extra,
  };
  fs.writeFileSync(cfgFile, JSON.stringify(workerCfg, null, 2), { mode: 0o600 });

  let bin = electron.path;
  let args = [workerPath, cfgFile];
  const env = { ...process.env, ZEN_TALENT_WORKER: workerPath };
  if (electron.kind === "bundled") {
    args = [cfgFile]; // 克隆副本直接读 app.asar 里的引导
  }
  say(`  ${C.dim("·")} 启动 Electron（${electron.kind}）：${bin}`);
  say(`  ${C.dim("·")} 配置：${cfgFile}`);
  say(`  ${C.dim("·")} 结果：${resultFile}`);
  say("");

  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: "inherit", env });

    // manual 模式：worker 会轮询 confirmFile，这里把「回车」变成文件信号
    let onData = null;
    if (cfg.loginDetect === "manual") {
      say(C.dim("  已开启 manual：扫码完成后在这里按回车，脚本才开始桥接探测。"));
      try {
        process.stdin.resume();
      } catch {}
      onData = () => {
        if (fs.existsSync(confirmFile)) return;
        fs.writeFileSync(confirmFile, "1");
        say("  已确认，开始探测…");
      };
      try {
        process.stdin.on("data", onData);
      } catch {}
    }

    const settle = (code, signal, errorMessage) => {
      if (onData) {
        try {
          process.stdin.removeListener("data", onData);
          process.stdin.pause();
        } catch {}
      }
      const result = fileExists(resultFile) ? readJson(resultFile) : null;
      for (const f of [cfgFile, confirmFile]) fs.rmSync(f, { force: true });
      resolve({ exitCode: code, signal, spawnError: errorMessage || null, result, resultFile });
    };

    child.on("error", (error) => settle(-1, null, error.message));
    child.on("exit", (code, signal) => settle(code, signal, null));
  });
}

/* ---------------------------------------------------------------- 主流程 */

async function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2));
  } catch (error) {
    say(C.red(error.message));
    say(HELP);
    process.exit(2);
  }
  if (cfg.help) {
    say(HELP);
    return 0;
  }

  const mode = cfg.reuseStoreCookie ? "reuse-store-cookie" : cfg.run ? "run" : "dry-run";
  say(C.bold(`\n带货助手会话 → 视频号助手会话「纯网页换票」 · 阶段 2C（${mode}）`));
  say(C.dim(`  ${new Date().toLocaleString("zh-CN", { hour12: false })} | 仓库 ${REPO_ROOT}`));
  if (!cfg.run) say(C.dim("  只读自检：不建窗 / 不写 Cookie 与 status.json / 不联网"));

  const ctx = { mode };

  /* 1) 账号记录 */
  head(1, "账号记录");
  const records = loadAccountRecords();
  if (!records.length) fatal(`没有读到任何账号记录（${ACCOUNT_DIR}）`);
  const record = pickAccount(records, cfg.phone);
  if (!record) fatal(`未找到 pt=视频号 的账号记录（共 ${records.length} 条）`);
  if (record) {
    ok(`账号：${record.accountName || record.phone}（phone=${record.phone} pt=${record.pt}）`);
    info(`accountKey=${record.accountKey || "(空)"} group=${record.group || "(空)"}`);
    info(`记录文件：${record.__file}`);
    info(`代理：${record.proxy?.enabled ? record.proxy.url : "未启用"}`);
    ctx.record = {
      phone: record.phone,
      accountName: record.accountName || null,
      accountKey: record.accountKey || null,
      group: record.group || null,
      proxyEnabled: Boolean(record.proxy?.enabled),
      sourceFile: record.__file,
    };
  }

  /* 2) partition 推导 */
  head(2, "partition 推导（不硬编码，走仓库工具函数）");
  if (record) {
    const p = resolvePartition(record);
    ctx.partition = p.partition;
    if (p.derivedByRepo) {
      ok(`buildAccountPartitionOf() → ${p.partition}`);
      if (p.agree) info("与本地同规则推导一致");
      else fatal(`仓库函数与本地同规则推导不一致：${p.derivedByRepo} ≠ ${p.derivedLocal}`);
    } else {
      warn(`无法加载仓库共享模块（${p.repoError}），改用同规则推导：${p.partition}`);
    }
    ctx.partitionDir = partitionDirOf(p.partition);
    ctx.partitionKey = sha16(p.partition);
    info(`分区目录：${ctx.partitionDir}`);
    info(`status.json 键（sha256 前 16 位）：${ctx.partitionKey}`);
    if (dirExists(ctx.partitionDir)) ok("分区目录存在（与已安装 App 同一份 userData）");
    else fatal(`分区目录不存在：${ctx.partitionDir}`);

    const uaInfo = resolveSphUA();
    ctx.ua = uaInfo.ua;
    ok(`登录 UA：${uaInfo.source}（… ${uaInfo.ua.slice(-42)}）`);
  }

  /* 2b) finderUsername（提前核查，避免浪费一次扫码） */
  head("2b", "finderUsername 预取（换票必须参数）");
  if (record) {
    const found = discoverFinderUsername(ctx.partitionDir, DATA_STATS_DIR);
    const chosen = cfg.finder || found.best || "";
    ctx.finderUsername = chosen;
    ctx.finderCandidates = found.list.map((f) => ({ mask: maskFinder(f.value), sources: f.sources }));
    if (cfg.finder) {
      ok(`使用命令行指定：${maskFinder(cfg.finder)}（长度 ${cfg.finder.length}）`);
      if (!/^v2_[A-Za-z0-9_]{8,}@finder$/.test(cfg.finder)) warn("格式不像 v2_…@finder，请确认");
    } else if (chosen) {
      ok(`本地已找到：${maskFinder(chosen)}（长度 ${chosen.length}）`);
      info(`来源：${found.list[0].sources.join(" / ")}`);
    } else {
      warn("本机数据里没找到 v2_…@finder；--run 时改用 getBindChannelList 运行时取，再不行试空参数");
    }
    if (found.list.length > 1) info(`共 ${found.list.length} 个候选，优先用第一个；其余：${found.list.slice(1).map((f) => maskFinder(f.value)).join(", ")}`);
  }

  /* 3) userData 一致性 */
  head(3, "userData 一致性");
  ok(`userData：${USER_DATA_DIR}`);
  if (dirExists(path.join(USER_DATA_DIR, "Partitions"))) {
    const dirs = fs.readdirSync(path.join(USER_DATA_DIR, "Partitions"));
    info(`现有分区：${dirs.map((d) => decodeURIComponent(d)).join(" / ")}`);
  } else {
    fatal(`Partitions 目录不存在：${USER_DATA_DIR}/Partitions`);
  }
  const devToolsPort = path.join(USER_DATA_DIR, "DevToolsActivePort");
  info(`DevToolsActivePort：${fileExists(devToolsPort) ? "存在（桌面 App 由 puppeteer-in-electron 启动过）" : "不存在"}`);

  /* 4) Cookie 只读基线 */
  head(4, "Cookie 只读基线（脱敏，绝不打印 value）");
  if (ctx.partitionDir) {
    const snap = snapshotCookies(ctx.partitionDir);
    ctx.baseline = snap.ok
      ? {
          total: snap.total,
          journalSize: snap.journalSize,
          plaintext: snap.plaintext,
          channels: snap.channels.map(redactCookie),
          store: snap.store.map(redactCookie),
          weixinDomain: snap.weixinDomain.map(redactCookie),
        }
      : { error: snap.reason };
    if (!snap.ok) {
      fatal(snap.reason);
    } else {
      ok(`cookie 总数 ${snap.total}，Cookies-journal ${snap.journalSize}B`);
      if (snap.plaintext === true) info("value 为明文存储（encrypted_value 为空）→ 不同进程读同一 jar 无障碍");
      else if (snap.plaintext === false) warn("存在加密 cookie（encrypted_value 非空）→ 跨进程/跨 App 可能读不到");
      const sid = snap.channels.filter((c) => c.name === "sessionid");
      if (sid.length) {
        for (const c of sid) {
          ok(`channels sessionid：creation_utc=${c.created} / last_access=${c.lastAccess} / expires=${c.expires || "session"}`);
          info(`valueLen=${c.valueLen} encLen=${c.encLen} ${c.hostOnly ? "host-only" : "domain"}`);
        }
      } else {
        warn("channels 域没有 sessionid（可能已清空）");
      }
      const others = snap.channels.filter((c) => c.name !== "sessionid");
      if (others.length) info(`channels 其它 cookie：${others.map((c) => c.name).join(", ")}`);
      ok(`store 域 cookie 数：${snap.store.length}${snap.store.length ? `（${snap.store.map((c) => c.name).join(", ")}）` : ""}`);
      if (snap.weixinDomain.length) {
        warn(`存在 .weixin.qq.com 域 cookie（${snap.weixinDomain.map((c) => c.name).join(", ")}）：--force 重登有可能被 isSphCookie 误删`);
      } else {
        info(".weixin.qq.com 域 cookie：0（安全）");
      }
    }
  }

  /* 5) status.json */
  head(5, "status.json 现状");
  if (ctx.partitionKey) {
    const st = readStatusState(ctx.partitionKey);
    if (!st.ok) fatal(st.reason);
    else if (!st.account) warn(`status.json 里没有该账号条目（键 ${ctx.partitionKey}）`)
    ; else {
      ok(`条目存在：loggedIn=${st.account.loggedIn} firstConfirmedAt=${fmtMs(st.account.firstConfirmedAt)}`);
      info(`lastOkAt=${fmtMs(st.account.lastOkAt)} lastCheckAt=${fmtMs(st.account.lastCheckAt)}`);
      info(`notification=${st.account.notification || "无"}`);
      ctx.statusBefore = {
        loggedIn: st.account.loggedIn,
        firstConfirmedAt: st.account.firstConfirmedAt || null,
        lastOkAt: st.account.lastOkAt || null,
        notification: st.account.notification || null,
      };
    }
  }

  /* 6) 桌面 App / launchd */
  head(6, "桌面 App 与定时任务");
  const desk = desktopState();
  ctx.desktop = desk;
  if (desk.running) {
    warn(`桌面 App 正在运行（pid ${desk.pids.join(",")}）→ --run 前必须完全退出，否则争抢同一 profile/Cookies`);
  } else {
    ok("桌面 App 未运行");
  }
  info(`SingletonLock：${desk.singletonLock ? desk.singletonLockTarget : "无"}`);
  const jobs = launchdState();
  ctx.jobs = jobs;
  const CADENCE = {
    "com.zenflowcast.keepalive": "每 25 分钟（StartInterval 1500）",
    "com.zenflowcast.stats-sync": "每天 08:12 / 21:12",
  };
  for (const j of jobs) {
    if (j.loaded) warn(`${j.label} 已加载（${CADENCE[j.label] || "定时"} 拉起 CLI → --run 期间需 --pause-jobs）`);
    else info(`${j.label} 未加载`);
  }
  const risks = collisionRisk();
  if (risks.length) warn(`距定时 stats-sync 很近：${risks.join("，")}（大概率撞车）`);

  /* 7) 运行环境 */
  head(7, "运行环境能否实跑");
  const el = electronRuntime(cfg);
  ctx.electron = { candidates: el.candidates, chosen: el.chosen?.kind || null };
  for (const c of el.candidates) {
    const tag = c.available ? C.green("可用") : C.red("不可用");
    info(`${c.kind.padEnd(8)} ${tag} ${c.path}${c.experimental ? "（实验性）" : ""}`);
  }
  if (el.chosen) ok(`实跑将使用：${el.chosen.kind}`);
  else warn("没有可用的 Electron 运行时：dry-run 不受影响，但 --run 前必须补齐（yarn install 补 node_modules/electron，或加 --use-bundled-electron）");
  if (el.devDistIncomplete && !fileExists(path.join(REPO_ROOT, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron"))) {
    warn("node_modules/electron/dist 不完整（只有 LICENSES.chromium.html）→ 需 yarn install 或 --use-bundled-electron");
  }
  const devV = readJson(path.join(REPO_ROOT, "node_modules", "electron", "package.json")).version || null;
  const packedV = (() => {
    const r = run("/usr/libexec/PlistBuddy", [
      "-c", "Print :CFBundleVersion",
      path.join(DESKTOP_APP, "Contents", "Frameworks", "Electron Framework.framework",
        "Versions", "A", "Resources", "Info.plist"),
    ]);
    return r.ok ? r.stdout.trim() : null;
  })();
  info(`dev Electron=${devV || "?"} / 已安装 App 内置 Electron=${packedV || "?"}${devV && packedV ? (devV === packedV ? "（一致）" : "（不一致，注意 cookie 兼容）") : ""}`);
  const piePath = path.join(REPO_ROOT, "node_modules", "puppeteer-in-electron", "package.json");
  const pupPath = path.join(REPO_ROOT, "node_modules", "puppeteer-core", "package.json");
  info(`puppeteer-in-electron=${readJson(piePath).version || "缺失"} / puppeteer-core=${readJson(pupPath).version || "缺失"}`);
  const workerPath = path.join(REPO_ROOT, WORKER_REL);
  if (fileExists(workerPath)) ok(`worker 就绪：${workerPath}`);
  else fatal(`worker 缺失：${workerPath}`);

  /* 8) iCloud dataless */
  head(8, "iCloud / dataless");
  const icl = icloudState();
  ctx.icloud = icl;
  info(`仓库路径：${icl.repoRoot}`);
  if (icl.inICloud) warn("仓库位于 ~/Documents（iCloud 同步目录）→ 构建前需确认没有 .icloud 占位文件");
  else ok("仓库不在 iCloud 文档目录");
  if (icl.placeholderCount) warn(`发现 ${icl.placeholderCount} 个 .icloud 占位文件（示例：${icl.placeholders[0]}）`);
  else info(".icloud 占位文件：0");
  info("本阶段不构建；阶段 2B 构建前执行 find . -name '*.icloud' | wc -l 必须为 0");

  /* 9) 实跑前置清单 */
  head(9, "实跑前置（操作人确认后）");
  const gates = [];
  if (!ctx.partition) gates.push("账号/partition 未解析");
  if (!desk.running) gates.push("桌面 App 已退出");
  if (desk.running) gates.push(`需先完全退出 ${DESKTOP_APP}（或 --quit-app）`);
  if (jobs.some((j) => j.loaded)) gates.push("需 --pause-jobs 暂停 com.zenflowcast.keepalive 与 stats-sync");
  else gates.push("定时任务未加载，无需暂停");
  if (!el.chosen) gates.push("需可用的 Electron 运行时（yarn install 或 --use-bundled-electron）");
  else gates.push(`Electron 运行时：${el.chosen.kind}`);
  for (const g of gates) info(g);

  if (cfg.selftest) {
    head(10, "运行时自检（scratch 分区，绝不碰真实登录态）");
    const elx = electronRuntime(cfg);
    if (!elx.chosen) {
      fatal("没有可用的 Electron 运行时");
    } else {
      // 永远用一次性 scratch 分区：自检会写 cookie，绝不能污染真实账号
      const scratchPartition = "persist:zen-talent-bridge-selftest";
      const scratchDir = partitionDirOf(scratchPartition);
      fs.rmSync(scratchDir, { recursive: true, force: true });
      if (desk.running) info(`桌面 App 在跑，自检用一次性分区 ${scratchPartition}`);

      const out = await runWorker(cfg, ctx, elx.chosen, { selftest: true, partition: scratchPartition });
      const st = out.result && out.result.selftest;

      if (out.exitCode === 0 && st) {
        const steps = st.steps || {};
        ok(`electron=${st.electron} / chrome=${st.chrome} / node=${st.node}`);
        ok(`userData=${st.userData}`);
        (steps.pieConnectBeforeWindow ? ok : fatal)("pie.connect 在建窗之前成功");
        (steps.pieGetPage ? ok : fatal)("pie.getPage 拿到 Page（上轮 Unable to find puppeteer Page 已修复）");
        if (steps.backgroundThrottling === false) ok("backgroundThrottling=false 生效");
        else fatal(`backgroundThrottling=${steps.backgroundThrottling}（应为 false）`);
        if (steps.uaEffective) ok(`CDP UA 覆写生效（末尾 ${steps.uaTail}）`);
        else warn(`UA 覆写未生效（请求 ${steps.uaRequested} / 实际末尾 ${steps.uaTail || "?"}）`);
        info(`worker 内读回：cookie 条数=${steps.cookieWritten} hasExpires=${steps.cookieHasExpires} expirationDate=${steps.cookieExpirationDate ?? "null"} valueLen=${steps.cookieValueLen}`);

        // worker 已退出 → 现在查 SQLite，验证 session cookie 真的落盘成了持久 cookie
        const snap = snapshotCookies(scratchDir);
        if (!snap.ok) {
          fatal(`读 scratch Cookies 失败：${snap.reason}`);
        } else {
          const probe = (snap.store || []).find((c) => c.name === "talent_token");
          if (!probe) {
            fatal("scratch Cookies SQLite 里没有 talent_token → session cookie 未落盘");
          } else if (probe.hasExpires !== true) {
            fatal(`talent_token 落盘但 hasExpires=${probe.hasExpires} → 仍是 session cookie（重启会丢）`);
          } else {
            ok(`SQLite 落盘确认：talent_token host=${probe.host} hostOnly=${probe.hostOnly} expires=${probe.expires} valueLen=${probe.valueLen} encLen=${probe.encLen}`);
            if (probe.expires) {
              const t = new Date(probe.expires).getTime();
              if (Number.isFinite(t)) info(`距离过期约 ${Math.round((t - Date.now()) / 86400000)} 天（目标 ${cfg.cookieDays} 天）`);
            }
          }
          info(`scratch 分区 cookie 总数：${snap.total}`);
        }
      } else {
        fatal(`自检失败：exit=${out.exitCode} ${out.spawnError || ""}`);
        if (st && st.error) fatal(`worker 报错：${String(st.error).split("\n").slice(0, 3).join(" | ")}`);
        for (const line of (out.result && out.result.log ? out.result.log.slice(-14) : [])) info(line);
      }

      try {
        fs.rmSync(scratchDir, { recursive: true, force: true });
        info(`已清理 scratch 分区：${scratchPartition}`);
      } catch {}
    }
    say("");
    if (problems.length) {
      say(C.red("运行时自检未通过。"));
      return 1;
    }
    say(C.green("运行时自检通过：pie 顺序 / UA / 不节流 / session cookie 持久化 四项均 OK。"));
    return 0;
  }


  say("");
  if (!cfg.run && !cfg.reuseStoreCookie) {
    const summary = {
      mode,
      ok: problems.length === 0,
      partition: ctx.partition || null,
      partitionKey: ctx.partitionKey || null,
      partitionDir: ctx.partitionDir || null,
      channelsSessionId: ctx.baseline?.channels?.find((c) => c.name === "sessionid") || null,
      storeCookieCount: ctx.baseline?.store?.length ?? null,
      desktopRunning: desk.running,
      launchd: jobs,
      electronRuntime: el.chosen?.kind || null,
      problems,
      notes,
    };
    const file = writeReport(cfg, { generatedAt: new Date().toISOString(), ...summary, ctx });
    say(C.bold("dry-run 结论：") + (problems.length ? C.red(`${problems.length} 个阻塞问题`) : C.green("全部检查通过")));
    for (const p of problems) say(`  ${C.red("✗")} ${p}`);
    for (const n of notes) say(`  ${C.yellow("!")} ${n}`);
    say("");
    say(C.bold("下一步（确认后执行这一条）"));
    say(`  ${C.bold("node scripts/verify-talent-bridge.mjs --run --pause-jobs --quit-app --fallback-sph-login")}`);
    say(C.dim("  需要你做的只有：窗口打开后，用目标视频号绑定的微信扫 1 次码。"));
    say(C.dim(`  报告已写入：${file}`));
    return problems.length === 0 ? 0 : 1;
  }

  /* ---------------- 免扫码复用模式 ---------------- */

  if (cfg.reuseStoreCookie) {
    head(10, "免扫码复用会话（隐藏窗口，只读 + 换票）");
    const elr = electronRuntime(cfg);
    if (!elr.chosen) {
      fatal("没有可用的 Electron 运行时");
      return 1;
    }
    if (desk.running) warn("桌面 App 正在运行：本次是只读复用，不写 store cookie、不碰 channels 会话；如遇 DB 争抢可先退出 App 复跑");
    if (jobs.some((j) => j.loaded)) warn("定时任务在跑：本次不写 status.json，但可能与巡检并发读同一 profile");

    const out = await runWorker(cfg, ctx, elr.chosen, { reuseStoreCookie: true });
    const r = out.result || null;

    say("");
    if (r) {
      const st = r.store || {};
      ok(`带货助手跨重启在线=${st.online === true}（落地 ${st.finalUrl || "-"}）`);
      // SQLite 是落盘事实，Electron cookie API 的 expirationDate 在复用模式不可靠
      const snapNow = snapshotCookies(ctx.partitionDir);
      const anchorsNow = snapNow.ok ? (snapNow.store || []).filter((c) => /^(talent|biz)_(token|rand|magic)$/.test(c.name)) : [];
      for (const c of anchorsNow) {
        (c.hasExpires ? ok : warn)(`${c.name} 落盘确认：has_expires=${c.hasExpires} expires=${c.expires} valueLen=${c.valueLen}`);
      }
      if (!anchorsNow.length) warn("SQLite 里没有 talent_* 锚 cookie");

      if (r.magic) {
        ok(`talent_magic 可被 JS 读取=${r.magic.hasTalentMagic}（${r.magic.masked || "-"}）`);
        info(`可读 magic：${(r.magic.readable || []).join(", ") || "无"}；长度 ${JSON.stringify(r.magic.lengths || {})}`);
      }

      const b = (r.codePath && r.codePath.bindChannels) || {};
      const bindOk = b.status === 200;
      (bindOk ? ok : warn)(`getBindChannelList status=${b.status ?? "-"} errCode=${b.errCode ?? "-"} ${b.errMsg || ""}`);
      for (const f of b.finders || []) info(`  · ${f.nickname || "(无昵称)"} ${f.finderUsernameMask ? f.finderUsernameMask.masked : ""}`);

      for (const a of (r.codePath && r.codePath.skipCode && r.codePath.skipCode.attempts) || []) {
        const good = a.status === 200 && a.codeMask;
        say(`  ${good ? C.green("✓") : C.yellow("!")} genSkipFinderPlatformCode[${a.params}] status=${a.status ?? "-"} errCode=${a.errCode ?? "-"} ${
          a.errMsg || ""
        }${a.codeMask ? ` code=${a.codeMask.masked}（长度 ${a.codeMask.len}）` : ""}`);
        if (a.dataKeys && a.dataKeys.length) info(`    dataKeys=${a.dataKeys.join(",")}`);
      }

      const ce = r.codeExchange || null;
      if (ce) {
        say("");
        say(C.bold("空白分区换票（零破坏验证）"));
        info(`分区：${ce.partition}（cookies ${ce.steps.cookiesBefore} → ${ce.steps.cookiesAfter}）`);
        info(`落地：${ce.steps.finalUrl}`);
        if (ce.steps.auth) {
          (ce.steps.auth.loggedIn ? ok : warn)(`auth_data loggedIn=${ce.steps.auth.loggedIn} errCode=${ce.steps.auth.errCode ?? "-"}`);
        }
        if (ce.steps.sessionid) {
          ok(`凭 code 拿到 channels sessionid：valueLen=${ce.steps.sessionid.valueLen}（creation_utc 见下方 SQLite 复核）`);
        } else {
          warn("空白分区没有拿到 channels sessionid");
        }
        for (const w of (ce.network && ce.network.watched) || []) {
          say(`  ${C.dim("·")} ${w.name} status=${w.status} errCode=${w.errCode ?? "-"} ${w.errMsg || ""}`);
        }
      } else {
        warn("没有 code，未做空白分区换票");
      }
    }

    // 先查 SQLite 拿到 creation_utc（worker 已退出，DB 已关闭），再清理空白分区
    const blankDir = partitionDirOf("persist:zen-talent-bridge-code-verify");
    const blankSnap = dirExists(blankDir) ? snapshotCookies(blankDir) : { ok: false, reason: "目录不存在" };
    let blankSession = null;
    if (blankSnap.ok) {
      const sid = (blankSnap.channels || []).find((c) => c.name === "sessionid");
      if (sid) {
        blankSession = { created: sid.created, expires: sid.expires, valueLen: sid.valueLen, hostOnly: sid.hostOnly };
        ok(`空白分区 SQLite 复核：sessionid creation_utc=${sid.created} expires=${sid.expires} valueLen=${sid.valueLen}`);
      }
      info(`空白分区 cookie 总数：${blankSnap.total}`);
    }
    try {
      fs.rmSync(blankDir, { recursive: true, force: true });
      info("已清理空白 scratch 分区目录");
    } catch (error) {
      warn(`清理空白分区失败：${error.message}`);
    }

    const file = writeReport(cfg, {
      generatedAt: new Date().toISOString(),
      mode: "reuse-store-cookie",
      account: ctx.record || null,
      partition: ctx.partition || null,
      partitionKey: ctx.partitionKey || null,
      finderUsername: ctx.finderUsername ? { value: ctx.finderUsername, sources: ctx.finderCandidates } : null,
      baseline: ctx.baseline || null,
      workerExitCode: out.exitCode,
      blankPartitionSessionid: blankSession,
      worker: r,
      notes,
      problems,
    });
    say("");
    const good = Boolean(r && r.codeExchange && r.codeExchange.ok);
    if (good) say(C.green(C.bold("纯网页换票闭环已实证：空白分区凭 code 拿到了新 sessionid 且 auth_data errCode=0。")));
    else if (r && r.codePath && r.codePath.skipCode && r.codePath.skipCode.gotCode) say(C.yellow("拿到了 code，但空白分区换票未成功，详见报告。"));
    else say(C.yellow("未拿到 code，详见报告。"));
    say(C.dim(`报告：${file}`));
    return good ? 0 : 2;
  }

  /* ---------------- 实跑 ---------------- */

  if (problems.length) {
    say(C.red("存在阻塞问题，拒绝以 --run 启动窗口："));
    for (const p of problems) say(`  ${C.red("✗")} ${p}`);
    return 1;
  }

  let paused = [];
  let restoreNeeded = false;
  const cleanup = () => {
    if (restoreNeeded) {
      restoreNeeded = false;
      const restored = resumeJobs(paused);
      for (const r of restored) {
        say(`  ${r.ok ? C.green("✓") : C.yellow("!")} 恢复 ${r.label}：${r.action}${r.error ? ` (${r.error})` : ""}`);
      }
    }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    say("\n收到中断，清理后退出。");
    cleanup();
    process.exit(130);
  });

  if (cfg.quitApp && desk.running) {
    head(10, "退出桌面 App");
    info("若 App 弹出「退出会停止正在发布的视频」确认框，请点「退出」");
    const q = quitDesktopApp();
    if (q.ok) ok("桌面 App 已退出");
    else fatal(q.error);
  }
  if (desktopState().running && !cfg.allowDesktopRunning) {
    say(C.red("\n桌面 App 仍在运行，已中止（同一 profile 双进程会争抢 Cookies）。"));
    return 1;
  }
  if (cfg.pauseJobs) {
    head(11, "暂停定时任务");
    paused = pauseJobs();
    restoreNeeded = true;
    for (const p of paused) {
      if (p.action === "skip") info(`${p.label}：未加载，跳过`);
      else say(`  ${p.ok ? C.green("✓") : C.red("✗")} ${p.label}：${p.action}${p.error ? ` (${p.error})` : ""}`);
    }
  }

  const el2 = electronRuntime(cfg);
  let electron = el2.chosen;
  if (!electron) {
    say(C.red("\n没有可用的 Electron 运行时，已中止（未打开窗口）。"));
    cleanup();
    return 1;
  }
  if (electron.kind === "bundled") {
    try {
      electron = { kind: "bundled", path: buildBundledElectron() };
    } catch (error) {
      fatal(error.message);
      cleanup();
      return 1;
    }
  }

  head(12, "打开窗口（请扫码）");
  const accountLabel = (ctx.record && (ctx.record.accountName || ctx.record.phone)) || "目标视频号";
  say(C.yellow(`  8 秒后打开可见窗口；窗口里请用「${accountLabel}」的微信扫 1 次码。Ctrl+C 可中止。`));
  if (cfg.loginDetect === "manual") {
    say(C.dim("  manual 模式：扫码完成后回到这个终端按回车，脚本才开始桥接探测。"));
  }
  for (let i = 8; i > 0; i--) {
    say(`  ${C.dim(`${i}…`)}`);
    spawnSync("sleep", ["1"]);
  }

  let workerOut;
  try {
    workerOut = await runWorker(cfg, ctx, electron);
  } catch (error) {
    fatal(error.message);
    cleanup();
    return 1;
  }

  /* 扫码后：Cookie 差异 + store 锚落盘 + status.json */
  head(13, "结果");
  const post = ctx.partitionDir ? snapshotCookies(ctx.partitionDir) : { ok: false, reason: "无分区目录" };
  const beforeSid = ctx.baseline?.channels?.find((c) => c.name === "sessionid") || null;
  const afterSid = post.ok ? post.channels.find((c) => c.name === "sessionid") || null : null;
  const sidReissued = Boolean(
    beforeSid && afterSid && (afterSid.created !== beforeSid.created || afterSid.valueLen !== beforeSid.valueLen)
  );

  if (post.ok) {
    info(`Cookie 总数 ${ctx.baseline?.total ?? "?"} → ${post.total}`);
    if (afterSid) ok(`channels sessionid：creation_utc=${afterSid.created} last_access=${afterSid.lastAccess}`);
    if (beforeSid && afterSid) {
      if (sidReissued) ok("sessionid creation_utc 已变 → 服务端下发了全新票");
      else warn("sessionid 的 creation_utc 未变 → 没有换到新票");
    }

    // store 锚是否真的落盘成「持久 cookie」（重启不丢）
    const anchors = (post.store || []).filter((c) => /^(talent|biz)_(token|rand|magic)$/.test(c.name));
    info(`store 域 cookie：${ctx.baseline?.store?.length ?? 0} → ${post.store.length}`);
    for (const c of anchors) {
      const line = `${c.name}: host=${c.host} hostOnly=${c.hostOnly} hasExpires=${c.hasExpires} expires=${c.expires || "session"} valueLen=${c.valueLen}`;
      if (c.hasExpires === true) ok(line);
      else fatal(`${line}  ← 仍是 session cookie，重启会丢`);
    }
    if (!anchors.length) warn("store 域没有 talent_* 锚 cookie（扫码没成功或没落盘）");
  } else {
    fatal(post.reason);
  }

  const result = workerOut.result || null;
  const bridged = Boolean(result && result.bridge && result.bridge.ok === true);

  /* 换票链路摘要 */
  if (result && result.codePath) {
    const cp = result.codePath;
    const b = cp.bindChannels || {};
    info(`getBindChannelList：status=${b.status ?? "-"} errCode=${b.errCode ?? "-"} finder=${b.finderCount ?? 0} 个`);
    for (const f of b.finders || []) info(`  · ${f.nickname || "(无昵称)"} ${f.finderUsernameMask ? f.finderUsernameMask.masked : ""}`);
    for (const a of (cp.skipCode && cp.skipCode.attempts) || []) {
      say(`  ${a.codeMask ? C.green("✓") : C.dim("·")} genSkipFinderPlatformCode[${a.params}] status=${a.status ?? "-"} errCode=${a.errCode ?? "-"} ${a.errMsg || ""}${a.codeMask ? ` code=${a.codeMask.masked}` : ""}`);
    }
    if (cp.authBefore) info(`换票前 auth_data：loggedIn=${cp.authBefore.loggedIn} errCode=${cp.authBefore.errCode ?? "-"}`);
    if (cp.authAfter) info(`换票后 auth_data：loggedIn=${cp.authAfter.loggedIn} errCode=${cp.authAfter.errCode ?? "-"} 轮询=${cp.authAfter.iterations ?? "-"}`);
    if (cp.directPlatform) info(`直接开 /platform：${cp.directPlatform.finalUrl} errCode=${cp.directPlatform.errCode ?? "-"}`);
  }
  const watched = (result && result.network && result.network.watched) || [];
  if (watched.length) {
    info("关键请求（响应体 errCode）：");
    for (const w of watched.slice(-8)) {
      say(`  ${C.dim("·")} ${w.name} status=${w.status} errCode=${w.errCode ?? "-"} ${w.errMsg || ""}${w.dataKeys ? ` dataKeys=${w.dataKeys.join("|")}` : ""}`);
    }
  }

  let statusUpdate = null;
  if (bridged && ctx.partitionKey) {
    try {
      const now = Date.now();
      const prevCount = Number(readStatusState(ctx.partitionKey).account?.revivedCount) || 0;
      statusUpdate = applyStatusUpdate(ctx.partitionKey, {
        loggedIn: true,
        networkWarning: false,
        notification: null,
        lastCheckAt: now,
        lastOkAt: now,
        firstConfirmedAt: now,
        issuedAt: now,
        revivedAt: now,
        revivedCount: prevCount + 1,
        bridge: {
          lastAttemptAt: now,
          result: "ok",
          entry: result.bridge.entry || null,
          ms: result.bridge.ms || null,
          consecutiveFailures: 0,
        },
      });
      ok(`status.json 已更新并备份：${statusUpdate.backup}`);
    } catch (error) {
      fatal(`status.json 更新失败：${error.message}`);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode,
    args: { ...cfg, electronBin: cfg.electronBin || null },
    account: ctx.record || null,
    partition: ctx.partition || null,
    partitionKey: ctx.partitionKey || null,
    partitionDir: ctx.partitionDir || null,
    finderUsername: ctx.finderUsername ? { value: ctx.finderUsername, sources: ctx.finderCandidates } : null,
    baseline: ctx.baseline || null,
    post: post.ok
      ? {
          total: post.total,
          channels: post.channels.map(redactCookie),
          store: post.store.map(redactCookie),
          weixinDomain: post.weixinDomain.map(redactCookie),
        }
      : { error: post.reason },
    sessionidReissued: sidReissued,
    workerExitCode: workerOut.exitCode,
    workerSpawnError: workerOut.spawnError,
    worker: result,
    statusUpdate: statusUpdate ? { backup: statusUpdate.backup, fields: statusUpdate.written.accounts?.[ctx.partitionKey] } : null,
    notes,
    problems,
  };
  const file = writeReport(cfg, report);

  say("");
  if (bridged) {
    const entry = result.bridge.entry || "(未记录)";
    say(C.green(C.bold(`换票成功（${entry}）：视频号会话已恢复。`)));
    say(C.dim("  现在可以重新打开桌面 App；下一次巡检会读到新的 status.json。"));
  } else {
    say(C.yellow(C.bold(`换票未成立（${result?.bridge?.result || "unknown"}）。store 会话已持久化保留，未做任何清理。`)));
    say(C.dim("  完整脱敏报告：" + file));
    if (cfg.fallbackSphLogin) {
      if (result?.fallback?.detected) say(C.green("  --fallback-sph-login 已顺手补扫成功，视频号会话已恢复。"));
      else say(C.dim("  --fallback-sph-login 已打开视频号登录页；未检测到补扫成功。"));
    }
  }

  cleanup();
  return bridged ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    say(C.red(`\n脚本异常：${error?.stack || error}`));
    process.exit(1);
  });
