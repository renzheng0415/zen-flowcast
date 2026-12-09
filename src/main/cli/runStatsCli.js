"use strict";

/**
 * 数据统计 CLI：复用 dataStats 采集层（页面上下文 fetch，复用分组登录态）。
 * 输出 JSON 到 stdout（MCP runner 与脚本可直接消费）。
 */

import { collectAccount } from "../services/dataStats/collector.js";
import store from "../services/dataStats/store.js";
import { findAccountRecordFlexible, resolveTaskPartition } from "../services/accountLookup.js";
import { legacyPhoneGroup } from "../../shared/accountIdentity.js";
import { createHash } from "node:crypto";
import { reviveSphViaTalent } from "../services/sphKeepalive/talentBridge.js";
import { getTalentBridgeMode } from "../services/sphKeepalive/store.js";

const normalizeTitle = (s) =>
  String(s || "").replace(/[\u200B-\u200D\uFEFF]/g, "").trim();

function print(data) {
  console.log(JSON.stringify(data, null, 2));
}

export async function runStatsCli({ action, platform, phone, title }) {
  // 与登录窗口同一套 partition 规则：优先按账号记录的 accountKey（新分组模型），
  // 未命中记录时回退历史「phone "-" 前缀」，否则带 "-" 的账号读不到登录态
  const partition = resolveTaskPartition({ phone, pt: platform });
  const accountRecord = findAccountRecordFlexible({ phone, pt: platform });
  const statsGroup = String(
    (accountRecord && accountRecord.group) || legacyPhoneGroup(phone) || phone || ""
  ).trim();

  if (action === "sync") {
    const startedAt = Date.now();
    try {
      const collect = async () => collectAccount({ partition, platform });
      let data;
      try {
        data = await collect();
      } catch (firstError) {
        const raw = (firstError && firstError.message) || String(firstError);
        const notLoggedIn =
          (firstError && firstError.code === "NOT_LOGGED_IN") || /^NOT_LOGGED_IN:/.test(raw);
        // 视频号掉线且显式启用 talentBridge=auto 时，先借道换票一次再重试
        if (platform === "视频号" && notLoggedIn && getTalentBridgeMode() === "auto") {
          const accountId = createHash("sha256").update(String(partition)).digest("hex").slice(0, 16);
          const revived = await reviveSphViaTalent({
            partition,
            accountId,
            phone,
            force: false,
          });
          if (revived.ok) {
            console.log(`[stats-sync] 借道换票成功（${revived.ms}ms），重试采集 1 次`);
            data = await collect();
          } else {
            console.error(`[stats-sync] 借道换票未成功：${revived.result}`);
            throw firstError;
          }
        } else {
          throw firstError;
        }
      }
      store.mergeDaily(statsGroup, platform, data.overview, data.fansHistory);
      store.mergeWorks(statsGroup, platform, data.works);
      store.writeMeta(statsGroup, platform, {
        lastCollectAt: Date.now(),
        lastError: "",
        workCount: data.works.length,
      });
      store.appendCollectLog({
        startedAt,
        finishedAt: Date.now(),
        cancelled: false,
        results: [
          {
            group: phone,
            platform,
            success: true,
            workCount: data.works.length,
          },
        ],
      });
      print({
        success: true,
        action: "sync",
        group: phone,
        platform,
        overview: data.overview,
        workCount: data.works.length,
        fansHistoryPoints: data.fansHistory.length,
      });
      return 0;
    } catch (err) {
      const rawMessage = (err && err.message) || String(err);
      const notLoggedIn = err?.code === "NOT_LOGGED_IN" || /^NOT_LOGGED_IN:/.test(rawMessage);
      const message = rawMessage.replace(/^NOT_LOGGED_IN:\s*/, "");
      store.writeMeta(statsGroup, platform, {
        lastCollectAt: Date.now(),
        lastError: message,
      });
      store.appendCollectLog({
        startedAt,
        finishedAt: Date.now(),
        cancelled: false,
        results: [{ group: phone, platform, success: false, error: message }],
      });
      print({
        success: false,
        action: "sync",
        group: phone,
        platform,
        ...(notLoggedIn ? { outcome: "needs_manual_verification" } : {}),
        error: message,
      });
      return notLoggedIn ? 5 : 1;
    }
  }

  if (action === "get") {
    const acc = store.readAccount(statsGroup, platform);
    const dates = Object.keys(acc.daily || {}).sort();
    const latestDate = dates.length ? dates[dates.length - 1] : null;
    const latest = latestDate ? acc.daily[latestDate] : null;
    print({
      success: Boolean(latest),
      action: "get",
      group: phone,
      platform,
      latestDate,
      latest,
      lastCollectAt: acc.meta.lastCollectAt || null,
      workCount: (acc.works || []).length,
      ...(latest
        ? {}
        : { hint: "本地暂无数据，请先运行 stats-sync 采集" }),
    });
    return latest ? 0 : 1;
  }

  if (action === "work") {
    const { works } = store.readAccount(statsGroup, platform);
    const hit = (works || []).find(
      (w) => normalizeTitle(w.title) === normalizeTitle(title)
    );
    if (!hit) {
      print({
        success: false,
        action: "work",
        group: phone,
        platform,
        title,
        error: `未找到该标题的视频（本库共 ${(works || []).length} 条，可用 stats-sync 更新后重试）`,
      });
      return 1;
    }
    print({
      success: true,
      action: "work",
      group: phone,
      platform,
      work: {
        workId: hit.workId,
        title: hit.title,
        url: hit.url || "",
        publishTime: hit.publishTime || 0,
        play: hit.play,
        like: hit.like,
        comment: hit.comment,
        share: hit.share,
        favorite: hit.favorite,
        fansDelta: hit.fansDelta,
        closedStats: hit.closedStats || null,
        updatedAt: hit.updatedAt || null,
      },
    });
    return 0;
  }

  print({ success: false, error: `未知动作: ${action}` });
  return 2;
}
