const limits = { 抖音: [2, 14], 视频号: [1, 30], 小红书: [1, 14] };
const canonical = { dy: '抖音', sph: '视频号', xhs: '小红书', xiaohongshu: '小红书' };
const pad = (value) => String(value).padStart(2, '0');

export function normalizeScheduleMode(raw, { hasPublishAt, platform } = {}) {
  if (raw !== undefined && raw !== null && raw !== 'local' && raw !== 'platform') {
    throw new Error('定时模式须为 platform 或 local');
  }
  const supported = Boolean(limits[canonical[platform] || platform]);
  if (raw === 'platform' && (!supported || !hasPublishAt)) {
    throw new Error('平台预约需要抖音、视频号或小红书，并提供预约时间');
  }
  return raw || (hasPublishAt && supported ? 'platform' : 'local');
}

export function parsePlatformScheduleTime(raw, { platform, nowMs = Date.now() } = {}) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(raw || '').trim());
  const window = limits[canonical[platform] || platform];
  if (!match || !window) return { ok: false, error: '请输入预约时间 YYYY-MM-DD HH:mm[:ss]' };
  const [year, month, day, hour, minute, second = 0] = match.slice(1).map((value) => Number(value || 0));
  const date = new Date(year, month - 1, day, hour, minute, 0);
  if (year !== date.getFullYear() || month !== date.getMonth() + 1 || day !== date.getDate() ||
      hour !== date.getHours() || minute !== date.getMinutes() || second > 59) {
    return { ok: false, error: '预约日期或时间无效' };
  }
  const [minHours, maxDays] = window;
  const delta = date.getTime() - nowMs;
  if (delta < minHours * 3600000 || delta > maxDays * 86400000) {
    return { ok: false, error: `预约时间需提前 ${minHours} 小时至 ${maxDays} 天` };
  }
  return { ok: true, date, year, month, day, hour, minute, formatted: `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}` };
}

export function resolveDualCoverPair(coverPath, candidatePaths = []) {
  if (!coverPath) return null;
  const coverName = /(?:^|[\\/])cover_(4x3|3x4)\.(?:jpe?g|png|webp)$/i;
  const initial = coverPath.match(coverName);
  if (!initial) return null;
  const sibling = candidatePaths.find((candidate) => {
    const match = candidate.match(coverName);
    return match && match[1] !== initial[1] && candidate.slice(0, match.index) === coverPath.slice(0, initial.index);
  });
  if (!sibling) return null;
  return initial[1] === '4x3'
    ? { horizontalCover: coverPath, verticalCover: sibling }
    : { horizontalCover: sibling, verticalCover: coverPath };
}
