"use strict";

const assert = require("node:assert/strict");
const {
  analyzeReviews, normalizeReviewWork, filterReviewWorks, buildReviewMarkdown, buildReviewCsv,
} = require("../src/shared/reviewAnalytics");

function work(overrides = {}) {
  return {
    workId: "dy-1", platform: "抖音", group: "演示创作者", title: "深圳南山楼市四季度成交观察",
    publishTime: Date.parse("2026-11-29T16:40:00Z"),
    play: 100, like: 10, comment: 0, share: 2, favorite: 3, fansDelta: 4,
    ...overrides,
  };
}

const known = normalizeReviewWork(work({ play: "1,000", fansDelta: -2, closedStats: { play: 700 } }));
assert.equal(known.views, 1000);
assert.equal(known.likes, 10);
assert.equal(known.comments, 0);
assert.equal(known.interactions, 15);
assert.equal(known.engagementRate, 0.015);
assert.equal(known.fansDelta, -2);
assert.equal(known.followRate, -0.002);
assert.equal(known.shareToLikeRatio, 0.2);
assert.equal(known.longTailPlayDelta, 300);
assert.equal(known.publishedAt, "2026-11-29T16:40:00.000Z");
assert.equal(known.date, "2026-11-30");
assert.equal(known.hour, 0);
assert.equal(known.weekday, 1);

const absent = normalizeReviewWork({ play: "", like: null, comment: false, share: -1, favorite: "--", publishTime: 0 });
for (const field of ["views", "likes", "comments", "shares", "favorites", "interactions", "engagementRate",
  "publishedAt", "hour", "weekday", "fansDelta", "followRate", "longTailPlayDelta", "shareToLikeRatio"]) {
  assert.equal(absent[field], null, field);
}
const zero = normalizeReviewWork({ play: 0, like: 0, favorite: 0, share: 0, comment: 0, fansDelta: 0, closedStats: { play: 0 } });
assert.equal(zero.views, 0);
assert.equal(zero.fansDelta, 0);
assert.equal(zero.interactions, 0);
assert.equal(zero.longTailPlayDelta, 0);
assert.equal(zero.engagementRate, null);
assert.equal(zero.followRate, null);
assert.equal(zero.shareToLikeRatio, null);
assert.equal(normalizeReviewWork({ play: 50, like: "0", share: null }).engagementRate, 0);
assert.equal(normalizeReviewWork({ play: 50, like: "1e2" }).likes, null);
assert.equal(normalizeReviewWork({ views: 0, play: 99 }).views, 0);
assert.equal(normalizeReviewWork({ publishTime: "2026-02-30" }).date, "");
assert.equal(normalizeReviewWork({ publishTime: "2026-11-30 08:12:05" }).publishedAt, "2026-11-30T00:12:05.000Z");
assert.equal(normalizeReviewWork({ date: "2026-11-30" }).hour, null);
assert.equal(normalizeReviewWork({ date: "2026-11-30" }).weekday, 1);
assert.equal(normalizeReviewWork({ publishTime: 1000 }).publishedAt, "1970-01-01T00:00:01.000Z");

const filtered = filterReviewWorks([
  work({ title: "ＳＺ 成交" }),
  work({ group: "其他组", title: "SZ 成交" }),
  work({ platform: "视频号", title: "SZ 成交" }),
  work({ publishTime: "2026-12-01 00:00:00", title: "SZ 成交" }),
  work({ publishTime: 0, title: "SZ 成交" }),
], { startDate: "2026-11-30", endDate: "2026-11-30", platform: "抖音", groups: ["演示创作者"], keyword: "sz" });
assert.equal(filtered.length, 1);
assert.equal(filtered[0].title, "ＳＺ 成交");
assert.equal(filterReviewWorks([work({ publishTime: 0 })]).length, 1);

const summaryReport = analyzeReviews([
  { ...work(), play: 100, like: 10, comment: 0, share: 0, favorite: 0, fansDelta: 1 },
  { ...work(), play: 10, like: 3, comment: 0, share: 0, favorite: 0, fansDelta: 2 },
  { ...work(), play: 1000, like: null, comment: null, share: null, favorite: null, fansDelta: null },
  { ...work(), play: 0, like: 20, comment: null, share: null, favorite: null, fansDelta: 100 },
  { ...work(), play: null, like: 4, comment: null, share: null, favorite: null, fansDelta: null },
]);
assert.deepEqual(summaryReport.summary, {
  workCount: 5, views: 1110, interactions: 37, fansDelta: 103,
  engagementRate: 13 / 110, followRate: 3 / 110,
  viewCount: 4, interactionCount: 4, fansCount: 3, engagementCount: 2, followCount: 2,
});
assert.equal(summaryReport.platformStats[0].medianViews, 55);
assert.equal(summaryReport.timingBuckets[0].hour, 0);
assert.equal(summaryReport.timingBuckets[0].key, "00");
assert.equal(summaryReport.timingBuckets[0].workCount, 5);
assert.equal(summaryReport.weekdays[0].label, "周一");
assert.equal(analyzeReviews([{ date: "2026-11-30" }]).timingBuckets.length, 0);
assert.equal(analyzeReviews([]).summary.views, null);

const tagInputs = [
  work({ workId: "low", play: 50, like: 0, share: 0, favorite: 0 }),
  work({ workId: "middle", play: 100, like: 12 }),
  work({ workId: "high", play: 1000, like: 997 }),
  work({ workId: "missing", play: null, like: 8 }),
  work({ workId: "different-coverage", play: 300, like: 900, share: null }),
  work({ workId: "other-platform", platform: "视频号", play: 200000 }),
];
const tagRows = new Map(analyzeReviews(tagInputs).works.map((row) => [row.workId, row.tags]));
assert.deepEqual(tagRows.get("low"), ["低于播放中位数", "低于互动率中位数"]);
assert.deepEqual(tagRows.get("high"), ["高于播放中位数", "高于互动率中位数"]);
assert.deepEqual(tagRows.get("missing"), []);
assert.deepEqual(tagRows.get("different-coverage"), ["高于播放中位数"]);
assert.deepEqual(tagRows.get("other-platform"), []);
assert.equal(tagInputs[0].tags, undefined);

const matchReport = analyzeReviews([
  work({ workId: "original", title: "深圳南山11月楼市成交观察" }),
  work({ workId: "same-platform", title: "深圳南山11月楼市成交观察" }),
  work({ workId: "exact", platform: "视频号", publishTime: "2026-12-03 21:23:00", title: "深圳南山１１月楼市成交观察！ #楼市" }),
  work({ workId: "wrong-number", platform: "快手", title: "深圳南山12月楼市成交观察" }),
  work({ workId: "unknown-date", platform: "小红书", publishTime: 0, title: "深圳南山11月楼市成交观察" }),
  work({ workId: "placeholder-dy", title: "（无标题）" }),
  work({ workId: "placeholder-sph", platform: "视频号", title: "（无标题）" }),
]);
assert.equal(matchReport.matches.length, 1);
assert.equal(matchReport.matches[0].similarity, 1);
assert.equal(matchReport.matches[0].daysApart, 3);
assert.equal(matchReport.matches[0].right.workId, "exact");
const fuzzyReport = analyzeReviews([
  work({ title: "深圳南山11月楼市成交观察" }),
  work({ platform: "B站", publishTime: "2026-12-01 03:01:00", title: "深圳南山11月楼市成交新观察" }),
]);
assert.equal(fuzzyReport.matches.length, 1);
assert(fuzzyReport.matches[0].similarity > 0.68 && fuzzyReport.matches[0].similarity < 1);
assert.equal(analyzeReviews([
  work(),
  work({ platform: "小红书", publishTime: "2026-12-04 00:00:00" }),
]).matches.length, 0);
assert.equal(analyzeReviews([
  work({ title: "深圳房价3.5万成交观察" }),
  work({ platform: "小红书", title: "深圳房价35万成交观察" }),
]).matches.length, 0);

const exportReport = analyzeReviews([
  work({ title: '=HYPERLINK("no")|<b>标题</b>\n注释', play: 0, like: null, comment: 0, fansDelta: -2 }),
  work({ title: "＋１", play: 100, fansDelta: 0 }),
]);
const csv = buildReviewCsv(exportReport);
assert.equal(csv[0], "\uFEFF");
assert(csv.includes("\r\n"));
assert(csv.includes(`"'=HYPERLINK(""no"")|<b>标题</b>\n注释","0","","0"`));
assert(csv.includes(`"'＋１","100"`));
assert(csv.includes(`"-2"`));
assert(csv.includes(`"互动率（小数）"`));
const markdown = buildReviewMarkdown(exportReport);
assert(markdown.includes("## 跨平台疑似同稿"));
assert(markdown.includes("## 发布时段（北京时间）"));
assert(markdown.includes("\\|&lt;b&gt;标题&lt;/b&gt; 注释"));
assert(markdown.includes("| 0 | — | 0 |"));
assert(buildReviewMarkdown(analyzeReviews([])).includes("暂无符合筛选条件的作品"));

console.log("✓ 复盘归一化、筛选、汇总、中位数、跨平台匹配、时段分布和经营报表导出");
