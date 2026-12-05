import path from "path";
import fs from "fs";
import { normalizeCoverForUpload } from "../coverCompat.js";
import maybeClosePublishWindow from "./closeWindow.js";
import { matchesHead, replaceAllText } from "./textReadback.js";
import { resolveVideoLinkOption } from "../../../shared/videoLink.js";
import {
  isCreativeStatementNone,
  resolveSphCreativeStatementLabel,
} from "../../../shared/creativeStatement.js";
import { attachSphVideoLink } from "./sphLink.js";
import { setSphCover, setSphScheduledText } from "./sphForm.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  pollPageUntil,
} from "./uploadTimeouts.js";
import { buildPlatformVideoText } from "../../../shared/videoMetadata.js";
import {
  readPageUrl,
  readPageText,
  replyPublishFailure,
  replyPublishOutcome,
} from "./publishOutcome.js";

/**
 * 在 wujie 影子树里实时查询并点击。
 *
 * 不要对 wujie 内元素用 waitForSelector + ElementHandle.click()：
 * 视频处理完成等时机平台会整段重渲染影子树，句柄随即指向已分离节点，
 * CDP 取不到布局盒子，报「Node is either not clickable or not an HTMLElement」
 * （e2e 实测存草稿按钮点击因此炸掉整个流程）。这里改为点击瞬间重新查询节点
 * 并走 DOM click（与库内其余 sph evaluate 点击同一模式），带重试容忍短暂消失。
 *
 * @param {import("puppeteer-core").Page} page
 * @param {string} selector 影子树内的选择器（不含 wujie-app 前缀与 >>>）
 * @param {object} [options]
 * @param {number} [options.timeout] 轮询窗口总时长，默认 10s
 * @param {number} [options.interval] 轮询间隔，默认 400ms
 * @param {string} [options.label] 抛错时的业务名（如「视频号保存草稿按钮」）
 * @param {boolean} [options.focus] 点击后聚焦该元素（输入框用）
 * @returns {Promise<boolean>} 是否成功点击到节点
 */
async function clickSphShadow(
  page,
  selector,
  { timeout = 10000, interval = 400, label = "", focus = false } = {}
) {
  const deadline = Date.now() + Math.max(timeout, 0);
  do {
    let clicked = false;
    try {
      clicked = await page.evaluate(
        ({ sel, needFocus }) => {
          const app = document.querySelector("wujie-app.wujie_iframe");
          if (!app || !app.shadowRoot) return false;
          const el = app.shadowRoot.querySelector(sel);
          if (!el) return false;
          // 按钮 disabled（视频处理/封面裁剪未完成）或不可见时不硬点，等下一轮
          if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
          if (
            typeof el.checkVisibility === "function" &&
            !el.checkVisibility()
          ) {
            return false;
          }
          el.scrollIntoView({ block: "center", inline: "center" });
          el.click();
          if (needFocus && typeof el.focus === "function") el.focus();
          return true;
        },
        { sel: selector, needFocus: focus }
      );
    } catch (_) {
      // 页面跳转/执行上下文销毁时按未命中处理，下一轮再试
      clicked = false;
    }
    if (clicked) return true;
    if (Date.now() < deadline) {
      await page.waitForTimeout(interval).catch(() => {});
    }
  } while (Date.now() < deadline);
  if (label) throw new Error(`未找到${label}：${selector}`);
  return false;
}

/**
 * 声明原创：部分账号/版本无入口或已默认处理，失败不影响后续发布。
 */
async function tryDeclareOriginal(page) {
  let clicked = false;
  try {
    clicked = await clickSphShadow(page, ".declare-original-checkbox .ant-checkbox-wrapper", {
      timeout: 3000,
    });
  } catch (_) {
    clicked = false;
  }
  if (!clicked) {
    console.log("声明原创：未找到勾选入口，跳过");
    return;
  }

  try {
    await clickSphShadow(
      page,
      ".weui-desktop-dialog__bd .protocol-text",
      { timeout: 2500 }
    );
    await page.waitForTimeout(300);
    const confirmed = await page.evaluate(() => {
      const app = document.querySelector("wujie-app.wujie_iframe");
      if (!app || !app.shadowRoot) return false;
      const bodies = app.shadowRoot.querySelectorAll(
        ".weui-desktop-dialog__bd"
      );
      for (const body of bodies) {
        const dlg = body.closest(".weui-desktop-dialog") || body.parentElement;
        const btns = (dlg || body).querySelectorAll(
          "button.weui-desktop-btn_primary"
        );
        for (const btn of btns) {
          if (
            String(btn.textContent || "")
              .trim()
              .includes("声明原创")
          ) {
            btn.click();
            return true;
          }
        }
      }
      return false;
    });
    if (confirmed) await page.waitForTimeout(800);
  } catch (_) {
    /* 非首次账号或协议弹窗未出现 */
  }

  try {
    const checked = await clickSphShadow(
      page,
      ".declare-original-dialog .weui-desktop-dialog label.ant-checkbox-wrapper",
      { timeout: 3000 }
    );
    if (!checked) throw new Error("未出现");
    const ok = await clickSphShadow(
      page,
      ".declare-original-dialog .weui-desktop-dialog button.weui-desktop-btn_primary",
      { timeout: 3000 }
    );
    if (!ok) throw new Error("未出现");
  } catch (_) {
    console.log("声明原创：未出现后续确认框或已完成，跳过");
  }
}

async function uploadSphCustomCover(page, coverPath, horizontal = false) {
  if (!fs.existsSync(coverPath)) {
    throw new Error(`封面文件不存在: ${coverPath}`);
  }
  if (!horizontal) coverPath = await normalizeCoverForUpload(coverPath);
  const applied = await setSphCover(page, path.resolve(coverPath), horizontal);
  if (applied !== false) {
    console.log(`[sph] ${horizontal ? "4:3分享" : "3:4主页"}封面设置完成`);
  }
}
}

/**
 * 选择视频号「视频标注」（.post-with-mark-tag）。
 * 自行拍摄时间/地点、转载来源为平台选填，本轮只点主选项。
 */
async function applySphCreativeStatement(page, value, required = false) {
  if (isCreativeStatementNone(value)) return;
  const label = resolveSphCreativeStatementLabel(value);
  if (!label || label === "无标注" || label === "无需标注") return;

  const opened = await page.evaluate(() => {
    const app = document.querySelector("wujie-app.wujie_iframe");
    const root = app && app.shadowRoot;
    if (!root) return false;
    const trigger = root.querySelector(".post-with-mark-tag .select-display");
    if (!trigger) return false;
    trigger.click();
    return true;
  });
  if (!opened) {
    if (required) throw new Error("未找到视频号自主声明入口");
    console.log("视频标注：未找到入口，跳过");
    return;
  }

  await page.waitForTimeout(300);
  const clicked = await page.evaluate((expected) => {
    const app = document.querySelector("wujie-app.wujie_iframe");
    const root = app && app.shadowRoot;
    if (!root) return false;
    const options = Array.from(root.querySelectorAll(".mark-tag-option"));
    const target = options.find((item) => {
      const main = item.querySelector(".option-main");
      return String((main && main.textContent) || "").trim() === expected;
    });
    if (!target) return false;
    target.click();
    return true;
  }, label);
  if (!clicked) {
    if (required) throw new Error(`未找到视频号自主声明「${label}」`);
    console.warn(`视频标注：未找到选项「${label}」，跳过`);
    return;
  }
  await page.waitForTimeout(400);
  if (required && !await page.evaluate((expected) => {
    const root = document.querySelector("wujie-app.wujie_iframe")?.shadowRoot;
    const selected = root?.querySelector(".post-with-mark-tag .select-display")?.textContent || "";
    return selected.replace(/\s+/g, "").includes(expected.replace(/\s+/g, ""));
  }, label)) throw new Error(`视频号自主声明「${label}」回读不一致`);
  console.log(`[sph][mark-tag] 已选择：${label}`);
}

async function clickSphDraftButton(page) {
  // 用实时查询点击：此前的 ElementHandle.click 在影子树重渲染瞬间会拿到
  // 已分离节点，报 not clickable 直接中断发布（e2e 实测）
  await clickSphShadow(page, ".form-btns>div:first-child button", {
    timeout: WAIT_SELECTOR_APPEAR_MS,
    label: "视频号保存草稿按钮",
  });
  await page.waitForTimeout(1000);
}

/**
 * 读取发表页当前「可见」弹窗/toast 的文本。
 * 视频号保存成功的 toast 文案是「已保存」（绿色对勾，存活约 2-3 秒）；
 * 页面里还常驻着 display 之外的隐藏模板（如「将此次编辑保留？」确认框），
 * 只看 computed display/visibility 会把模板当真——必须用 checkVisibility。
 * @returns {Promise<string[]>} 当前可见的弹窗/toast 文本列表（可能多个并存）
 */
async function readVisibleSphDialogTexts(page) {
  try {
    return await page.evaluate(() => {
      const app = document.querySelector("wujie-app.wujie_iframe");
      const root = app && app.shadowRoot;
      if (!root) return [];
      const nodes = root.querySelectorAll(
        '[class*="toast"], [class*="Toast"], [class*="dialog"], [class*="Dialog"], [class*="tips"]'
      );
      const out = [];
      for (const d of nodes) {
        let visible = false;
        try {
          visible =
            typeof d.checkVisibility === "function"
              ? d.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
              : d.getClientRects().length > 0;
        } catch (_) {
          visible = false;
        }
        if (!visible) continue;
        // 模板节点可能通过 checkVisibility（如常驻包装层）但实际不占渲染面积：
        // 再要求有真实尺寸且落在视口内，排除离屏/零尺寸的隐藏模板
        const rect = d.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) continue;
        if (
          rect.right <= 0 ||
          rect.bottom <= 0 ||
          rect.left >= window.innerWidth ||
          rect.top >= window.innerHeight
        ) {
          continue;
        }
        const t = String(d.textContent || "").replace(/\s+/g, " ").trim();
        if (t) out.push(t.slice(0, 120));
        if (out.length >= 5) break;
      }
      return out;
    });
  } catch (_) {
    return [];
  }
}

async function clickSphPublishButton(page) {
  await clickSphShadow(page, ".form-btns>div:last-child button", {
    timeout: WAIT_SELECTOR_APPEAR_MS,
    label: "视频号发布按钮",
  });
  await page.waitForTimeout(1000);
}

async function waitSphUploadProcessing(page) {
  await pollPageUntil(
    page,
    () => {
      const app = document.querySelector("wujie-app.wujie_iframe");
      if (!app || !app.shadowRoot) return false;
      const tag = app.shadowRoot.querySelector(".tag-inner");
      return !!(tag && tag.textContent.trim() === "删除");
    },
    WAIT_UPLOAD_PROCESSING_MS,
    2000,
    "等待视频处理超时（未出现「删除」标签）"
  );
  await page.waitForTimeout(2000);
}

async function fallbackLinkFailureToDraft(page, data, window, event, error) {
  const detail =
    (error && error.message) ||
    (typeof error === "string" ? error : String(error));
  try {
    // 链接在表单前半段填写；失败时仍需等待视频处理完成后才能可靠保存草稿。
    await waitSphUploadProcessing(page);
    await clickSphDraftButton(page);
    event.reply("puppeteerFile-done", {
      ...data,
      status: true,
      outcome: "draft_saved",
      publishMode: "draft",
      publishToDraft: true,
      needsAttention: true,
      failureStage: "video_link",
      message: `视频号链接添加失败，视频已保存为草稿：${detail}`,
    });
    maybeClosePublishWindow({ ...data, closeWindowAfterPublish: true }, window);
    return true;
  } catch (draftError) {
    const draftDetail =
      (draftError && draftError.message) || String(draftError || "未知错误");
    throw new Error(
      `视频号链接添加失败：${detail}；保存草稿也失败：${draftDetail}`
    );
  }
}

async function setSphSchedule(page, schedule) {
  const run = async (action) => {
    const result = await page.evaluate(({ action, target }) => {
      const root = document.querySelector("wujie-app.wujie_iframe")?.shadowRoot;
      if (!root) return false;
      const visible = (node) => node?.getClientRects().length && getComputedStyle(node).visibility !== "hidden";
      const usable = (node) => visible(node) && !node.closest('[disabled],[aria-disabled="true"],.weui-desktop-picker__disabled');
      const click = (node) => {
        if (!usable(node)) return false;
        node.click();
        return true;
      };
      const point = (node) => {
        if (!usable(node)) return false;
        node.scrollIntoView({ block: "center" });
        const rect = node.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      };
      const text = (node) => (node.innerText || node.textContent || "").trim();
      const options = [...root.querySelectorAll('label,[role="radio"]')].filter(visible);
      const scheduled = options.filter((node) => text(node) === "定时");
      const immediate = options.find((node) => text(node) === "不定时");
      const checked = (node) => node?.querySelector('input[type="radio"]')?.checked || node?.getAttribute("aria-checked") === "true";
      const input = root.querySelector('input[placeholder*="发表时间"]');
      const picker = input?.closest("dl.weui-desktop-picker__date");
      const calendar = picker?.querySelector(".weui-desktop-picker__panel_day");
      const time = picker?.querySelector(".weui-desktop-picker__dd__time");
      if (action === "select") return scheduled.length === 1 && (checked(scheduled[0]) || click(scheduled[0]));
      if (action === "openDate") return checked(scheduled[0]) && !checked(immediate) && (visible(calendar) ? "open" : point(input));
      if (action === "month") {
        if (!visible(calendar)) return false;
        const labels = [...calendar.querySelectorAll(".weui-desktop-picker__panel__label")].map(text).join(" ");
        const year = Number(labels.match(/(\d{4})\s*年/)?.[1]);
        const month = Number(labels.match(/(\d{1,2})\s*月/)?.[1]);
        if (!year || !month) return false;
        const step = (target.year - year) * 12 + target.month - month;
        if (!step) return "reached";
        return click(calendar.querySelector(step > 0 ? ".weui-desktop-btn__icon__right" : ".weui-desktop-btn__icon__left"));
      }
      if (action === "day") {
        const day = [...(calendar?.querySelectorAll("table a") || [])].find((node) =>
          usable(node) && !node.classList.contains("weui-desktop-picker__faded") && text(node) === String(target.day));
        return click(day);
      }
      if (action === "openTime") return visible(time) ? "open" : point(picker?.querySelector('input[placeholder="请选择时间"]'));
      if (action === "hour" || action === "minute") {
        const item = [...(time?.querySelectorAll(`ol.weui-desktop-picker__time__${action} li`) || [])]
          .find((node) => usable(node) && Number(text(node)) === target[action]);
        return click(item);
      }
      if (action === "confirm") {
        if (!visible(calendar) && !visible(time)) return "open";
        const button = [...(picker?.querySelectorAll("button,a,span") || [])]
          .find((node) => usable(node) && /^(确定|确认)$/.test(text(node)));
        const label = [...root.querySelectorAll("label,div,span")]
          .find((node) => usable(node) && text(node) === "发表时间" && !node.closest("dl"));
        return point(button || label);
      }
      return checked(scheduled[0]) && !checked(immediate) && !visible(calendar) && !visible(time)
        && input?.value.trim() === target.formatted;
    }, { action, target: schedule });
    if (!result) throw new Error(`视频号预约控件或时间回读未确认（${action}），已停止提交`);
    return result;
  };
  const press = async (action) => {
    const result = await run(action);
    if (result !== "open") await page.mouse.click(result.x, result.y);
  };
  await run("select");
  await page.waitForTimeout(800);
  await press("openDate");
  await page.waitForTimeout(800);
  let reached = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    reached = (await run("month")) === "reached";
    if (reached) break;
    await page.waitForTimeout(400);
  }
  if (!reached) throw new Error("视频号预约月份未确认，已停止提交");
  await run("day");
  await page.waitForTimeout(300);
  await press("openTime");
  await page.waitForTimeout(400);
  await run("hour");
  await run("minute");
  await press("confirm");
  await page.waitForTimeout(500);
  await run("read");
  console.log(`[sph] 已勾选定时并核验发表时间：${schedule.formatted}`);
}

async function setSphLegacyText(page, text) {
  const isMac = process.platform === "darwin";
  const readSphField = (selector, plainInput) => page.evaluate(({ selector, plainInput }) => {
    const field = document.querySelector("wujie-app.wujie_iframe")?.shadowRoot?.querySelector(selector);
    return field ? String(plainInput ? field.value : field.textContent || field.innerText || "") : "";
  }, { selector, plainInput });
  const fields = [{ selector: ".post-desc-box .input-editor", value: text.description || "", plainInput: false }];
  if (text.shortTitle) fields.push({
    selector: 'input[placeholder="填写短标题有机会获得更多流量"]',
    value: text.shortTitle.replace(/[，。、\/,;:!?'"()\[\]{}<>]/g, " "),
    plainInput: true,
  });
  for (const { selector, value, plainInput } of fields) {
    let written = false;
    for (let attempt = 0; attempt < 3 && !written; attempt += 1) {
      await clickSphShadow(page, selector, { timeout: 5000, focus: true });
      await page.keyboard.down(isMac ? "Meta" : "Control");
      await page.keyboard.press("a");
      await page.keyboard.up(isMac ? "Meta" : "Control");
      await page.keyboard.press("Backspace");
      if (value) await page.keyboard.type(value, { delay: 50 });
      await page.waitForTimeout(300);
      written = matchesHead(await readSphField(selector, plainInput), value);
    }
    if (!written) throw new Error(`视频号${plainInput ? "短标题" : "简介"}回读失败`);
  }
}

export default async function (page, data, window, event, onFinish) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;

  await page.waitForTimeout(1000 * 5);
  try {
    const sel = 'wujie-app.wujie_iframe >>> input[type="file"]';

    let uploadInput;
    for (let attempt = 0; attempt < 45; attempt += 1) {
      uploadInput = await page.$(sel);
      if (uploadInput) break;
      if (attempt < 44) await page.waitForTimeout(500);
    }
    if (!uploadInput) throw new Error("上传 input 不存在");
    await uploadInput.uploadFile(path.resolve(data.filePath));
  } catch (err) {
    console.error("❌ 文件上传失败:", err);
    // 上传失败必须阻断：文件没进上传区还继续填表点发表，会发出残缺作品（PR #52）
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: `视频号视频上传失败: ${(err && err.message) || String(err)}`,
      closeWindow: true,
    });
    return;
  }

  try {
    const text = buildPlatformVideoText("视频号", data.data);
    if (data.platformSchedule) {
      await setSphScheduledText(page, text);
      console.log("[sph] 定时发布文案回读通过");
    } else {
      await setSphLegacyText(page, text);
    }
  } catch (err) {
    console.error("❌ 输入失败:", err);
    // 输入失败必须阻断：带空描述存草稿/发布会产出残缺作品（PR #52）
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: `视频号描述/短标题填写失败: ${(err && err.message) || String(err)}`,
      closeWindow: true,
    });
    return;
  }

  try {
    const link = resolveVideoLinkOption("视频号", data.publishOptions);
    if (link && link.enabled === true) {
      try {
        const selectedLink = await attachSphVideoLink(page, link);
        console.log(
          `[sph][link] 已添加 ${selectedLink.type} ${selectedLink.value}: ${
            selectedLink.label || ""
          }`
        );
      } catch (linkError) {
        console.error("[sph][link] 添加链接失败:", linkError);
        const handled = await fallbackLinkFailureToDraft(
          page,
          data,
          window,
          event,
          linkError
        );
        if (handled) return;
      }
    }

    try {
      await applySphCreativeStatement(
        page,
        data.data && data.data.creativeStatement,
        Boolean(data.platformSchedule)
      );
    } catch (markError) {
      if (data.platformSchedule) throw markError;
      console.warn(
        "视频标注选择未完成:",
        markError && markError.message ? markError.message : markError
      );
    }

    await tryDeclareOriginal(page);
    await waitSphUploadProcessing(page);

    // 自定义封面：仅当传入 coverPath；失败抛错中止本次发布
    // （封面是缩略图点击的命脉，不允许静默跳过——与抖音流程同策略）
    const coverPath = data.data && data.data.coverPath;
    if (coverPath) {
      if (data.dualCover) {
        await uploadSphCustomCover(page, data.dualCover.verticalCover);
        await uploadSphCustomCover(page, data.dualCover.horizontalCover, true);
      } else await uploadSphCustomCover(page, coverPath);
    }

    // 所有表单项（包括商品）完成后，草稿和发布只能二选一执行。
    if (data.platformSchedule) await setSphSchedule(page, data.platformSchedule);
    const urlBefore = readPageUrl(page);
    if (isDraftMode) await clickSphDraftButton(page);
    else await clickSphPublishButton(page);
    console.log(
      isDraftMode ? "[sph] 已请求保存草稿，等待平台确认" : "[sph] 已点击发表，等待平台确认"
    );
    // 视频号存草稿不跳转，成功 toast 文案固定为「已保存」（e2e 截图实证），
    // 但渲染位置在 wujie 影子树/内部容器里且类名未知——点击后 6 秒内用
    // 全量文本轮询捕捉（模板噪音已核对不含「已保存」），同时盯可见弹窗：
    // 强拒绝（保存失败/网络异常）抛错走重试；校验提示（请先选择等）重试无用，
    // 归 needs_attention 人工处理
    const extraPayload = {};
    let draftVerdictOverride;
    if (isDraftMode) {
      let toastVerified = false;
      let rejectText = "";
      const deadline = Date.now() + 6000;
      do {
        try {
          const visible = await readVisibleSphDialogTexts(page);
          // 「将此次编辑保留?」为常驻隐藏模板（保存成功后仍会误捕），排除
          const bad = visible.find((t) => !/将此次编辑保留/.test(t));
          if (bad) {
            rejectText = bad;
            break;
          }
        } catch (_) {
          /* 页面跳转中，下一轮再试 */
        }
        try {
          const text = await readPageText(page);
          if (/已保存|保存成功|草稿已保存/.test(text)) {
            toastVerified = true;
            break;
          }
        } catch (_) {
          /* 下一轮再试 */
        }
        if (Date.now() < deadline) {
          await page.waitForTimeout(500).catch(() => {});
        }
      } while (Date.now() < deadline);
      if (rejectText) {
        if (/请(?:先)?(?:填写|输入|选择|上传|勾选|设置|完善)|不能为空|必填/.test(rejectText)) {
          draftVerdictOverride = {
            outcome: "unverified",
            evidence: `平台提示「${rejectText.slice(0, 40)}」，请检查表单后重试`,
          };
        } else {
          throw new Error(`保存草稿被平台拒绝：${rejectText}`);
        }
      } else {
        draftVerdictOverride = toastVerified
          ? { outcome: "verified", evidence: "发表页出现「已保存」提示" }
          : {
              outcome: "unverified",
              evidence: "未见保存成功提示（视频号存草稿无跳转，无法进一步核对）",
            };
      }
    }
    await replyPublishOutcome({
      page,
      data,
      window,
      event,
      urlBefore,
      isDraftMode,
      successMessage: isDraftMode ? "保存草稿成功" : "上传成功",
      extraPayload,
      draftVerdictOverride,
    });
  } catch (err) {
    const detail =
      (err && err.message) || (typeof err === "string" ? err : String(err));
    console.error("❌ 视频号发布失败:", err);
    // 失败瞬间截图留证（登录过期 / 风控弹窗 / 元素改版都能一眼看出）
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message:
        detail && detail.length > 400
          ? `${detail.slice(0, 400)}…`
          : detail || "上传失败",
      closeWindow: true,
    });
  }
}
