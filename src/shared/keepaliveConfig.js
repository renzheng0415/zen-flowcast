const choices = (value, values, fallback) => values.includes(value) ? value : fallback;
const bounded = (value, low, high, fallback) => typeof value === 'number' && Number.isFinite(value)
  ? Math.min(high, Math.max(low, value)) : fallback;
const text = (value) => typeof value === 'string' ? value.trim() : '';

export function normalizeKeepaliveConfig(raw = {}) {
  const config = raw || {};
  const checkIntervalMin = bounded(config.checkIntervalMin, 5, 240, 20);
  return {
    mode: choices(config.mode, ['local', 'cloud', 'off'], 'local'),
    checkIntervalMin,
    checkIntervalMax: Math.max(checkIntervalMin, bounded(config.checkIntervalMax, 5, 240, 28)),
    expiryWarnHours: bounded(config.expiryWarnHours, 1, 48, 20),
    desktopNotify: config.desktopNotify !== false,
    webhookUrl: text(config.webhookUrl),
    webhookType: choices(config.webhookType, ['generic', 'feishu', 'wecom', 'dingtalk'], 'generic'),
    cloudBaseUrl: text(config.cloudBaseUrl),
    apiToken: text(config.apiToken),
    pollIntervalSec: bounded(config.pollIntervalSec, 30, 3600, 120),
    // 借道换票：off=默认停用自动换票（保留手动 probe-talent/revive）/ observe=只记录状态 / auto=自动换票
    talentBridge: choices(config.talentBridge, ['auto', 'observe', 'off'], 'off'),
    // 页面刷页心跳（小时）：0=默认关闭（实测对视频号 sessionid 续命无效，仅保留 auth_data 轻探针检测）
    browserHeartbeatHours: bounded(config.browserHeartbeatHours, 0, 72, 0),
  };
}

export function computeSessionHealth(state = {}, nowMs = Date.now(), warningHours = 20) {
  const startedAt = state.loginAt || state.firstConfirmedAt;
  const ageHours = startedAt ? Math.max(0, nowMs - startedAt) / 3600000 : null;
  let status = 'unknown';
  if (state.loggedIn === false) status = 'expired';
  else if (state.networkWarning) status = 'network_warn';
  else if (state.loggedIn === true) status = ageHours >= warningHours ? 'expiring_soon' : 'healthy';
  return { status, ageHours, warningHours };
}

export function formatWebhookPayload(type, title, body) {
  const content = `${title}\n${body}`;
  if (type === 'feishu') return { msg_type: 'text', content: { text: content } };
  if (type === 'wecom' || type === 'dingtalk') return { msgtype: 'text', text: { content } };
  return { title, body };
}
