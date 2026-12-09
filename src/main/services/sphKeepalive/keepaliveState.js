"use strict";

/**
 * 视频号保活与带货助手锚状态流转的纯逻辑辅助函数（无 Electron 依赖，便于单测）。
 */

export const BRIDGE_SKIP_RESULTS = new Set(['backoff', 'cooldown', 'busy', 'publish_busy']);

export function extractBindErrCode(bind) {
  const json = bind && typeof bind.json === 'object' ? bind.json : null;
  if (!json) return null;
  if (json.errCode != null) return Number(json.errCode);
  if (json.respStatusCode != null) return Number(json.respStatusCode);
  return null;
}

/**
 * 判定 getBindChannelList 是否明确返回服务端会话失效（HTTP 403 或 errCode=200003）。
 */
export function isTalentSessionRevokedResponse(bind) {
  if (!bind || typeof bind !== 'object') return false;
  const status = bind.status != null ? Number(bind.status) : null;
  const errCode = extractBindErrCode(bind);
  return status === 403 || errCode === 200003;
}

/**
 * 判定 talent-bridge.json 中是否存在尚未恢复的 403 / 200003 / 登录页重定向失效记录。
 */
export function isBridgeStateRevoked(bridgeState) {
  if (!bridgeState || typeof bridgeState !== 'object') return false;
  const lastFailAt = Number(bridgeState.lastFailAt) || 0;
  const recoveredAt = Math.max(Number(bridgeState.lastOkAt) || 0, Number(bridgeState.lastProbeOkAt) || 0);
  if (!lastFailAt || recoveredAt > lastFailAt) return false;
  if (bridgeState.lastResult === 'store_offline' && bridgeState.revokedAt) return true;
  return (
    bridgeState.lastResult === 'bind_channels_failed' &&
    (Number(bridgeState.bindStatus) === 403 || Number(bridgeState.bindErrCode) === 200003)
  );
}

/**
 * 根据磁盘锚元数据 + 历史状态 + 换票台账计算最新的带货助手锚状态。
 *
 * 规则：
 * 1) 磁盘缺少必需锚或已过期 → talentLoggedIn = false，并清除旧撤销标记；
 * 2) 若此前服务端已明确返回 403 / 200003（或跳转到登录页）标记该 talent_token 失效，
 *    后续常规巡检不得仅凭磁盘残留的未过期持久化 cookie 无条件覆盖回 true；
 * 3) 仅当检测到新的 talent_token（不可逆指纹变化）或再次通过服务端实测成功验证时，才恢复为 true。
 */
export function resolveTalentAnchorState(previousState = {}, meta = {}, bridgeState = null, nowMs = Date.now()) {
  const prev = previousState || {};
  if (!meta || !meta.ok) {
    return {
      talentLoggedIn: false,
      talentExpiresAt: (meta && meta.expiresAt) || null,
      talentLastOkAt: prev.talentLastOkAt || null,
      talentTokenFingerprint: null,
      talentRevokedFingerprint: null,
      talentRevokedAt: null,
    };
  }

  const currentFp = meta.tokenFingerprint || null;
  let revokedFp = prev.talentRevokedFingerprint || null;
  let revokedAt = prev.talentRevokedAt || null;

  // 若 status.json 尚未记录撤销指纹，但台账存在未恢复的 403/200003 失效记录：
  // - 台账带 revokedTokenFingerprint 时直接继承；
  // - 旧版遗留台账无指纹时，只要磁盘 cookie 到期时间未变化且无更新的实测通过记录，即锁定当前指纹为已失效。
  const verifiedAt = Number(prev.talentVerifiedAt) || 0;
  if (!revokedFp && isBridgeStateRevoked(bridgeState) && verifiedAt <= (Number(bridgeState.lastFailAt) || 0)) {
    if (bridgeState.revokedTokenFingerprint) {
      revokedFp = bridgeState.revokedTokenFingerprint;
      revokedAt = bridgeState.revokedAt || bridgeState.lastFailAt || nowMs;
    } else if (
      !prev.talentTokenFingerprint &&
      prev.talentExpiresAt != null &&
      meta.expiresAt != null &&
      Number(prev.talentExpiresAt) === Number(meta.expiresAt)
    ) {
      revokedFp = currentFp;
      revokedAt = bridgeState.lastFailAt || nowMs;
    }
  }

  if (revokedFp || revokedAt) {
    const tokenChanged = Boolean(currentFp && revokedFp && currentFp !== revokedFp);
    if (!tokenChanged) {
      return {
        talentLoggedIn: false,
        talentExpiresAt: meta.expiresAt || null,
        talentLastOkAt: prev.talentLastOkAt || null,
        talentTokenFingerprint: currentFp,
        talentRevokedFingerprint: revokedFp || currentFp,
        talentRevokedAt: revokedAt || nowMs,
      };
    }
  }

  return {
    talentLoggedIn: true,
    talentExpiresAt: meta.expiresAt || null,
    talentLastOkAt: nowMs,
    talentTokenFingerprint: currentFp,
    talentRevokedFingerprint: null,
    talentRevokedAt: null,
  };
}

/**
 * 计算 status.json 中 bridge 摘要。
 * 退避期（backoff）/ 冷却期（cooldown）/ 锁忙（busy）/ 发布中（publish_busy）均未真正发起失败请求，
 * 不得继续累加 consecutiveFailures。
 */
export function nextBridgeStatus(prevBridge, reviveAttempt, nowMs = Date.now()) {
  const prevFailures = Number(prevBridge?.consecutiveFailures) || 0;
  const attempt = reviveAttempt || {};
  let consecutiveFailures;
  if (attempt.ok) {
    consecutiveFailures = 0;
  } else if (BRIDGE_SKIP_RESULTS.has(attempt.result)) {
    consecutiveFailures =
      attempt.consecutiveFailures != null && Number.isFinite(Number(attempt.consecutiveFailures))
        ? Number(attempt.consecutiveFailures)
        : prevFailures;
  } else if (attempt.consecutiveFailures != null && Number.isFinite(Number(attempt.consecutiveFailures))) {
    consecutiveFailures = Number(attempt.consecutiveFailures);
  } else {
    consecutiveFailures = prevFailures + 1;
  }
  return {
    lastAttemptAt: nowMs,
    result: attempt.result || 'unknown',
    ms: Number(attempt.ms) || 0,
    consecutiveFailures,
  };
}

/**
 * 判定是否执行视频号 /platform 页面刷页心跳。
 * 默认 browserHeartbeatHours=0（完全关闭，实测对 sessionid 续命无效，仅保留 auth_data 轻探针预警）。
 */
export function shouldRunBrowserHeartbeat(config = {}, bridgeMode = 'off', state = {}, nowMs = Date.now()) {
  const hours = Number(config && config.browserHeartbeatHours) || 0;
  if (hours <= 0) return false;
  if (bridgeMode === 'auto') return false;
  if (!state || state.loggedIn !== true) return false;
  const intervalMs = hours * 3600 * 1000;
  return !state.lastBrowserRefreshAt || nowMs - state.lastBrowserRefreshAt >= intervalMs;
}
