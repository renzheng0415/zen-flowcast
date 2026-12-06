"use strict";

import fs from "fs";
import path from "path";
import { app } from "electron";
import { changeData } from "../server/utils.js";
import { normalizeAccountRecordFields } from "../../shared/accountIdentity.js";

/**
 * 账号记录「分组新模型」一次性迁移。
 *
 * 给存量账号记录补齐 group / accountName / accountKey 三个新字段：
 *   group       = phone "-" 前缀
 *   accountName = phone "-" 后缀（无后缀 = 分组名）
 *   accountKey  = phone "-" 前缀（保证存量登录态 partition 逐字节不变）
 *
 * 顺带把数据统计目录里按历史「phone 全值」建的分组目录改名为「分组名」，
 * 保持统计历史连续（如 "主号组-皇汉科技AI" → "主号组"）。
 *
 * 每进程只执行一次（幂等：字段已存在时不改写）。在主进程启动、CLI 入口、
 * 内置服务 changeData 入口三处调用，覆盖 GUI / CLI / HTTP 三条链路。
 */

let migrated = false;

/** safeSeg 与 dataStats/store.js 保持一致 */
function safeSeg(name) {
  return String(name || "未命名").replace(/[\\/:*?"<>|]/g, "_");
}

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function mergeStatsPlatformDir(fromDir, toDir, backupDir) {
  const fromWorksRaw = readJsonSafe(path.join(fromDir, "works.json"), null);
  const toWorksRaw = readJsonSafe(path.join(toDir, "works.json"), null);
  if (fromWorksRaw && Array.isArray(fromWorksRaw.works)) {
    const targetWorks = toWorksRaw && Array.isArray(toWorksRaw.works) ? [...toWorksRaw.works] : [];
    const byId = new Map(targetWorks.filter((w) => w && w.workId).map((w) => [w.workId, w]));
    for (const incoming of fromWorksRaw.works) {
      if (!incoming || !incoming.workId) continue;
      const existing = byId.get(incoming.workId);
      if (!existing) {
        const copy = { ...incoming };
        targetWorks.push(copy);
        byId.set(copy.workId, copy);
        continue;
      }
      const newer = (incoming.updatedAt || 0) > (existing.updatedAt || 0) ? incoming : existing;
      const older = newer === incoming ? existing : incoming;
      const merged = {
        ...older,
        ...newer,
        baselineStats: existing.baselineStats || incoming.baselineStats || null,
        closedStats: existing.closedStats || incoming.closedStats || null,
        closedAt: existing.closedAt || incoming.closedAt || null,
        firstSeenAt: existing.firstSeenAt && incoming.firstSeenAt
          ? Math.min(existing.firstSeenAt, incoming.firstSeenAt)
          : (existing.firstSeenAt || incoming.firstSeenAt || null),
      };
      Object.assign(existing, merged);
    }
    targetWorks.sort((a, b) => (b.publishTime || 0) - (a.publishTime || 0));
    writeJsonAtomic(path.join(toDir, "works.json"), { ...(toWorksRaw || {}), works: targetWorks });
  }

  const fromDaily = readJsonSafe(path.join(fromDir, "daily.json"), null);
  const toDaily = readJsonSafe(path.join(toDir, "daily.json"), {});
  if (fromDaily && typeof fromDaily === "object" && !Array.isArray(fromDaily)) {
    const mergedDaily = { ...(toDaily && typeof toDaily === "object" ? toDaily : {}) };
    for (const [dateKey, daySnap] of Object.entries(fromDaily)) {
      if (!daySnap || typeof daySnap !== "object") continue;
      mergedDaily[dateKey] = { ...daySnap, ...(mergedDaily[dateKey] || {}) };
    }
    writeJsonAtomic(path.join(toDir, "daily.json"), mergedDaily);
  }

  const fromMeta = readJsonSafe(path.join(fromDir, "meta.json"), null);
  const toMeta = readJsonSafe(path.join(toDir, "meta.json"), null);
  if (fromMeta && typeof fromMeta === "object") {
    const mergedWorksCount = readJsonSafe(path.join(toDir, "works.json"), { works: [] }).works.length;
    const fromOk = fromMeta && !fromMeta.lastError && Number.isFinite(Number(fromMeta.lastCollectAt))
      ? Number(fromMeta.lastCollectAt) : 0;
    const toOk = toMeta && !toMeta.lastError && Number.isFinite(Number(toMeta.lastCollectAt))
      ? Number(toMeta.lastCollectAt) : 0;
    const baseMeta = !toMeta ? fromMeta : (fromOk > toOk ? { ...toMeta, ...fromMeta } : { ...fromMeta, ...toMeta });
    writeJsonAtomic(path.join(toDir, "meta.json"), {
      ...baseMeta,
      workCount: Math.max(mergedWorksCount, Number(baseMeta.workCount) || 0),
    });
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const backupTarget = path.join(backupDir, `${path.basename(path.dirname(fromDir))}__${path.basename(fromDir)}_${Date.now()}`);
  fs.renameSync(fromDir, backupTarget);
}

/**
 * 数据统计目录按分组名归并（历史目录键是 phone 全值）。
 * 目标目录或平台子目录已存在时合并作品/日快照/元数据并保留源备份。
 */
function migrateStatsGroupDirs() {
  try {
    if (!app || typeof app.getPath !== "function") return 0;
    const baseDir = path.join(app.getPath("userData"), "data-stats");
    if (!fs.existsSync(baseDir)) return 0;
    const backupDir = path.join(baseDir, ".migrated-backup");
    let renamed = 0;
    for (const name of fs.readdirSync(baseDir)) {
      if (name.startsWith(".") || !name.includes("-")) continue;
      const prefix = safeSeg(name.split("-")[0]);
      if (!prefix || prefix === name) continue;
      const from = path.join(baseDir, name);
      const to = path.join(baseDir, prefix);
      if (!fs.statSync(from).isDirectory()) continue;
      if (!fs.existsSync(to)) {
        fs.renameSync(from, to);
        renamed += 1;
        continue;
      }
      if (fs.statSync(to).isDirectory()) {
        let movedChild = false;
        for (const sub of fs.readdirSync(from)) {
          const subFrom = path.join(from, sub);
          const subTo = path.join(to, sub);
          if (!fs.existsSync(subTo)) {
            fs.renameSync(subFrom, subTo);
            movedChild = true;
          } else if (fs.statSync(subFrom).isDirectory() && fs.statSync(subTo).isDirectory()) {
            mergeStatsPlatformDir(subFrom, subTo, backupDir);
            movedChild = true;
          }
        }
        if (fs.readdirSync(from).length === 0) fs.rmdirSync(from);
        if (movedChild) renamed += 1;
      }
    }
    if (renamed > 0) {
      console.log(`[account-migration] 数据统计目录已按分组名归并 ${renamed} 个`);
    }
    return renamed;
  } catch (e) {
    console.warn("[account-migration] 数据统计目录归并失败（不影响使用）:", e && e.message);
    return 0;
  }
}

/**
 * @returns {{ changed: number, skipped: boolean }}
 */
export function ensureAccountRecordsMigrated() {
  if (migrated) return { changed: 0, skipped: true };
  migrated = true;
  migrateStatsGroupDirs();
  let changed = 0;
  try {
    const result = changeData({
      fileName: "account",
      type: "get",
      item: { page: 1, pageSize: 9999 },
    });
    const data = (result && result.data) || {};
    for (const dateKey of Object.keys(data)) {
      const rows = data[dateKey] || [];
      for (const row of rows) {
        if (!normalizeAccountRecordFields(row)) continue;
        const res = changeData({
          fileName: "account",
          type: "update",
          item: {
            id: row.id,
            date: row.date || dateKey,
            group: row.group,
            accountName: row.accountName,
            accountKey: row.accountKey,
          },
        });
        if (res && res.success !== false) changed += 1;
      }
    }
    if (changed > 0) {
      console.log(`[account-migration] 已为 ${changed} 条账号记录补齐分组新字段`);
    }
  } catch (e) {
    // 迁移失败不阻断启动：所有读取路径对缺新字段的记录都有 phone 前缀回退
    console.warn(
      "[account-migration] 账号记录迁移失败（按历史规则回退运行）:",
      e && e.message
    );
  }
  return { changed, skipped: false };
}
