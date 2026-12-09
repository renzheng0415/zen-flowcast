"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { createHash } = require("node:crypto");
const { buildSync } = require("esbuild");

const root = path.join(__dirname, "..");
const cache = path.join(root, "test/.cache");
fs.mkdirSync(cache, { recursive: true });

const stateBundle = path.join(cache, "keepalive-state-test.cjs");
buildSync({
  entryPoints: [path.join(root, "src/main/services/sphKeepalive/keepaliveState.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: stateBundle,
});

const {
  isTalentSessionRevokedResponse,
  isBridgeStateRevoked,
  resolveTalentAnchorState,
  nextBridgeStatus,
  shouldRunBrowserHeartbeat,
} = require(stateBundle);

/* ===================== 1. 纯逻辑单测 ===================== */

// 1.1 服务端失效识别（HTTP 403 / errCode=200003）
assert.equal(isTalentSessionRevokedResponse({ status: 403, json: { errCode: 200003 } }), true);
assert.equal(isTalentSessionRevokedResponse({ status: 403, json: null }), true);
assert.equal(isTalentSessionRevokedResponse({ status: 200, json: { errCode: 200003 } }), true);
assert.equal(isTalentSessionRevokedResponse({ status: 200, json: { respStatusCode: 200003 } }), true);
assert.equal(isTalentSessionRevokedResponse({ status: 200, json: { errCode: 0 } }), false);
assert.equal(isTalentSessionRevokedResponse({ status: 500, json: { errCode: 500 } }), false);
assert.equal(isTalentSessionRevokedResponse(null), false);

// 1.2 锚撤销状态保持 & 新 token 写入恢复 & 遗留台账迁移
{
  const exp1 = 1_900_000_000_000;
  const now1 = 1_800_000_000_000;
  const metaOld = { ok: true, expiresAt: exp1, tokenFingerprint: "fp_old_000000001" };
  const metaNew = { ok: true, expiresAt: exp1 + 86400_000, tokenFingerprint: "fp_new_000000002" };

  // 初次无撤销 -> 在线
  const fresh = resolveTalentAnchorState({}, metaOld, null, now1);
  assert.equal(fresh.talentLoggedIn, true);
  assert.equal(fresh.talentTokenFingerprint, metaOld.tokenFingerprint);
  assert.equal(fresh.talentRevokedFingerprint, null);

  // 服务端 403/200003 标记撤销后，同 cookie 常规巡检不得覆盖回 true
  const revokedPrev = {
    ...fresh,
    talentLoggedIn: false,
    talentLastOkAt: now1,
    talentRevokedFingerprint: metaOld.tokenFingerprint,
    talentRevokedAt: now1 + 1000,
  };
  const stillRevoked = resolveTalentAnchorState(revokedPrev, metaOld, null, now1 + 60_000);
  assert.equal(stillRevoked.talentLoggedIn, false, "磁盘残留同指纹 cookie 不得把 talentLoggedIn 覆盖回 true");
  assert.equal(stillRevoked.talentLastOkAt, now1, "撤销态不得刷新 talentLastOkAt");
  assert.equal(stillRevoked.talentRevokedFingerprint, metaOld.tokenFingerprint);

  // 新写入 talent_token（指纹变化） -> 自动恢复在线并清除撤销标记
  const afterRelogin = resolveTalentAnchorState(stillRevoked, metaNew, null, now1 + 120_000);
  assert.equal(afterRelogin.talentLoggedIn, true, "新写入 talent_token 应恢复 talentLoggedIn=true");
  assert.equal(afterRelogin.talentRevokedFingerprint, null);
  assert.equal(afterRelogin.talentTokenFingerprint, metaNew.tokenFingerprint);

  // 升级自旧版遗留台账（status.json 无指纹、talent-bridge.json 已有 403 且到期时间未变）
  const legacyPrev = { talentLoggedIn: true, talentExpiresAt: exp1, talentLastOkAt: now1 };
  const legacyBridge = { lastResult: "bind_channels_failed", bindStatus: 403, lastFailAt: now1 - 5000 };
  assert.equal(isBridgeStateRevoked(legacyBridge), true);
  const latched = resolveTalentAnchorState(legacyPrev, metaOld, legacyBridge, now1 + 10_000);
  assert.equal(latched.talentLoggedIn, false, "旧版遗留 403 台账应在首次巡检锁定撤销态");
  assert.equal(latched.talentRevokedFingerprint, metaOld.tokenFingerprint);

  // 遗留态重登后连续巡检 2 次都保持 true（不被旧版无指纹台账再次误杀）
  const recovered1 = resolveTalentAnchorState(latched, metaNew, legacyBridge, now1 + 20_000);
  assert.equal(recovered1.talentLoggedIn, true);
  const recovered2 = resolveTalentAnchorState(recovered1, metaNew, legacyBridge, now1 + 30_000);
  assert.equal(recovered2.talentLoggedIn, true, "新 token 写入后再次巡检必须保持在线");

  // 经 probe-talent 再次成功验证（lastProbeOkAt > lastFailAt）-> 台账不再视为撤销
  assert.equal(
    isBridgeStateRevoked({ ...legacyBridge, lastProbeOkAt: now1 + 40_000 }),
    false,
    "probe-talent 成功后应解除台账撤销态"
  );
}

// 1.3 退避期 / 冷却期 / 锁忙不累加 consecutiveFailures
{
  const prev3 = { lastAttemptAt: 1000, result: "bind_channels_failed", ms: 2000, consecutiveFailures: 3 };
  const b1 = nextBridgeStatus(prev3, { ok: false, result: "backoff", ms: 0, consecutiveFailures: 3 }, 2000);
  assert.equal(b1.consecutiveFailures, 3, "backoff 不得累加 consecutiveFailures");
  assert.equal(b1.result, "backoff");

  // 即使 attempt 未携带 consecutiveFailures，也不累加
  const b2 = nextBridgeStatus(prev3, { ok: false, result: "backoff", ms: 0 }, 3000);
  assert.equal(b2.consecutiveFailures, 3);

  // 即使历史 status.json 已被旧版本累加到 13，backoff 携带真实值 3 时会回正为 3
  const stale13 = { ...prev3, consecutiveFailures: 13 };
  const b3 = nextBridgeStatus(stale13, { ok: false, result: "backoff", ms: 0, consecutiveFailures: 3 }, 4000);
  assert.equal(b3.consecutiveFailures, 3);

  for (const skip of ["cooldown", "busy", "publish_busy"]) {
    const res = nextBridgeStatus(prev3, { ok: false, result: skip, ms: 0 }, 5000);
    assert.equal(res.consecutiveFailures, 3, `${skip} 不得累加 consecutiveFailures`);
  }

  // 真实失败正常递增；成功清零
  const realFail = nextBridgeStatus({ consecutiveFailures: 1 }, { ok: false, result: "bind_channels_failed", ms: 500 }, 6000);
  assert.equal(realFail.consecutiveFailures, 2);
  const okRes = nextBridgeStatus(prev3, { ok: true, result: "ok", ms: 4000 }, 7000);
  assert.equal(okRes.consecutiveFailures, 0);
}

// 1.4 页面刷页心跳：默认关闭，避免 talentBridge='off' 下启动无意义后台窗口
{
  const now = 1_800_000_000_000;
  assert.equal(
    shouldRunBrowserHeartbeat({ browserHeartbeatHours: 0 }, "off", { loggedIn: true }, now),
    false,
    "默认 browserHeartbeatHours=0 时不得触发页面心跳"
  );
  assert.equal(
    shouldRunBrowserHeartbeat({}, "off", { loggedIn: true }, now),
    false,
    "缺省配置不得触发页面心跳"
  );
  assert.equal(
    shouldRunBrowserHeartbeat({ browserHeartbeatHours: 12 }, "auto", { loggedIn: true }, now),
    false,
    "auto 模式不走页面心跳"
  );
  assert.equal(
    shouldRunBrowserHeartbeat({ browserHeartbeatHours: 12 }, "off", { loggedIn: false }, now),
    false,
    "未登录时不走页面心跳"
  );
  assert.equal(
    shouldRunBrowserHeartbeat({ browserHeartbeatHours: 12 }, "off", { loggedIn: true }, now),
    true,
    "仅显式开启 browserHeartbeatHours>0 且在线时才触发"
  );
}

/* ===================== 2. Electron 隔离集成单测 ===================== */

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-keepalive-state-"));
  const integrationBundle = path.join(cache, "keepalive-integration-test.cjs");
  const entryTmp = path.join(cache, "keepalive-integration-entry.js");
  fs.writeFileSync(
    entryTmp,
    [
      "export * from '../../src/main/services/sphKeepalive/localKeepalive.js';",
      "export * from '../../src/main/services/sphKeepalive/talentBridge.js';",
      "export * from '../../src/main/services/sphKeepalive/store.js';",
      "export { normalizeKeepaliveConfig } from '../../src/shared/keepaliveConfig.js';",
    ].join("\n")
  );
  buildSync({
    entryPoints: [entryTmp],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    outfile: integrationBundle,
  });

  const futureSec = Math.floor((Date.now() + 30 * 86400 * 1000) / 1000);
  const partition = "persist:fixture_sph视频号";
  const accountId = createHash("sha256").update(partition).digest("hex").slice(0, 16);

  // 写入账号记录供 accountLookup 读取（严格隔离在 tmpDir/docs/Zen FlowCast/data/account/）
  const docsDir = path.join(tmpDir, "docs");
  const userDataDir = path.join(tmpDir, "userData");
  const accountDir = path.join(docsDir, "Zen FlowCast", "data", "account");
  fs.mkdirSync(accountDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(accountDir, "2026-12-09.json"),
    JSON.stringify([{ pt: "视频号", phone: "fixture_sph", accountKey: "fixture_sph", accountName: "测试视频号" }])
  );

  let currentTokenValue = "token-v1-abc";
  let sphLoggedIn = false;
  let bindResponse = { status: 403, ok: false, json: { errCode: 200003 }, textLen: 20 };
  let browserWindowCount = 0;

  const mockSession = {
    cookies: {
      async get() {
        return [
          { name: "talent_token", value: currentTokenValue, domain: "store.weixin.qq.com", path: "/", hostOnly: true, expirationDate: futureSec },
          { name: "talent_rand", value: "rand-1", domain: "store.weixin.qq.com", path: "/", hostOnly: true, expirationDate: futureSec },
          { name: "talent_magic", value: "magic-1", domain: "store.weixin.qq.com", path: "/", hostOnly: true, expirationDate: futureSec },
          { name: "sessionid", value: "sph-sess-1", domain: "channels.weixin.qq.com", path: "/", hostOnly: true, expirationDate: futureSec },
        ];
      },
      async set() {},
      async flushStore() {},
    },
    async flushStorageData() {},
    async setProxy() {},
  };

  class MockBrowserWindow {
    constructor() {
      browserWindowCount++;
      this._destroyed = false;
      this._url = "https://store.weixin.qq.com/talent/home";
      this.webContents = {
        setUserAgent() {},
        getURL: () => this._url,
        executeJavaScript: async (code) => {
          if (code.includes("getBindChannelList")) {
            return JSON.stringify(bindResponse);
          }
          if (code.includes("document.cookie")) {
            return JSON.stringify({
              headers: { biz_magic: "", mcn_magic: "", talent_magic: "magic-1", wecom_magic: "" },
              finder: "",
            });
          }
          return JSON.stringify({ status: 200, ok: true, json: {} });
        },
      };
    }
    async loadURL(url) {
      this._url = url;
    }
    isDestroyed() {
      return this._destroyed;
    }
    destroy() {
      this._destroyed = true;
    }
  }

  const { EventEmitter } = require("node:events");
  const mockElectron = {
    app: {
      getPath: (name) => (name === "documents" ? docsDir : userDataDir),
      isPackaged: false,
    },
    safeStorage: { isEncryptionAvailable: () => false },
    session: { fromPartition: () => mockSession },
    BrowserWindow: MockBrowserWindow,
    Notification: { isSupported: () => false },
    net: {
      request() {
        const req = new EventEmitter();
        req.abort = () => {};
        req.write = () => {};
        req.end = () =>
          queueMicrotask(() => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.headers = { "content-type": "application/json" };
            req.emit("response", res);
            res.emit("data", JSON.stringify({ errCode: sphLoggedIn ? 0 : 300334 }));
            res.emit("end");
          });
        return req;
      },
    },
  };

  const origLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === "electron") return mockElectron;
    return origLoad.call(this, name, ...args);
  };
  try {
    const mod = require(integrationBundle);

    // 确认默认配置 talentBridge === 'off'
    assert.equal(mod.getTalentBridgeMode(), "off");
    const defaultCfg = mod.normalizeKeepaliveConfig();
    assert.equal(defaultCfg.talentBridge, "off");
    assert.equal(defaultCfg.browserHeartbeatHours, 0);

    // 2.1 talentBridge='off' 下巡检：不开隐藏窗（不换票也不刷 /platform 心跳），仍准确检出 expired
    browserWindowCount = 0;
    const check1 = await mod.checkLocal(defaultCfg);
    assert.equal(browserWindowCount, 0, "talentBridge='off' 常规巡检不得打开任何隐藏窗口");
    assert.equal(check1.accounts.length, 1);
    assert.equal(check1.accounts[0].status, "expired");
    assert.equal(check1.accounts[0].talentLoggedIn, true);

    // 即使视频号在线，talentBridge='off' 也不开 /platform 刷页心跳窗口；且从 expired 恢复在线会更新 firstConfirmedAt
    sphLoggedIn = true;
    const checkOnline = await mod.checkLocal(defaultCfg);
    assert.equal(browserWindowCount, 0, "在线态下默认关闭页面心跳，不得打开隐藏窗口");
    assert.equal(checkOnline.accounts[0].status, "healthy");
    assert.ok(checkOnline.accounts[0].lastOkAt > 0, "在线态应刷新 lastOkAt");
    assert.ok(checkOnline.accounts[0].issuedAt > 0, "从过期恢复在线应刷新 issuedAt");
    sphLoggedIn = false;

    // 2.2 probe-talent 返回 403 / errCode=200003 -> 立即把 status.json 的 talentLoggedIn 置为 false
    const probe403 = await mod.probeTalentBridge({ partition, accountId, phone: "fixture_sph" });
    assert.equal(probe403.ok, false);
    assert.equal(probe403.status, 403);
    assert.equal(probe403.errCode, 200003);
    assert.equal(probe403.sessionRevoked, true);
    assert.equal(mod.readStatus().accounts[accountId].talentLoggedIn, false);

    // 后续常规巡检：同 cookie 仍在磁盘，不得无条件覆盖回 true
    const beforeWins = browserWindowCount;
    const checkAfter403 = await mod.checkLocal(defaultCfg);
    assert.equal(browserWindowCount, beforeWins, "常规巡检不打开隐藏窗");
    assert.equal(
      checkAfter403.accounts[0].talentLoggedIn,
      false,
      "403/200003 失效后常规巡检不得仅凭磁盘 cookie 覆盖回 true"
    );

    // 模拟重新扫码写入新 talent_token -> 常规巡检恢复 talentLoggedIn=true
    currentTokenValue = "token-v2-xyz";
    const checkAfterNewToken = await mod.checkLocal(defaultCfg);
    assert.equal(
      checkAfterNewToken.accounts[0].talentLoggedIn,
      true,
      "talent_token 更新后常规巡检应恢复 talentLoggedIn=true"
    );

    // 2.3 auto 模式下处于退避期返回 backoff -> consecutiveFailures 保持在真实值 3，不再累加
    const bridgeFile = path.join(userDataDir, "keepalive", "talent-bridge.json");
    fs.mkdirSync(path.dirname(bridgeFile), { recursive: true });
    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({
        accounts: {
          [accountId]: {
            consecutiveFailures: 3,
            lastFailAt: Date.now() - 60_000,
            lastResult: "bind_channels_failed",
            bindStatus: 500,
          },
        },
      })
    );
    mod.patchAccountStatus(accountId, {
      bridge: { lastAttemptAt: Date.now() - 60_000, result: "bind_channels_failed", ms: 1200, consecutiveFailures: 3 },
    });
    const autoCfg = mod.normalizeKeepaliveConfig({ talentBridge: "auto" });
    const winsBeforeBackoff = browserWindowCount;
    await mod.checkLocal(autoCfg);
    await mod.checkLocal(autoCfg);
    const afterBackoff = await mod.checkLocal(autoCfg);
    assert.equal(browserWindowCount, winsBeforeBackoff, "退避期内不应起隐藏窗");
    assert.equal(afterBackoff.accounts[0].bridge.result, "backoff");
    assert.equal(
      afterBackoff.accounts[0].bridge.consecutiveFailures,
      3,
      "退避期连续多次巡检不得累加 consecutiveFailures"
    );

    // 2.4 reviveSphViaTalent 在 auto 模式下遇到 403/200003 -> 立即将 talentLoggedIn 置为 false，不被 localKeepalive 覆盖回 true
    currentTokenValue = "token-v3-revive403";
    fs.rmSync(bridgeFile, { force: true });
    bindResponse = { status: 403, ok: false, json: { errCode: 200003 }, textLen: 20 };
    const afterRevive403 = await mod.checkLocal(autoCfg);
    assert.equal(afterRevive403.accounts[0].bridge.result, "bind_channels_failed");
    assert.equal(afterRevive403.accounts[0].bridge.consecutiveFailures, 1);
    assert.equal(
      afterRevive403.accounts[0].talentLoggedIn,
      false,
      "revive 返回 403/200003 后 status.json 的 talentLoggedIn 必须立即置为 false"
    );
    const winsAfterRevive403 = browserWindowCount;
    const checkAgainAfterRevive403 = await mod.checkLocal(autoCfg);
    assert.equal(browserWindowCount, winsAfterRevive403, "已知 403 撤销态在 auto 模式下也不再重复起窗盲试");
    assert.equal(checkAgainAfterRevive403.accounts[0].talentLoggedIn, false);

    // 2.5 probe-talent 再次返回 200 -> 解除撤销并恢复 talentLoggedIn=true
    bindResponse = {
      status: 200,
      ok: true,
      json: { errCode: 0, finderList: [{ finderUsername: "v2_demo_finder", nickname: "测试视频号" }] },
      textLen: 80,
    };
    const probe200 = await mod.probeTalentBridge({ partition, accountId, phone: "fixture_sph" });
    assert.equal(probe200.ok, true);
    assert.equal(mod.readStatus().accounts[accountId].talentLoggedIn, true);
    const checkAfterProbe200 = await mod.checkLocal(defaultCfg);
    assert.equal(checkAfterProbe200.accounts[0].talentLoggedIn, true);
  } finally {
    Module._load = origLoad;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("test-sph-keepalive-state passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
