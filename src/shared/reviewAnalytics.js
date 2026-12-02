"use strict";

const DAY_MS = 86400000;
const CHINA_OFFSET_MS = 8 * 3600000;
const MATCH_WINDOW_DAYS = 3;
const MATCH_MIN_SIMILARITY = 0.68;
const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const UNKNOWN_TITLES = new Set(["无标题", "未命名", "暂无标题", "untitled"]);

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function readCount(values, signed = false) {
  for (const value of values) {
    let count = value;
    if (typeof value === "string") {
      const text = value.trim();
      if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) continue;
      count = Number(text.replace(/,/g, ""));
    }
    if (Number.isSafeInteger(count) && (signed || count >= 0)) return count;
  }
  return null;
}

function calendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : "";
}

function readPublishedDate(value, milliseconds = false) {
  const text = cleanText(value);
  let timestamp;
  let hasTime = true;
  if (typeof value === "number" || /^\d+$/.test(text)) {
    const number = Number(value);
    timestamp = !milliseconds && number < 10000000000 ? number * 1000 : number;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  } else if (value instanceof Date) {
    timestamp = value.getTime();
  } else {
    const match = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i);
    if (!match || !calendarDate(match[1])) return null;
    const [, date, time, zone] = match;
    hasTime = Boolean(time);
    timestamp = Date.parse(`${date}T${time || "00:00"}${zone || "+08:00"}`);
  }
  const instant = new Date(timestamp);
  const local = new Date(timestamp + CHINA_OFFSET_MS);
  if (!Number.isFinite(instant.getTime()) || !Number.isFinite(local.getTime())) return null;
  const date = local.toISOString().slice(0, 10);
  if (!calendarDate(date)) return null;
  return {
    publishedAt: hasTime ? instant.toISOString() : null,
    date,
    hour: hasTime ? local.getUTCHours() : null,
    weekday: local.getUTCDay() || 7,
  };
}

function ratio(numerator, denominator) {
  return numerator !== null && denominator > 0 ? numerator / denominator : null;
}

function normalizeReviewWork(source = {}) {
  const published = readPublishedDate(source.publishTime, true) ||
    readPublishedDate(source.publishedAt) || readPublishedDate(source.date) ||
    { publishedAt: null, date: "", hour: null, weekday: null };
  const views = readCount([source.views, source.play, source.plays]);
  const likes = readCount([source.likes, source.like]);
  const comments = readCount([source.comments, source.comment]);
  const shares = readCount([source.shares, source.share]);
  const favorites = readCount([source.favorites, source.favorite, source.collect]);
  const fansDelta = readCount([source.fansDelta], true);
  const observedInteractions = [likes, comments, shares, favorites].filter((value) => value !== null);
  const interactions = observedInteractions.length ? observedInteractions.reduce((sum, value) => sum + value, 0) : null;
  const closedViews = source.closedStats ? readCount([source.closedStats.views, source.closedStats.play]) : null;
  return {
    ...source,
    ...published,
    groupName: cleanText(source.groupName) || cleanText(source.group),
    platform: cleanText(source.platform),
    title: cleanText(source.title),
    views,
    likes,
    comments,
    shares,
    favorites,
    fansDelta,
    interactions,
    interactionMetricCount: observedInteractions.length,
    engagementRate: ratio(interactions, views),
    followRate: ratio(fansDelta, views),
    longTailPlayDelta: views === null || closedViews === null ? null : views - closedViews,
    shareToLikeRatio: ratio(shares, likes),
    tags: [],
  };
}

function selectList(value) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.map(cleanText).filter(Boolean))];
}

function normalizeFilters(filters) {
  return {
    startDate: calendarDate(cleanText(filters.startDate)),
    endDate: calendarDate(cleanText(filters.endDate)),
    platforms: selectList(filters.platforms == null ? filters.platform : filters.platforms),
    groups: selectList(filters.groups == null ? filters.group : filters.groups),
    keyword: cleanText(filters.keyword),
  };
}

function filterNormalizedWorks(works, filters) {
  const keyword = filters.keyword.normalize("NFKC").toLowerCase();
  return works.filter((work) => {
    if ((filters.startDate || filters.endDate) && !work.date) return false;
    if (filters.startDate && work.date < filters.startDate) return false;
    if (filters.endDate && work.date > filters.endDate) return false;
    if (filters.platforms.length && !filters.platforms.includes(work.platform)) return false;
    if (filters.groups.length && !filters.groups.includes(work.groupName)) return false;
    return !keyword || work.title.normalize("NFKC").toLowerCase().includes(keyword);
  });
}

function normalizeWorks(works) {
  return (Array.isArray(works) ? works : [])
    .filter((work) => work && typeof work === "object" && !Array.isArray(work))
    .map(normalizeReviewWork);
}

function filterReviewWorks(works, filters = {}) {
  return filterNormalizedWorks(normalizeWorks(works), normalizeFilters(filters));
}

function sumKnown(works, field) {
  const values = works.map((work) => work[field]).filter((value) => value !== null);
  return { total: values.length ? values.reduce((sum, value) => sum + value, 0) : null, count: values.length };
}

function aggregateRate(works, rateField, numeratorField) {
  const eligible = works.filter((work) => work[rateField] !== null);
  return ratio(sumKnown(eligible, numeratorField).total, sumKnown(eligible, "views").total);
}

function summarize(works) {
  const views = sumKnown(works, "views");
  const interactions = sumKnown(works, "interactions");
  const fans = sumKnown(works, "fansDelta");
  return {
    workCount: works.length,
    views: views.total,
    interactions: interactions.total,
    fansDelta: fans.total,
    engagementRate: aggregateRate(works, "engagementRate", "interactions"),
    followRate: aggregateRate(works, "followRate", "fansDelta"),
    viewCount: views.count,
    interactionCount: interactions.count,
    fansCount: fans.count,
    engagementCount: works.filter((work) => work.engagementRate !== null).length,
    followCount: works.filter((work) => work.followRate !== null).length,
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarizeBucket(works) {
  return {
    ...summarize(works),
    medianViews: median(works.map((work) => work.views).filter((value) => value !== null)),
    medianEngagementRate: median(works.map((work) => work.engagementRate).filter((value) => value !== null)),
  };
}

function groupWorks(works, key) {
  const groups = new Map();
  for (const work of works) {
    const value = work[key];
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(work);
  }
  return groups;
}

function addMedianTags(works, metric, above, below) {
  const eligible = works.filter((work) => work[metric] !== null);
  if (eligible.length < 3) return;
  const typical = median(eligible.map((work) => work[metric]));
  for (const work of eligible) {
    if (work[metric] > typical) work.tags.push(above);
    if (work[metric] < typical) work.tags.push(below);
  }
}

function collectPlatformStats(works) {
  return Array.from(groupWorks(works, "platform"), ([platform, rows]) => {
    if (platform) {
      addMedianTags(rows, "views", "高于播放中位数", "低于播放中位数");
      // Compare only works with the same available interaction fields on this platform.
      for (const partition of groupWorks(rows.map((work) => ({
        work,
        fields: [work.likes, work.comments, work.shares, work.favorites].map((value) => value !== null).join(","),
      })), "fields").values()) {
        addMedianTags(partition.map(({ work }) => work), "engagementRate", "高于互动率中位数", "低于互动率中位数");
      }
    }
    return { platform, ...summarizeBucket(rows) };
  });
}

function collectTiming(works, type) {
  return Array.from(groupWorks(works, type))
    .filter(([value]) => value !== null)
    .sort(([a], [b]) => a - b)
    .map(([value, rows]) => {
      const key = type === "hour" ? String(value).padStart(2, "0") : String(value);
      const label = type === "hour" ? `${key}:00–${key}:59` : WEEKDAYS[value - 1];
      return { [type]: value, key, label, ...summarizeBucket(rows) };
    });
}

function titleWithoutHashtags(title) {
  return title.normalize("NFKC").toLowerCase().replace(/(^|[^a-z0-9])#[^#\s]+/g, "$1");
}

function bigrams(title) {
  const pairs = new Map();
  for (let i = 0; i < title.length - 1; i++) {
    const pair = title.slice(i, i + 2);
    pairs.set(pair, (pairs.get(pair) || 0) + 1);
  }
  return pairs;
}

function titleSimilarity(left, right) {
  if (left.numbers !== right.numbers) return 0;
  if (left.key === right.key) return 1;
  if (Math.min(left.key.length, right.key.length) < 6) return 0;
  let overlap = 0;
  for (const [pair, count] of left.pairs) overlap += Math.min(count, right.pairs.get(pair) || 0);
  return 2 * overlap / (left.key.length + right.key.length - 2);
}

function matchWorks(works) {
  const candidates = works.flatMap((work, index) => {
    if (!work.platform || !work.date) return [];
    const title = titleWithoutHashtags(work.title);
    const key = title.replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 180);
    if (key.length < 4 || UNKNOWN_TITLES.has(key)) return [];
    const numbers = (title.match(/\d+(?:\.\d+)?/g) || []).join(",");
    return [{ work, index, key, numbers, pairs: bigrams(key), day: Date.parse(`${work.date}T00:00:00Z`) / DAY_MS }];
  }).sort((a, b) => a.day - b.day);
  const candidatesByScore = [];
  for (let i = 0; i < candidates.length; i++) {
    const left = candidates[i];
    for (let j = i + 1; j < candidates.length; j++) {
      const right = candidates[j];
      const daysApart = right.day - left.day;
      if (daysApart > MATCH_WINDOW_DAYS) break;
      if (left.work.platform === right.work.platform) continue;
      const similarity = titleSimilarity(left, right);
      if (similarity >= MATCH_MIN_SIMILARITY) candidatesByScore.push({ left, right, similarity, daysApart });
    }
  }
  candidatesByScore.sort((a, b) => b.similarity - a.similarity || a.daysApart - b.daysApart);
  const used = new Map();
  const matches = [];
  for (const { left, right, similarity, daysApart } of candidatesByScore) {
    if (!used.has(left.index)) used.set(left.index, new Set());
    if (!used.has(right.index)) used.set(right.index, new Set());
    if (used.get(left.index).has(right.work.platform) || used.get(right.index).has(left.work.platform)) continue;
    used.get(left.index).add(right.work.platform);
    used.get(right.index).add(left.work.platform);
    matches.push({ left: left.work, right: right.work, similarity, daysApart });
  }
  return matches;
}

function analyzeReviews(works, filters = {}) {
  const normalizedFilters = normalizeFilters(filters);
  const filtered = filterNormalizedWorks(normalizeWorks(works), normalizedFilters);
  filtered.sort((a, b) => `${b.date} ${b.publishedAt || ""}`.localeCompare(`${a.date} ${a.publishedAt || ""}`));
  return {
    works: filtered,
    summary: summarize(filtered),
    platformStats: collectPlatformStats(filtered),
    timingBuckets: collectTiming(filtered, "hour"),
    weekdays: collectTiming(filtered, "weekday"),
    matches: matchWorks(filtered),
    filters: normalizedFilters,
  };
}

const WORK_COLUMNS = [
  ["发布日期（北京时间）", "date"], ["发布时（北京时间）", "hour"], ["平台", "platform"],
  ["分组", "groupName"], ["标题", "title"], ["播放/阅读", "views"], ["点赞", "likes"],
  ["评论", "comments"], ["分享", "shares"], ["收藏", "favorites"], ["已采互动", "interactions"],
  ["互动率", "engagementRate", true], ["作品涨粉", "fansDelta"], ["涨粉率", "followRate", true],
  ["长尾播放增量", "longTailPlayDelta"], ["分享/点赞", "shareToLikeRatio", true], ["标签", "tags"],
];

function displayValue(value, percent = false) {
  if (value == null) return "";
  if (percent) return `${(value * 100).toFixed(2)}%`;
  return Array.isArray(value) ? value.join("、") : value;
}

function mdCell(value) {
  return String(value == null || value === "" ? "—" : value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\|`*_\[\]~]/g, "\\$&");
}

function mdTable(headers, rows) {
  const row = (cells) => `| ${cells.map(mdCell).join(" | ")} |`;
  return [row(headers), row(headers.map(() => "---")), ...rows.map(row)].join("\n");
}

function summaryCells(summary) {
  return [summary.workCount, summary.views, summary.interactions, displayValue(summary.engagementRate, true),
    summary.fansDelta, displayValue(summary.followRate, true)];
}

function buildReviewMarkdown(report) {
  const { summary, filters, platformStats, timingBuckets, weekdays, matches, works } = report;
  const columns = ["作品数", "播放/阅读", "已采互动", "互动率", "作品涨粉", "涨粉率"];
  const bucketTable = (label, rows) => rows.length ? mdTable([label, ...columns, "播放/阅读中位数"],
    rows.map((row) => [row.label || row.platform, ...summaryCells(row), row.medianViews])) : "暂无样本。";
  return [
    "# 作品复盘报告",
    `筛选日期（北京时间） ${mdCell(filters.startDate || "不限")} 至 ${mdCell(filters.endDate || "不限")}。`,
    `平台 ${mdCell(filters.platforms.join("、") || "全部")}，分组 ${mdCell(filters.groups.join("、") || "全部")}，关键词 ${mdCell(filters.keyword || "不限")}。`,
    "## 总览",
    mdTable(columns, [summaryCells(summary)]),
    `指标覆盖 ${summary.viewCount} 条有播放或阅读量，${summary.interactionCount} 条有互动，${summary.engagementCount} 条可算互动率，${summary.fansCount} 条有涨粉，${summary.followCount} 条可算涨粉率。`,
    "已采互动为已知的点赞、评论、分享和收藏之和。汇总比率按具备分子和正分母的作品计算。不同平台的统计口径和作品上线时长可能有差异，未知项显示为 —。",
    "## 平台表现",
    bucketTable("平台", platformStats),
    "## 发布时段（北京时间）",
    bucketTable("小时", timingBuckets),
    bucketTable("星期", weekdays),
    "时段与星期数据反映当前样本的观察结果。",
    "## 跨平台疑似同稿",
    `候选作品的发布时间相隔最多 ${MATCH_WINDOW_DAYS} 个自然日，标题相似度至少 ${Math.round(MATCH_MIN_SIMILARITY * 100)}%，可按标题与发布日期人工核对。`,
    matches.length ? mdTable(["平台", "标题", "日期", "播放/阅读", "对照平台", "对照标题", "对照日期", "对照播放/阅读", "相似度", "相隔天数"],
      matches.map(({ left, right, similarity, daysApart }) => [left.platform, left.title, left.date, left.views,
        right.platform, right.title, right.date, right.views, displayValue(similarity, true), daysApart])) : "暂无符合条件的候选。",
    "## 作品明细",
    works.length ? mdTable(WORK_COLUMNS.map(([label]) => label), works.map((work) => (
      WORK_COLUMNS.map(([, key, percent]) => displayValue(work[key], percent))
    ))) : "暂无符合筛选条件的作品。",
  ].join("\n\n") + "\n";
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (typeof value === "string" && (/^[\s\u200B-\u200D\u2060]*[=+@-]/.test(text.normalize("NFKC")) || /^[\t\r\n]/.test(text))) {
    text = "'" + text;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function buildReviewCsv(report) {
  const rows = [WORK_COLUMNS.map(([label]) => label), ...report.works.map((work) => (
    WORK_COLUMNS.map(([, key, percent]) => work[key] == null ? "" : percent ? work[key] : displayValue(work[key]))
  ))];
  for (let i = 0; i < WORK_COLUMNS.length; i++) {
    if (WORK_COLUMNS[i][2]) rows[0][i] += "（小数）";
  }
  return "\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

module.exports = {
  analyzeReviews,
  buildReviewAnalytics: analyzeReviews,
  normalizeReviewWork,
  filterReviewWorks,
  buildReviewMarkdown,
  buildReviewCsv,
};
