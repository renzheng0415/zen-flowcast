import path from "path";
import fs from "fs";
import { normalizeCoverForUpload } from "../coverCompat.js";
import { resolveVideoLinkOption } from "../../../shared/videoLink.js";
import { attachDyProductLink } from "./dyProductLink.js";
import { resolveDyCreativeStatementLabel } from "../../../shared/creativeStatement.js";
import {
  readPageUrl,
  replyPublishFailure,
  replyPublishOutcome,
} from "./publishOutcome.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  pollPageUntil,
} from "./uploadTimeouts.js";
import {
  buildPlatformVideoText,
  normalizeVideoTags,
} from "../../../shared/videoMetadata.js";
import {
  head,
  matchesHead,
  normalizeForCompare,
  replaceAllText,
} from "./textReadback.js";

async function dismissDyGuideModals(page) {
  const closed = await page.evaluate(() => {
    const norm = (t) => String(t).replace(/\s+/g, "").trim();
    let n = 0;
    for (const b of document.querySelectorAll("button, [role='button']")) {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || b.disabled) continue;
      const t = norm(b.textContent);
      if (t === "我知道了" || t === "知道了") {
        b.click();
        n++;
      }
    }
    return n;
  });
  if (closed > 0) {
    console.log(`[dy] 已关闭 ${closed} 个引导弹窗`);
    await page.waitForTimeout(600);
  }
  return closed;
}

/**
 * 上传自定义竖封面（3:4）。流程经 DOM 探针实证（2026-10）：
 * 点「选择封面」槽位 → 封面弹窗(.dy-creator-content-modal-wrap) → 点「上传封面」→
 * 文件注入「点击上传文件或拖拽文件到这里」拖拽区的 input（页面同时存在多个 image
 * input：商品封面/AI参考图等，必须按容器文案定位，选错会把图喂给 AI 参考图功能）→
 * 「完成」→ 可能弹「设置横封面获更多流量」引导，点「暂不设置」（横封面会基于竖封面
 * 自动生成）→ 校验槽位文案变为「编辑封面」。
 */
async function uploadDyCustomCover(page, coverPath, slotLabel = "") {
  if (!fs.existsSync(coverPath)) {
    throw new Error(`封面文件不存在: ${coverPath}`);
  }
  // 封面归一：非 3:4 源图居中裁切成 1080×1440 jpg（失败回退原图，不阻断发布）
  if (slotLabel !== "横封面4:3") coverPath = await normalizeCoverForUpload(coverPath);

  // 记录设置前封面槽位的 img src：平台自动截帧的默认封面本来就在抖音 CDN 域名下，
  // 只判「槽位出现 douyin 图」会让上传失败也通过校验；必须对比前后 src 变化（同 ks/sph）
  const slotSrcsBefore = await page.evaluate(() => {
    const srcs = [];
    for (const e of document.querySelectorAll('[class*="cover"],[class*="Cover"]')) {
      const r = e.getBoundingClientRect();
      if (r.width < 50 || r.height < 50 || r.width > 400) continue;
      const img = e.querySelector("img");
      if (img && img.src) srcs.push(img.src);
    }
    return srcs;
  });

  const opened = await page.evaluate((label) => {
    const norm = (t) => String(t).replace(/\s+/g, "").trim();
    const slots = [...document.querySelectorAll("div,span")].filter((e) => {
      const r = e.getBoundingClientRect();
      return (
        r.width > 30 &&
        r.height > 30 &&
        (norm(e.textContent) === "选择封面" || norm(e.textContent) === "编辑封面")
      );
    });
    const labeled = label ? slots.filter((slot) => {
      let group = slot.parentElement;
      for (let level = 0; group && level < 5; level += 1, group = group.parentElement) {
        const text = norm(group.textContent);
        if (text.length > 55) break;
        if (text.includes(label) && !(text.includes("横封面") && text.includes("竖封面"))) return true;
      }
      return false;
    }) : slots;
    if (!labeled.length) return false;
    labeled[0].click();
    return true;
  }, slotLabel);
  if (!opened) throw new Error("未找到「选择封面」入口（视频可能未就绪）");
  await page.waitForSelector(".dy-creator-content-modal-wrap", {
    visible: true,
    timeout: 15000,
  });
  await page.waitForTimeout(1500);

  const panelClicked = await page.evaluate(() => {
    const norm = (t) => String(t).replace(/\s+/g, "").trim();
    const cands = [...document.querySelectorAll("button,[role='button'],div,span,[class*='tab'],[class*='upload']")].filter((e) => {
      const r = e.getBoundingClientRect();
      const t = norm(e.textContent);
      return r.width > 0 && (t === "上传封面" || t === "+上传封面");
    });
    const exact = cands.find((e) => norm(e.textContent) === "上传封面") || cands[0];
    if (!exact) return false;
    exact.click();
    return true;
  });
  if (!panelClicked) throw new Error("封面弹窗内未找到「上传封面」入口");
  await page.waitForTimeout(1500);

  const inputHandle = await page.evaluateHandle(() => {
    const inputs = [...document.querySelectorAll("input[type=file]")].filter((i) =>
      /image/.test(i.accept || "")
    );
    for (const inp of inputs) {
      let a = inp;
      let text = "";
      for (let k = 0; k < 6 && a; k++) {
        a = a.parentElement;
        if (a) text = (a.textContent || "").replace(/\s+/g, " ");
        if (text.includes("拖拽文件到这里")) return inp;
      }
    }
    return null;
  });
  const inputEl = inputHandle.asElement();
  if (!inputEl) throw new Error("未找到封面上传拖拽区的 file input");
  await inputEl.uploadFile(path.resolve(coverPath));
  console.log("[dy] 封面文件已注入上传区:", coverPath);

  await page.waitForTimeout(4000);
  const done = await page.evaluate(() => {
    const norm = (t) => String(t).replace(/\s+/g, "").trim();
    const modal = document.querySelector(".dy-creator-content-modal-wrap");
    if (!modal) return false;
    const b = [...modal.querySelectorAll("button,[role='button']")].find(
      (x) => x.getBoundingClientRect().width > 0 && !x.disabled && norm(x.textContent) === "完成"
    );
    if (!b) return false;
    b.click();
    return true;
  });
  if (!done) throw new Error("封面弹窗内未找到「完成」按钮");
  await page.waitForTimeout(2500);

  // 「设置横封面获更多流量」引导弹窗 →「暂不设置」；横封面会基于竖封面自动生成
  await page.evaluate(() => {
    const norm = (t) => String(t).replace(/\s+/g, "").trim();
    const b = [...document.querySelectorAll("button,[role='button']")].find(
      (x) => x.getBoundingClientRect().width > 0 && norm(x.textContent) === "暂不设置"
    );
    if (b) b.click();
  });
  await page.waitForTimeout(1500);

  // 校验封面已设置：槽位 img src 相对设置前变化，且新 src 在抖音 CDN 域名下
  //（「编辑封面」是 hover 蒙层文案，innerText 不可见，不能作为校验信号；
  // 探针 v3 实证上传落定后槽位 img src 来自 *-creator-media-private.douyin.com）
  await page.waitForFunction(
    (prevSrcs) => {
      for (const e of document.querySelectorAll('[class*="cover"],[class*="Cover"]')) {
        const r = e.getBoundingClientRect();
        if (r.width < 50 || r.height < 50 || r.width > 400) continue;
        const img = e.querySelector("img");
        if (!img || !img.src) continue;
        if (/douyin/.test(img.src) && !prevSrcs.includes(img.src)) return true;
      }
      return false;
    },
    { timeout: 20000 },
    slotSrcsBefore
  ).catch(() => {
    throw new Error(
      `抖音封面设置后槽位图片未变化（设置前 src: ${JSON.stringify(
        slotSrcsBefore.map((s) => s.slice(0, 80))
      )}）`
    );
  });
  console.log("[dy] 自定义封面已设置并校验通过（槽位 src 变化且为抖音 CDN 图）");

  // 抖音把封面写入编辑态（暂存/恢复用）是异步落定的，无可观测信号：
  // 实证 校验通过后 2s 内「暂存离开」→ 恢复后封面丢失；35s 后暂存 → 封面完好。
  // 固定等待落定，宁可慢不可丢（封面是缩略图点击的命脉）。
  await page.waitForTimeout(25000);
  console.log("[dy] 封面落定等待完成（25s）");
}

async function selectDyCreativeStatement(page, data) {
  const value = data.data && data.data.creativeStatement;
  console.log("[dy] creativeStatement 值 =", value);
  // 注意：「无标注」对应抖音「无需添加自主声明」，也必须主动点选，不能跳过
  const label = resolveDyCreativeStatementLabel(value);
  console.log("[dy] 准备选择自主声明:", label);

  const opened = await page.evaluate(() => {
    const norm = (t) => String(t).replace(/\s+/g, "").trim();
    const keywords = ["请选择自主声明", "添加自主声明", "自主声明"];
    const isSelectText = (el) => {
      const cls = el.className;
      if (typeof cls !== "string") return false;
      return cls.split(/\s+/).some((c) => c.startsWith("selectText-"));
    };
    for (const el of document.querySelectorAll("[class]")) {
      if (!isSelectText(el)) continue;
      const text = norm(el.textContent);
      if (!keywords.some((k) => text.includes(norm(k)))) continue;
      el.click();
      return true;
    }
    for (const el of document.querySelectorAll(
      "span, div, label, [role='button'], .semi-select"
    )) {
      const text = norm(el.textContent);
      if (!keywords.some((k) => text.includes(norm(k)))) continue;
      if (text.length > 24) continue;
      el.click();
      return true;
    }
    return false;
  });
  if (!opened) {
    const e = new Error(
      "未找到抖音「请选择自主声明」入口（确定性失败：页面上无此入口元素，无需重试）"
    );
    e.dyDeterministic = true;
    throw e;
  }

  // 等待弹窗及选项出现；超时 = 下拉未真正打开，属确定性失败
  try {
    await page.waitForSelector(".semi-modal-body .semi-radio-addon", {
      visible: true,
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
  } catch (_waitErr) {
    const modalOpen = await page
      .evaluate(() => Boolean(document.querySelector(".semi-modal-body")))
      .catch(() => false);
    const e = new Error(
      modalOpen
        ? `抖音自主声明弹窗已出现但选项未加载（期望选项：${label}，确定性失败，不重试）`
        : `抖音自主声明下拉/弹窗未打开（期望选项：${label}，确定性失败，不重试）`
    );
    e.dyDeterministic = true;
    throw e;
  }

  const picked = await page.evaluate((text) => {
    const modal = document.querySelector(".semi-modal-body");
    if (!modal) return false;
    for (const addon of modal.querySelectorAll(".semi-radio-addon")) {
      if (addon.textContent.trim() !== text) continue;
      const labelEl = addon.closest("label.semi-radio");
      if (labelEl) {
        labelEl.click();
        return true;
      }
    }
    return false;
  }, label);

  if (!picked) {
    const e = new Error(
      `抖音自主声明弹窗中无目标选项「${label}」（确定性失败：弹窗里没有此选项文案，无需重试）`
    );
    e.dyDeterministic = true;
    throw e;
  }
  await page.waitForTimeout(400);

  // 点击弹窗里的「确认」按钮提交声明
  const confirmed = await page.evaluate(() => {
    const modal = document.querySelector(".semi-modal-body");
    const root = modal ? modal.closest(".semi-modal") || modal : document;
    const btn = root.querySelector(".semi-button.semi-button-primary");
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  });
  if (!confirmed) {
    throw new Error("未找到抖音自主声明确认按钮");
  }
  console.log("[dy] 已点击声明确认按钮");
  await page.waitForTimeout(400);
}

async function selectDyCreativeStatementWithRetry(page, data, maxMs = 60000) {
  // 确定性失败（入口不存在、弹窗未打开、选项不在弹窗里）不重试，直接抛出。
  // 只有瞬时失败（页面仍在加载导致弹窗短暂不可得）才有限重试，最多 3 次。
  const MAX_TRANSIENT_RETRIES = 3;
  const RETRY_INTERVAL_MS = 2000;
  let attempt = 0;
  let lastErr = null;
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      await selectDyCreativeStatement(page, data);
      return;
    } catch (e) {
      if (e.dyDeterministic) {
        // 确定性失败：立即上抛，不再重试
        throw e;
      }
      lastErr = e;
      attempt += 1;
      if (attempt >= MAX_TRANSIENT_RETRIES) {
        throw lastErr;
      }
      await page.waitForTimeout(RETRY_INTERVAL_MS);
    }
  }
  throw lastErr || new Error("抖音自主声明选择失败");
}

async function clickDyPublish(page, isDraftMode, platformSchedule) {
  if (platformSchedule) {
    const submitSelector = "#popover-tip-container button";
    const panel = '[class$="-datepicker-month-grid"][x-type="dateTime"]';
    const verify = (scroll) => page.evaluate(({ submitSelector, panel, scroll }) => {
      const describe = (node) => {
        if (!node) return null;
        const { x, y, width, height } = node.getBoundingClientRect();
        const { display, visibility, zIndex, position, pointerEvents } = getComputedStyle(node);
        return { tag: node.tagName, class: node.getAttribute("class"), rect: { x, y, width, height }, display, visibility, zIndex, position, pointerEvents };
      };
      const button = document.querySelector(submitSelector);
      if (scroll) button?.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const bounds = button?.getBoundingClientRect();
      const point = bounds ? { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 } : null;
      const hit = point && document.elementFromPoint(point.x, point.y);
      const sidebar = hit?.closest(".douyin-creator-master-layout-sider");
      const trigger = button?.closest("#popover-tip-container");
      const tips = [...document.querySelectorAll('body [role="tooltip"],body [class*="tooltip"],body [class*="Tooltip"],body [class*="popover"],body [class*="Popover"]')]
        .filter((node) => node !== trigger && node.getClientRects().length
          && node.textContent.trim().startsWith("点击发布后，如作品还在上传中"));
      const radios = [...document.querySelectorAll('label,[role="radio"]')].filter((node) =>
        node.getClientRects().length && /^(定时发布|立即发布)$/.test(node.textContent.trim()));
      const checked = (node) => {
        const value = node.getAttribute("data-checked") ?? node.getAttribute("aria-checked");
        return value == null ? Boolean(node.querySelector('input[type="radio"]')?.checked) : value === "true";
      };
      const selected = radios.filter(checked);
      return {
        viewport: { width: innerWidth, height: innerHeight },
        scheduled: selected.length === 1 && selected[0].textContent.trim() === "定时发布",
        point, hit: describe(hit), sidebar: describe(sidebar), button: describe(button),
        hitButton: Boolean(hit && button?.contains(hit)),
        blocked: !button || button.disabled || button.textContent.trim() !== "发布"
          || Boolean(trigger?.closest('[aria-disabled="true"], [inert]')),
        panels: [...document.querySelectorAll(panel)].map(describe),
        uploadTips: tips.map(describe),
        time: document.querySelector('input[placeholder="日期和时间"]')?.value.trim(),
      };
    }, { submitSelector, panel, scroll });
    const ensureReady = (state) => {
      if (!state.scheduled || (state.time !== platformSchedule.formatted && state.time !== `${platformSchedule.formatted}:00`)) {
        throw new Error("抖音预约发布时间在点击前发生变化，已停止提交");
      }
      if (state.panels.some((item) => item.display !== "none" && item.visibility === "visible"
        && item.rect.width && item.rect.height)) throw new Error("抖音选择时间弹层仍打开，已停止提交");
      if (state.blocked || !state.button?.rect.width || !state.button.rect.height) {
        throw new Error("抖音预约发布按钮不可用，已停止提交");
      }
    };
    const availability = await page.waitForSelector(submitSelector, { timeout: WAIT_SELECTOR_APPEAR_MS });
    await availability.dispose();
    let state = await verify(true);
    console.log(`[dy] 预约发布按钮命中检查 ${JSON.stringify(state)}`);
    ensureReady(state);
    if (!state.hitButton && state.viewport.width < 1360) {
      // 抖音窄窗口会裁切居中的表单，按实际命中结果扩大视口再用原生鼠标点击。
      await page.setViewport({ width: 1360, height: Math.max(state.viewport.height, 950) });
      await page.waitForTimeout(100);
      state = await verify(true);
      console.log(`[dy] 扩大视口后预约发布按钮命中检查 ${JSON.stringify(state)}`);
      ensureReady(state);
    }
    if (state.hitButton) {
      await page.mouse.click(state.point.x, state.point.y, { delay: 200 });
    } else if (state.sidebar) {
      // 侧栏遮挡时只能点已确认的原生按钮，避免把鼠标事件发给其他节点。
      const clicked = await page.$eval(submitSelector, (button) => {
        if (button.disabled || button.textContent.trim() !== "发布") return false;
        button.click();
        return true;
      });
      if (!clicked) throw new Error("抖音预约发布按钮不可用，已停止提交");
      const after = await verify(false).catch(() => null);
      if (after) console.log(`[dy] 原生按钮点击后中心命中 ${JSON.stringify(after.hit)}`);
    } else {
      throw new Error("抖音预约发布按钮被遮挡，已停止提交");
    }
    console.log("[dy] 已点击预约发布按钮 (#popover-tip-container button)");
    return;
  }
  const submitSelector = isDraftMode ? "#popover-tip-container+button" : "#popover-tip-container";
  const submitBtn = await page.waitForSelector(submitSelector, { timeout: WAIT_SELECTOR_APPEAR_MS });
  await submitBtn.click({ delay: 200 });
  console.log(
    isDraftMode
      ? "[dy] 已点击存草稿按钮 (#popover-tip-container+button)"
      : "[dy] 已点击发布入口 (#popover-tip-container)"
  );
}

export const DY_EDITOR_SELECTOR = ".zone-container.editor-kit-container";

/** 抖音简介编辑器文本归一：去空白/零宽字符与 #（话题转胶囊后 # 可能消失），用于回读比对 */
function normalizeDyEditorText(str) {
  return normalizeForCompare(str).replace(/#/g, "");
}

async function readDyEditorText(page) {
  return page
    .evaluate((sel) => {
      const el = document.querySelector(sel);
      return el ? String(el.textContent || "") : "";
    }, DY_EDITOR_SELECTOR)
    .catch(() => "");
}

/**
 * 简介落地判据（防重复发布的核心闸门）。旧判据（前缀 includes + 长度窗口）
 * 的两个漏网场景：
 * - 旧残留是上次草稿的另一个文案：includes 的前缀命中在中间也放行 → 发布时
 *   「残留+新文」一起出去；
 * - 残留文案较短时，叠加成双的长度仍落在以本次 expected 为基准的窗口内。
 * 新判据：
 * ① expected 为空 → landed 必须为空（防空简介发出）
 * ② landed 必须以 expected 头部（前 12 字）开头——锚定在位置 0，前面挂残留必拦
 * ③ 头部锚点不得二次出现——同文案叠加成双必拦
 * ④ 尾部锚点（后 12 字）必须出现——只写了一半必拦
 * ⑤ 长度上下限——下限容忍话题胶囊对中后段文本的改写，上限拦成双
 */
export function checkDescriptionOnce(landed, expected) {
  if (!expected) return !landed;
  if (!landed) return false;
  const prefix = expected.slice(0, 12);
  const suffix = expected.length > 12 ? expected.slice(-12) : "";
  // 话题 # 转胶囊后 # 会消失、空白被吃掉，因此锚点比对同时看「原始」和「归一后」两种视图。
  // normalizeDyEditorText 只抹掉改写差异（去 # / 去空白），不放宽内容本身。
  const normLanded = normalizeDyEditorText(landed);
  const normPrefix = normalizeDyEditorText(prefix);
  const normSuffix = normalizeDyEditorText(suffix);
  // ① 前缀锚定：锚在位置 0，原始或归一后命中其一即可（防前残留叠加）
  if (prefix && !landed.startsWith(prefix) && !(normPrefix && normLanded.startsWith(normPrefix))) {
    return false;
  }
  // ② 前缀不得二次出现：任一视图检测到二次出现即拦（防同文案叠加成双）
  if (
    prefix &&
    (landed.indexOf(prefix, 1) !== -1 ||
      (normPrefix && normLanded.indexOf(normPrefix, 1) !== -1))
  ) {
    return false;
  }
  // ③ 尾部锚点：同样在归一后文本上比对（防只写了一半）
  if (normSuffix && !normLanded.includes(normSuffix)) return false;
  // ④ 长度窗口：下限防只写一半，上限防成双
  if (landed.length < expected.length - 12) return false;
  return landed.length <= Math.ceil(expected.length * 1.3) + 8;
}

/**
 * 页面上下文内共用的 Slate fiber 探测：向上最多 60 层找带 text + onChange 的
 * memoizedProps。op="read" 读 Slate state；op="clear" 按 mode 重置 state。
 * 单独抽出来是因为 page.evaluate 的函数会被序列化、拿不到外部闭包，
 * readDySlateState 与 trySlateClear 只能共用这一份遍历逻辑。
 */
async function dySlateOp(page, { op = "read", mode } = {}) {
  return page
    .evaluate(({ sel, op, mode }) => {
      const root = document.querySelector(sel);
      if (!root) return { available: false, reason: "no-root" };
      const editable = root.matches('[contenteditable="true"]')
        ? root
        : root.querySelector('[contenteditable="true"]');
      const node = editable || root;
      const key = Object.keys(node).find(
        (k) =>
          k.startsWith("__reactFiber$") ||
          k.startsWith("__reactInternalInstance$")
      );
      if (!key) return { available: false, reason: "no-fiber" };
      let slate = null;
      for (let fiber = node[key], i = 0; fiber && i < 60; i++, fiber = fiber.return) {
        const p = fiber.memoizedProps || {};
        if (p.text !== undefined && typeof p.onChange === "function") {
          slate = p;
          break;
        }
      }
      if (!slate) return { available: false, reason: "no-editor-props" };
      const state = {
        available: true,
        text: String(slate.text ?? ""),
        textExtraLen: Array.isArray(slate.textExtra) ? slate.textExtra.length : -1,
      };
      if (op !== "clear") return state;
      const info = {
        textType: typeof slate.text,
        textPreview: String(slate.text || "").slice(0, 40),
        textExtraType: Array.isArray(slate.textExtra)
          ? `array(${slate.textExtra.length})`
          : typeof slate.textExtra,
      };
      try {
        if (mode === "empty") slate.onChange("");
        else if (mode === "emptyArray") slate.onChange("", []);
        else if (mode === "object") slate.onChange({ text: "", textExtra: [] });
        else return { available: true, ok: false, reason: "bad-mode", info };
      } catch (e) {
        return { available: true, ok: false, reason: String(e && e.message), info };
      }
      return { available: true, ok: true, info, mode };
    }, { sel: DY_EDITOR_SELECTOR, op, mode })
    .catch((e) => ({ available: false, reason: String(e && e.message) }));
}

/**
 * 判定回读是否「叠加成双」：expected 连续出现两次，或长度接近两倍。
 * 命中说明清空失效（Slate 旧 state 被重渲染），此时应重清而不是继续写。
 *
 * 注意：**不能**只看长度比例。3 字文案 + 3 字前残留也正好是 2 倍，
 * 那是「残留」不是「双份」，误判会跳过本该生效的 insertText 兜底。
 * 因此长度比例只在「文本确有重复痕迹」时才算数：要求首尾都命中 expected。
 */
export function looksLikeDoubledLanding(landed, expected) {
  const l = normalizeDyEditorText(landed || "");
  const e = normalizeDyEditorText(expected || "");
  if (!l || !e) return false;
  if (l.includes(e + e)) return true;
  // 胶囊改写可能让 e+e 对不上，但必须同时满足：以 expected 开头 且 以 expected 结尾
  // （即首尾各一份，中间被吃掉），且总长度落在两倍附近。
  const headTailDoubled =
    l.startsWith(e) &&
    l.endsWith(e) &&
    l.length >= e.length * 1.8 &&
    l.length <= e.length * 2.2;
  return headTailDoubled && l.length >= e.length * 2 - 2;
}

/**
 * 尝试用抖音简介编辑器的 Slate onChange 直接重置状态。
 * mode: object → onChange({text:"",textExtra:[]})（现网生效）；
 *       emptyArray → onChange("",[])；empty → onChange("")（兼容旧实现）。
 * 只返回“调用是否成功”，是否真正清空由 clearDyEditor 双视图回读判定。
 */
async function trySlateClear(page, mode) {
  const r = await dySlateOp(page, { op: "clear", mode });
  if (r && r.ok) return r;
  return {
    ok: false,
    reason: (r && r.reason) || "unknown",
    info: r && r.info,
  };
}

/**
 * 读取 Slate 内部 state（DOM textContent 之外的第二个视图）。
 * 拿不到 fiber 时返回 {available:false}——Windows 上常见，调用方不得据此
 * 认为“清空确定成功”。
 */
async function readDySlateState(page) {
  const r = await dySlateOp(page, { op: "read" });
  if (!r || !r.available) return { available: false };
  return {
    available: true,
    text: String(r.text ?? ""),
    textExtraLen: typeof r.textExtraLen === "number" ? r.textExtraLen : -1,
  };
}

/**
 * 双视图清空判定：DOM 回读为空 且（Slate 可得时）Slate state 也空。
 * 只看 DOM 会把「键盘全选只删 DOM、Slate state 仍保留旧值」误判为已清空，
 * 随后 type 会被 Slate 基于旧 state 重渲染成双份。
 * Slate 不可得时只能凭 DOM 判定，返回 verified=false（清空未验证）。
 */
export async function verifyDyEditorEmpty(page) {
  const domEmpty = !normalizeDyEditorText(await readDyEditorText(page));
  if (!domEmpty) return { cleared: false, verified: false };
  const slate = await readDySlateState(page);
  if (!slate.available) return { cleared: true, verified: false };
  const slateEmpty =
    !normalizeDyEditorText(slate.text) && slate.textExtraLen <= 0;
  return slateEmpty
    ? { cleared: true, verified: true }
    : { cleared: false, verified: false };
}

/**
 * 强制全选覆盖清空：execCommand selectAll + delete + insertText("") 能穿透到
 * Slate state，是键盘全选（只删 DOM 节点）失效时的兜底。
 */
async function forceOverwriteClearDyEditor(page) {
  const ran = await page
    .evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.focus();
      const editable = el.matches('[contenteditable="true"]')
        ? el
        : el.querySelector('[contenteditable="true"]') || el;
      editable.focus();
      try {
        if (!document.execCommand) return false;
        document.execCommand("selectAll");
        document.execCommand("delete");
        document.execCommand("insertText", false, "");
        return true;
      } catch (_) {
        return false;
      }
    }, DY_EDITOR_SELECTOR)
    .catch(() => false);
  if (!ran) return { cleared: false, verified: false };
  return verifyDyEditorEmpty(page);
}

/**
 * v0.13.5 时代实证有效的清空手法（抖音页面 13.5，见仓库提交 252cefb 的 dy.js）：
 * focus → selection.selectAllChildren → execCommand("delete")。
 * 部分电脑拿不到 Slate fiber props，这条是它们唯一可靠的清空路径；
 * 注意不做内层 editable 三击等会扰动光标/选区的操作。
 */
async function clearDyEditorLegacy(page) {
  await page
    .evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return;
      el.focus();
      const s = window.getSelection && window.getSelection();
      if (s && s.selectAllChildren) {
        try {
          s.selectAllChildren(el);
          if (document.execCommand) document.execCommand("delete");
        } catch (_) {}
      }
    }, DY_EDITOR_SELECTOR)
    .catch(() => {});
  return verifyDyEditorEmpty(page);
}

/**
 * 清空抖音简介编辑器：Slate 状态重置优先（能清 #话题胶囊）→
 * v0.13.5 实证手法（focus+selectAllChildren+execCommand delete）→
 * 键盘全选/Control 兜底；返回回读是否为空。
 * 顺序依据：部分电脑（抖音页面 13.5）拿不到 Slate fiber，且「内层 editable
 * 三击 + Cmd+A」这类操作会扰动光标/选区，反而干扰其后才执行的 execCommand
 * 清空（2026-11 用户反馈有的电脑清空后简介叠加成双）。
 */
async function clearDyEditor(page) {
  const mod = process.platform === "darwin" ? "Meta" : "Control";

  // 1) Slate 编辑器状态重置：fiber 上暴露 text/textExtra/onChange，
  //    直接 onChange 清空可连 #话题胶囊一起清掉。异步函数不能塞进
  //    page.evaluate（Babel regenerator 在页面上下文未定义），故每次只调一种签名。
  let slateInfo = null;
  for (const mode of ["object", "emptyArray", "empty"]) {
    const r = await trySlateClear(page, mode);
    if (!r.ok) continue;
    slateInfo = r.info;
    let cleared = false;
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(100);
      if (!normalizeDyEditorText(await readDyEditorText(page))) {
        cleared = true;
        break;
      }
    }
    if (cleared) {
      console.log(`[dy] 简介编辑器已清空（Slate onChange ${mode}）`);
      return verifyDyEditorEmpty(page);
    }
  }
  console.log(
    "[dy] Slate 状态重置未成功，走 v0.13.5 实证手法兜底",
    JSON.stringify(slateInfo)
  );

  // 2) v0.13.5 实证手法：selection API + execCommand("delete")
  const legacy = await clearDyEditorLegacy(page);
  if (legacy.cleared) {
    console.log("[dy] 简介编辑器已通过 selectAllChildren+execCommand 清空");
    return legacy;
  }

  // 3) 键盘兜底：点容器聚焦 → 全选 → 退格
  try {
    await page.click(DY_EDITOR_SELECTOR, { clickCount: 3, delay: 20 });
  } catch (_) {}
  try {
    await page.keyboard.down(mod);
    await page.keyboard.press("a");
    await page.keyboard.up(mod);
  } catch (_) {}
  try {
    await page.keyboard.press("Backspace");
  } catch (_) {}
  const keyboardCleared = await verifyDyEditorEmpty(page);
  if (keyboardCleared.cleared) {
    console.log("[dy] 简介编辑器已通过键盘全选清空");
    return keyboardCleared;
  }

  // 4) 换 Control 再试（部分 Chromium 构建把全选映射到 Ctrl）
  try {
    await page.click(DY_EDITOR_SELECTOR);
    await page.keyboard.down("Control");
    await page.keyboard.press("a");
    await page.keyboard.up("Control");
    await page.keyboard.press("Backspace");
  } catch (_) {}
  return verifyDyEditorEmpty(page);
}

/**
 * 抖音简介（含 #标签）填写：确认清空 → 键盘输入 → 回读校验（checkDescriptionOnce
 * 防重复判据），未落地则分层重试：
 *   奇数次 = 现行流（Slate 状态重置清空 + 键盘输入）
 *   偶数次 = v0.13.5 原版流（容器 click 定位光标 → focus+selectAllChildren+
 *            execCommand 清空 → 键盘输入，见仓库提交 252cefb——抖音页面 13.5 上
 *            实证有效，兼容拿不到 Slate fiber 的机器）
 * 每次校验失败再走 execCommand insertText 整段兜底重写；
 * 重试 maxAttempts 次仍失败抛错中止发布（对齐快手 fillKsDescription 策略）：
 * 宁可走失败上报/自动重试，也不能发出空简介或与旧草稿叠加成双的作品。
 */
export async function fillDyDescription(
  page,
  description,
  pressSpaceAfter,
  { maxAttempts = 3 } = {}
) {
  await page.waitForSelector(DY_EDITOR_SELECTOR, {
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });
  const expected = normalizeDyEditorText(description || "");
  const landedOk = (landed) => checkDescriptionOnce(landed, expected);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const legacyPath = attempt % 2 === 0;
    try {
      await page.click(DY_EDITOR_SELECTOR); // 定位光标 + 聚焦
    } catch (_) {
      /* click 偶发失败不致命，clearDyEditor 内有 focus 兜底 */
    }
    let cleared = { cleared: true, verified: true };
    if (legacyPath) {
      // B 流（v0.13.5 原版）：focus + selectAllChildren + execCommand 清空
      cleared = await clearDyEditorLegacy(page);
    } else {
      // A 流：Slate 状态重置优先 → v0.13.5 手法 → 键盘全选兜底
      cleared = await clearDyEditor(page);
    }
    if (!cleared.cleared) {
      console.warn(
        `[dy] 第 ${attempt} 次清空简介编辑器失败（旧内容仍在），重试`
      );
      continue;
    }
    // 双视图判定：DOM 空但 Slate state 未知时，先做「强制全选覆盖」——
    // execCommand selectAll+delete 走 Slate 编辑管线，能把 state 也清掉。
    // 强制覆盖后只要 DOM 空就放行输入：拿不到 fiber 的 Windows 机器 verified
    // 恒为 false，若因此跳过输入会永远发不出简介；残留叠加风险由回读 +
    // looksLikeDoubledLanding 兜底拦截（命中即跳过 insertText、换手法重试）。
    if (!cleared.verified) {
      const forced = await forceOverwriteClearDyEditor(page);
      if (!forced.cleared) {
        console.warn(
          `[dy] 第 ${attempt} 次清空未验证（Slate state 未知），强制覆盖后 DOM 仍非空，重试`
        );
        continue;
      }
    }
    if (description) {
      await page.keyboard.type(description, { delay: 50 });
    }
    // 抖音话题只有遇到空格/回车才会把当前 #xxx 转成话题胶囊；
    // 末尾补一次空格触发，否则最后一个标签不被识别。
    if (pressSpaceAfter) {
      await page.keyboard.press("Space");
    }

    let landed = normalizeDyEditorText(await readDyEditorText(page));
    if (landedOk(landed)) {
      if (attempt > 1) console.log(`[dy] 简介已在第 ${attempt} 次尝试写入`);
      return;
    }
    // 叠加成双 = 清空失效（Slate 旧 state 被重渲染）。此时 insertText 兜底是基于
    // 旧选区/旧 state 写入，只会继续叠加，必须跳过兜底、直接换更强的清空手法重试。
    if (looksLikeDoubledLanding(landed, expected)) {
      console.warn(
        `[dy] 第 ${attempt} 次简介叠加成双（期望 ${expected.length} 字，回读 ${landed.length} 字），判定为清空失效：跳过 insertText 兜底，改用强制覆盖清空后重试`
      );
      continue;
    }
    console.warn(
      `[dy] 第 ${attempt} 次简介未落地（期望 ${expected.length} 字，回读 ${landed.length} 字：「${landed.slice(0, 60)}」），execCommand insertText 兜底重写`
    );

    // 兜底：全选删除后 insertText 整段写入（对富文本组件比键盘事件可靠）
    await page.evaluate((payload) => {
      const el = document.querySelector(payload.sel);
      if (!el) return;
      el.focus();
      if (document.createRange && window.getSelection) {
        try {
          const r = document.createRange();
          r.selectNodeContents(el);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
        } catch (_) {}
      }
      if (document.execCommand) {
        document.execCommand("delete");
        document.execCommand("insertText", false, payload.text);
      }
    }, { sel: DY_EDITOR_SELECTOR, text: description || "" });
    if (pressSpaceAfter) {
      await page.keyboard.press("Space");
    }

    landed = normalizeDyEditorText(await readDyEditorText(page));
    if (landedOk(landed)) {
      console.log(
        `[dy] 简介已通过 execCommand 兜底写入（第 ${attempt} 次尝试）`
      );
      return;
    }
  }

  const finalText = normalizeDyEditorText(await readDyEditorText(page));
  throw new Error(
    `抖音简介填写失败：尝试 ${maxAttempts} 次后文案仍未正确写入编辑器（编辑器当前 ${finalText.length} 字：「${finalText.slice(0, 60)}」，期望 ${expected.length} 字），为避免发出空简介/内容叠加的作品已中止本次发布`
  );
}

/** 标题复核：被动掉（简介区 Slate 重置/重填会触发重渲染）就重输一次，失败抛错 */
async function ensureDyTitleIntact(page, title, { context = "" } = {}) {
  const titleInput = await page.$(".semi-input");
  if (!titleInput) {
    throw new Error(`${context}未找到标题输入框`);
  }
  const readTitle = () =>
    titleInput
      .evaluate((el) => String(el.value || el.textContent || "").trim())
      .catch(() => "");
  const current = await readTitle();
  if (matchesHead(current, title)) return;
  console.warn(
    `[dy] ${context}标题被动掉（实得 ${current.length} 字），重输一次`
  );
  await replaceAllText(page, titleInput, title, 80);
  const again = await readTitle();
  if (!matchesHead(again, title)) {
    throw new Error(
      `${context}标题重输失败（期望含「${head(title)}」，实得 ${again.length} 字）`
    );
  }
}

/**
 * 发布前硬清空简介编辑器（不信任任何「清空成功」的推断，逐次确认）。
 *
 * 背景：抖音创作页同分区会恢复上次未提交的简介，而 Windows 后台窗口下
 * execCommand("delete") 可能静默失效。清空不干净时输入新文案会拼成双份
 *（11月20日实战：期望 12 字，回读 24 字）。
 *
 * 做法：多手法轮换（execCommand 全选覆盖 → 键盘全选 → Slate onChange），
 * 每次都回读 DOM + Slate 双视图确认；全部失败则返回 cleared:false，
 * 由调用方中止发布（宁可发布失败，也不发双份简介）。
 */
export async function hardClearDyEditor(page, { maxRounds = 3 } = {}) {
  const before = normalizeDyEditorText(await readDyEditorText(page));
  const beforeSlate = await readDySlateState(page);
  console.log(
    `[dy] 硬清空前编辑器内容：DOM ${before.length} 字「${before.slice(0, 60)}」` +
      `，Slate ${beforeSlate.available ? `${normalizeDyEditorText(beforeSlate.text).length} 字` : "不可得"}`
  );

  const strategies = [
    {
      name: "execCommand 全选覆盖",
      run: (p) => forceOverwriteClearDyEditor(p),
    },
    {
      name: "Slate onChange 重置",
      run: async (p) => {
        for (const mode of ["object", "emptyArray", "empty"]) {
          const r = await trySlateClear(p, mode);
          if (r && r.ok) break;
        }
        return verifyDyEditorEmpty(p);
      },
    },
    {
      name: "selectAllChildren + delete",
      run: (p) => clearDyEditorLegacy(p),
    },
    {
      name: "键盘全选 + Backspace",
      run: async (p) => {
        const mod = process.platform === "darwin" ? "Meta" : "Control";
        try {
          await p.click(DY_EDITOR_SELECTOR, { clickCount: 3, delay: 20 });
        } catch (_) {}
        try {
          await p.keyboard.down(mod);
          await p.keyboard.press("a");
          await p.keyboard.up(mod);
          await p.keyboard.press("Backspace");
        } catch (_) {}
        return verifyDyEditorEmpty(p);
      },
    },
  ];

  for (let round = 1; round <= maxRounds; round++) {
    for (const s of strategies) {
      const r = await s.run(page);
      if (r && r.cleared) {
        console.log(
          `[dy] 硬清空成功（第 ${round} 轮 / ${s.name}）${
            r.verified ? "" : "（Slate state 不可得，仅 DOM 判定）"
          }`
        );
        return { cleared: true, verified: Boolean(r.verified), strategy: s.name };
      }
    }
    // 一轮全失败，等页面稳定后重试（恢复弹层/重渲染可能正在发生）
    await page.waitForTimeout(400);
  }

  const after = normalizeDyEditorText(await readDyEditorText(page));
  console.warn(
    `[dy] 硬清空失败（${maxRounds} 轮 × ${strategies.length} 种手法），编辑器仍有 ${after.length} 字「${after.slice(0, 60)}」`
  );
  return { cleared: false, verified: false, strategy: null };
}

/**
 * 发布前最后一道闸：复核简介未重复/未残缺。从填完简介到点发布之间还有
 * 封面设置（25s 落定等待）、引导弹窗、自主声明弹窗、商品挂车等步骤，都可能
 * 动过编辑器状态；点发布后再发现就晚了。
 *
 * 复核不通过时**先硬清空再重填**（不直接调 fillDyDescription 追加——
 * 编辑器里可能残留上次恢复的双份文案，追加只会继续叠加），
 * 硬清空失败则中止发布。
 */
async function verifyDyDescriptionBeforePublish(page, text, data) {
  const expected = normalizeDyEditorText(text.description || "");
  await page
    .waitForSelector(DY_EDITOR_SELECTOR, { timeout: WAIT_SELECTOR_APPEAR_MS })
    .catch(() => {});
  let landed = normalizeDyEditorText(await readDyEditorText(page));
  if (checkDescriptionOnce(landed, expected)) return;

  // 证据快照：把页面恢复出来的内容完整记下来，便于真机排查
  //（这是抖音同分区自动恢复的表现，不是本次输入的结果）
  console.warn(
    `[dy] 发布前简介复核不通过（期望 ${expected.length} 字，实得 ${landed.length} 字），` +
      `页面现有内容：「${landed.slice(0, 200)}」`
  );
  if (expected && landed.includes(expected + expected)) {
    console.warn("[dy] 检测到当前简介=期望文案×2，判定为上次残留叠加成双");
  }

  const cleared = await hardClearDyEditor(page);
  if (!cleared.cleared) {
    throw new Error(
      `发布前无法清空简介编辑器（页面残留 ${landed.length} 字），` +
        `为避免发出重复/残缺简介的作品已中止本次发布。请手动在抖音创作页清空简介后重试`
    );
  }

  await fillDyDescription(
    page,
    text.description,
    normalizeVideoTags(data.data.tags).length > 0
  );
  landed = normalizeDyEditorText(await readDyEditorText(page));
  if (!checkDescriptionOnce(landed, expected)) {
    throw new Error(
      `发布前简介复核失败（期望 ${expected.length} 字，实得 ${landed.length} 字：「${landed.slice(0, 60)}」），为避免发出重复/残缺简介的作品已中止本次发布`
    );
  }
  console.log("[dy] 发布前简介复核通过（已硬清空重填）");
  // 重填会触发描述区重渲染，复核标题没被顺手清掉（空标题发布后补不回来）
  await ensureDyTitleIntact(page, text.title, { context: "发布前复核重填后" });
}

export function parseDyScheduleInputValue(raw) {
  const text = String(raw || "").trim();
  const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  return {
    date: match[1],
    hour: Number(match[2]),
    minute: Number(match[3]),
    second: match[4] == null ? 0 : Number(match[4]),
  };
}

/**
 * 计算抖音 Semi 滚轮选中目标值所需的 scrollTop（抗 CSS transform: scale 动画失真）。
 * Semi 弹层展开/切换时间面板时会做 scale 弹簧动画，getBoundingClientRect() 返回缩放后视口坐标，
 * 而 scrollTop / clientHeight / scrollHeight 是未缩放布局坐标；必须先除以 scaleY 再与 scrollTop 合成。
 */
export function computeDyWheelTargetScrollTop({
  scrollTop,
  scrollHeight,
  clientHeight,
  offsetHeight,
  boundsTop,
  boundsHeight,
  selectorTop,
  selectorHeight,
  items,
}) {
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  if (scrollHeight <= clientHeight) return null;
  const layoutHeight = offsetHeight > 0 ? offsetHeight : clientHeight;
  const scaleY = layoutHeight > 0 && boundsHeight > 0 ? boundsHeight / layoutHeight : 1;
  if (!Number.isFinite(scaleY) || scaleY < 0.5) return null;

  const targetCenterY =
    Number.isFinite(selectorTop) && Number.isFinite(selectorHeight) && selectorHeight > 0
      ? selectorTop + selectorHeight / 2
      : boundsTop + boundsHeight / 2;

  const candidates = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !Number.isFinite(item.top) || !Number.isFinite(item.height)) continue;
    const itemCenterY = item.top + item.height / 2;
    const rawPosition = scrollTop + (itemCenterY - targetCenterY) / scaleY;
    if (rawPosition < -0.5 || rawPosition > maxScrollTop + 0.5) continue;
    const position = Math.min(maxScrollTop, Math.max(0, rawPosition));
    candidates.push({ index: i, position, rawPosition });
  }
  if (!candidates.length) return null;
  const nearest = candidates.reduce((a, b) =>
    Math.abs(a.position - scrollTop) <= Math.abs(b.position - scrollTop) ? a : b
  );
  return {
    ...nearest,
    scaleY,
    maxScrollTop,
  };
}

export async function setDySchedule(page, schedule) {
  const readScheduledRadio = (click) => {
    const labels = [...document.querySelectorAll('label,[role="radio"]')].filter((node) => node.getClientRects().length);
    const text = (node) => node.textContent.trim().replace(/\s/g, "");
    const scheduled = labels.filter((node) => text(node) === "定时发布");
    if (scheduled.length !== 1) return false;
    const label = scheduled[0];
    if (label.querySelector('input:disabled') || label.getAttribute("aria-disabled") === "true") return false;
    // 定制单选框渲染为 checkbox，真实选中状态在外层 data-checked。
    const checked = (node) => {
      const state = node?.getAttribute("data-checked") ?? node?.getAttribute("aria-checked");
      return state == null ? Boolean(node?.querySelector('input[type="radio"]')?.checked) : state === "true";
    };
    if (checked(label)) return !labels.some((node) => text(node) === "立即发布" && checked(node));
    if (click) label.click();
    return click;
  };
  if (!await page.evaluate(readScheduledRadio, true)) throw new Error("无法确认抖音定时发布选项");

  const input = 'input[placeholder="日期和时间"]';
  const panel = '[class$="-datepicker-month-grid"][x-type="dateTime"]';
  const nav = `${panel} [class$="-datepicker-navigation-month"]`;
  const date = schedule.formatted.slice(0, 10);
  const click = async (selector, label) => {
    const handle = await page.waitForFunction((selector) => {
      const options = [...document.querySelectorAll(selector)].filter((node) =>
        node.getClientRects().length && getComputedStyle(node).visibility === "visible"
        && !node.closest('[disabled],[aria-disabled="true"],[class*="-switch-time-disabled"]'));
      return options.length === 1 ? options[0] : false;
    }, { timeout: 5000 }, selector).catch((error) => {
      if (error.name === "TimeoutError") throw new Error(`无法确认抖音预约${label}控件，已停止提交`);
      throw error;
    });
    try {
      await handle.asElement().click();
    } finally {
      await handle.dispose();
    }
  };

  const clickMonthStep = async (step) => {
    const handle = await page.waitForFunction((panelSelector, step) => {
      const visibleEnabled = (node) =>
        Boolean(node)
        && node.getClientRects().length > 0
        && getComputedStyle(node).visibility === "visible"
        && !node.disabled
        && !node.closest('[disabled],[aria-disabled="true"],[class*="-switch-time-disabled"]');
      const panels = [...document.querySelectorAll(panelSelector)].filter(visibleEnabled);
      if (panels.length !== 1) return false;
      const root = panels[0];
      const ariaName = step > 0 ? "Next month" : "Previous month";
      const byAria = [...root.querySelectorAll(`[aria-label="${ariaName}"]`)].filter(visibleEnabled);
      if (byAria.length === 1) return byAria[0];

      // 抖音现版 Semi 日历导航按钮没有 aria-label，需通过导航栏内 chevron 图标或按钮位置定位。
      const navContainer = root.querySelector('[class$="-datepicker-navigation"]');
      if (!navContainer) return false;
      const iconToken = step > 0 ? "chevron_right" : "chevron_left";
      const navButtons = [...navContainer.querySelectorAll("button")].filter((btn) =>
        visibleEnabled(btn) && !btn.closest('[class$="-datepicker-navigation-month"]'));
      const byIcon = navButtons.filter((btn) => {
        if (btn.querySelector(`[class*="${iconToken}"]`)) return true;
        return [...btn.querySelectorAll("use")].some((useEl) => {
          const href = useEl.getAttribute("href") || useEl.getAttribute("xlink:href") || "";
          return href.includes(iconToken);
        });
      });
      if (byIcon.length === 1) return byIcon[0];
      if (navButtons.length === 2) return step > 0 ? navButtons[1] : navButtons[0];
      return false;
    }, { timeout: 5000 }, panel, step).catch((error) => {
      if (error.name === "TimeoutError") throw new Error("无法确认抖音预约切换月份控件，已停止提交");
      throw error;
    });
    try {
      await handle.asElement().click();
    } finally {
      await handle.dispose();
    }
  };

  await click(input, "时间输入");
  const timePanelOpen = await page.$$eval(`${panel} [x-open-type="time"]`, (nodes) =>
    nodes.some((node) => node.getClientRects().length && getComputedStyle(node).visibility === "visible"));
  if (timePanelOpen) {
    await click(`${panel} :is([aria-label="Switch to date panel"],[class$="-datepicker-switch-date"],[class*="-datepicker-switch-date "])`, "切换日期");
  }
  const calendar = await page.waitForSelector(nav, { visible: true, timeout: 5000 }).catch((error) => {
    if (error.name === "TimeoutError") return null;
    throw error;
  });
  if (calendar) {
    try {
      const shown = await calendar.evaluate((node) => node.textContent.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/)?.slice(1));
      if (!shown) throw new Error("无法读取抖音预约日历月份，已停止提交");
      const step = (schedule.year - Number(shown[0])) * 12 + schedule.month - Number(shown[1]);
      if (Math.abs(step) > 1) throw new Error("抖音预约日历月份超出范围，已停止提交");
      if (step) await clickMonthStep(step);
    } finally {
      await calendar.dispose();
    }
    const targetDay = await page.waitForFunction((panel, date) => {
      const visible = (node) => node.getClientRects().length && getComputedStyle(node).visibility === "visible";
      const month = date.slice(0, 7).split("-").map(Number);
      const day = Number(date.slice(-2));
      const calendars = [...document.querySelectorAll(panel)].filter((calendar) => {
        const monthLabel = calendar.querySelector('[class$="-datepicker-navigation-month"]');
        const shown = monthLabel?.textContent.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
        return visible(calendar) && shown && Number(shown[1]) === month[0] && Number(shown[2]) === month[1];
      });
      if (calendars.length !== 1) return false;
      const selectors = '[role="gridcell"],[class$="-datepicker-day"],[class*="-datepicker-day "]';
      const cells = [...calendars[0].querySelectorAll(selectors)].filter((node) =>
        visible(node) && !node.closest('[disabled],[aria-disabled="true"],[class*="-datepicker-day-disabled"]'));
      const coordinate = (value) => value?.trim().match(/^(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D*$/)?.slice(1).map(Number);
      const getDate = (node) => [node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("data-date")]
        .map(coordinate).find(Boolean);
      const exact = cells.filter((node) => getDate(node)?.join("-") === [...month, day].join("-"));
      const matching = exact.length ? exact : cells.filter((node) =>
        !getDate(node) && /^\d{1,2}$/.test(node.textContent.trim()) && Number(node.textContent.trim()) === day);
      return matching.length === 1 ? matching[0] : false;
    }, { timeout: 5000 }, panel, date).catch((error) => {
      if (error.name === "TimeoutError") throw new Error(`无法确认抖音预约日期控件 ${date}，已停止提交`);
      throw error;
    });
    try {
      const dayLabel = await targetDay.evaluate((cell) => ({
        role: cell.getAttribute("role"),
        dateLabel: cell.getAttribute("aria-label"),
        title: cell.getAttribute("title"),
        day: cell.textContent.trim(),
      }));
      console.log(`[dy] 已定位预约日期 ${date}`, dayLabel);
      await targetDay.asElement().click();
    } finally {
      await targetDay.dispose();
    }
    await click(`${panel} :is([aria-label="Switch to time panel"],[class$="-datepicker-switch-time"],[class*="-datepicker-switch-time "])`, "切换时间");
    const MAX_WHEEL_ATTEMPTS = 4;
    for (const [unit, value, label] of [["hour", schedule.hour, "小时"], ["minute", schedule.minute, "分钟"]]) {
      // 抖音的 Semi 滚轮会重复渲染两组数字，且切入时间面板时存在 scale 弹簧动画；
      // 按 scaleY 换算未缩放布局位移，并在受动画/挂载期复位干扰时有界重试 + 触发项点击，不放水回读校验。
      const column = `${panel} [class*="-scrolllist-item-wheel"][class$="-list-${unit}"]`;
      let unitSelected = false;
      for (let attempt = 1; attempt <= MAX_WHEEL_ATTEMPTS; attempt++) {
        const actionHandle = await page.waitForFunction((column, value, allowClickFallback) => {
          const columns = [...document.querySelectorAll(column)].filter((node) =>
            node.getClientRects().length && getComputedStyle(node).visibility === "visible");
          if (columns.length !== 1) return false;
          const colEl = columns[0];
          const scroller = colEl.querySelector('[class$="-scrolllist-list-outer"]');
          if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return false;
          const bounds = scroller.getBoundingClientRect();
          const layoutHeight = scroller.offsetHeight || scroller.clientHeight;
          const scaleY = layoutHeight > 0 && bounds.height > 0 ? bounds.height / layoutHeight : 1;
          if (!Number.isFinite(scaleY) || scaleY < 0.5) return false;
          const selectorEl = colEl.querySelector('[class$="-scrolllist-selector"]');
          const selectorRect = selectorEl && selectorEl.getClientRects().length
            ? selectorEl.getBoundingClientRect()
            : null;
          const targetCenterY = selectorRect && selectorRect.height > 0
            ? selectorRect.top + selectorRect.height / 2
            : bounds.top + bounds.height / 2;
          const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const matchedItems = [...scroller.querySelectorAll("li")].filter((item) => {
            const match = item.textContent.trim().match(/^(\d{1,2})(?:时|分)?$/);
            return match && Number(match[1]) === value
              && !item.matches('[disabled],[aria-disabled="true"],[class*="-scrolllist-item-disabled"]');
          });
          const candidates = matchedItems.map((item) => {
            const rect = item.getBoundingClientRect();
            const rawPosition = scroller.scrollTop + (rect.top + rect.height / 2 - targetCenterY) / scaleY;
            if (rawPosition < -0.5 || rawPosition > maxScrollTop + 0.5) return null;
            return {
              item,
              position: Math.min(maxScrollTop, Math.max(0, rawPosition)),
            };
          }).filter(Boolean);
          if (!candidates.length) return false;
          const nearest = candidates.reduce((a, b) =>
            Math.abs(a.position - scroller.scrollTop) <= Math.abs(b.position - scroller.scrollTop) ? a : b);
          const beforeTop = scroller.scrollTop;
          scroller.scrollTo({ top: nearest.position, behavior: "instant" });
          if (Math.abs(nearest.position - beforeTop) < 0.5) {
            scroller.dispatchEvent(new Event("scroll"));
          }
          if (allowClickFallback) {
            const afterRect = nearest.item.getBoundingClientRect();
            if (afterRect.top >= bounds.top - 2 && afterRect.bottom <= bounds.bottom + 2) {
              nearest.item.click();
            }
          }
          return {
            beforeTop,
            targetTop: nearest.position,
            afterTop: scroller.scrollTop,
            scaleY,
          };
        }, { timeout: 5000 }, column, value, attempt >= 2).catch((error) => {
          if (error.name === "TimeoutError") throw new Error(`无法确认抖音预约${label}滚轮，已停止提交`);
          throw error;
        });
        const actionInfo = await actionHandle.jsonValue().catch(() => null);
        await actionHandle.dispose();

        try {
          const selected = await page.waitForFunction((input, unit, value, date) => {
            const text = document.querySelector(input)?.value.trim() || "";
            const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
            if (!match || match[1] !== date) return false;
            return Number(match[unit === "hour" ? 2 : 3]) === value;
          }, { timeout: 1500 }, input, unit, value, date);
          await selected.dispose();
          unitSelected = true;
          break;
        } catch (error) {
          if (error.name !== "TimeoutError") throw error;
          const diag = await page.evaluate((input, column) => {
            const val = document.querySelector(input)?.value.trim() || "";
            const sel = document.querySelector(`${column} [class*="selected"]`)?.textContent.trim() || "";
            const sc = document.querySelector(`${column} [class$="-scrolllist-list-outer"]`);
            return { inputValue: val, selectedItem: sel, scrollTop: sc ? sc.scrollTop : null };
          }, input, column).catch(() => ({}));
          console.warn(
            `[dy] 预约${label}第 ${attempt}/${MAX_WHEEL_ATTEMPTS} 次滚动回读未命中（期望 ${String(value).padStart(2, "0")}）`,
            { actionInfo, diag }
          );
        }
      }
      if (!unitSelected) {
        const actual = await page.$eval(input, (node) => node.value.trim()).catch(() => "");
        throw new Error(
          `抖音预约${label}滚动后回读不一致，已停止提交（期望 ${date} ${label}=${String(value).padStart(2, "0")}，实际 ${actual || "空"}）`
        );
      }
    }
  } else {
    // 兼容允许键入的表单版本。Puppeteer 需要分别按下和释放修饰键。
    const editable = await page.$eval(input, (node) => !node.readOnly);
    if (!editable) throw new Error("无法确认抖音预约日历，已停止提交");
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.down(modifier);
    try {
      await page.keyboard.press("a");
    } finally {
      await page.keyboard.up(modifier);
    }
    await page.keyboard.type(schedule.formatted);
    await page.keyboard.press("Tab");
  }

  // Semi 用外部 mousedown 收起弹层，避免按 Tab 后仍留在日历中。
  await page.evaluate(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  try {
    await page.waitForSelector(panel, { hidden: true, timeout: 5000 });
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    await page.keyboard.press("Escape");
    await page.waitForSelector(panel, { hidden: true, timeout: 5000 });
  }
  const read = await page.$eval(input, (node) => node.value.trim());
  const matches = read === schedule.formatted || read === `${schedule.formatted}:00`;
  if (!matches || !await page.evaluate(readScheduledRadio, false)) {
    throw new Error(`抖音预约时间回读不一致，已停止提交（期望 ${schedule.formatted}，实际 ${read || "空"}）`);
  }
  console.log(`[dy] 已勾选定时并核验发布时间：${read}`);
}

export default async function (page, data, window, event) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  // 文案在顶部解析：简介填写与发布前复核（第二个 try 块）都要用
  const text = buildPlatformVideoText("抖音", data.data);

  try {
    // 等待 name=upload-btn 的 input 出现
    await page.waitForSelector('input[name="upload-btn"]', {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const uploadInputs = await page.$$('input[name="upload-btn"]');
    // 取最后一个 input 元素
    const uploadFileHandle = uploadInputs[uploadInputs.length - 1];
    await uploadFileHandle.uploadFile(path.resolve(data.filePath));
  } catch (e) {
    // 上传失败必须阻断：文件没进上传区还继续填表点发布，会发出残缺作品
    console.error("❌ 输入文件失败", e);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: `抖音视频上传失败: ${(e && e.message) || String(e)}`,
      closeWindow: true,
    });
    return;
  }
  try {
    await page.waitForSelector(".semi-input", {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    // 获取元素句柄
    const input = await page.$(".semi-input");
    // 点击并清空内容
    await input.click({ clickCount: 3 }); // 三击全选
    await page.keyboard.press("Backspace"); // 删除内容
    await page.type(".semi-input", text.title, { delay: 50 });
    // 回读校验：标题空写不能放过（发布后才补不回来）。
    // 按码点取前 8 字比较（slice 会切出孤立代理对）；不一致先重输一次再判失败。
    const readTitle = () =>
      input
        .evaluate((el) => String(el.value || el.textContent || "").trim())
        .catch(() => "");
    let typedTitle = await readTitle();
    if (!matchesHead(typedTitle, text.title)) {
      console.warn(
        `[dy] 标题回读不一致，重输一次（期望含「${head(text.title)}」，实得 ${
          typedTitle.length
        } 字）`
      );
      await replaceAllText(page, input, text.title, 80);
      typedTitle = await readTitle();
      if (!matchesHead(typedTitle, text.title)) {
        throw new Error(
          `标题未写入（期望含「${head(text.title)}」，实得 ${typedTitle.length} 字）`
        );
      }
    }

    // 描述（含 #标签）填写：确认清空 + 键盘输入 + 回读校验 + execCommand 兜底。
    // 必须清掉旧内容：抖音创作页同分区会恢复上次编辑的简介，清空失效时
    // 新简介会追加在旧内容后面 → 内容和标签成双，多次发布无限累加
    //（Windows 后台窗口下 execCommand("delete") 静默失效，2026-11-01 用户反馈）。
    await fillDyDescription(
      page,
      text.description,
      normalizeVideoTags(data.data.tags).length > 0
    );

    // Slate 状态重置会触发描述区重渲染，复核标题没有被动掉（空标题发布后补不回来）
    await ensureDyTitleIntact(page, text.title, { context: "简介填写后" });
  } catch (e) {
    console.error("❌ 输入标题失败", e);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: `抖音标题/简介填写失败: ${(e && e.message) || String(e)}`,
      closeWindow: true,
    });
    return;
  }

  try {
    // 不依赖会随打包变化的 container-xxx：等预览区 video（抖音 CDN）与同容器内的 rc 进度条同时出现
    await pollPageUntil(
      page,
      () => {
        for (const v of document.querySelectorAll("video")) {
          const src = v.currentSrc || v.getAttribute("src") || "";
          if (!src.includes("douyin.com")) continue;
          const parent = v.parentElement;
          if (
            parent &&
            parent.querySelector(".rc-slider.rc-slider-horizontal")
          ) {
            return true;
          }
        }
        return false;
      },
      WAIT_UPLOAD_PROCESSING_MS
    );

    // 「保存权限」区域往往在预览视频就绪后才挂载；放在预览等待之后，并放宽文案/控件匹配
    await page.waitForFunction(
      () => {
        const norm = (t) => String(t).replace(/\s+/g, "").trim();
        const hasSaveTitleIn = (root) =>
          [...root.querySelectorAll("span")].some((s) =>
            norm(s.textContent).includes("保存权限")
          );
        for (const label of document.querySelectorAll("label")) {
          if (!label.textContent.includes("不允许")) continue;
          const inp = label.querySelector('input[value="0"]');
          if (!inp || (inp.type !== "checkbox" && inp.type !== "radio"))
            continue;
          let a = label;
          for (let i = 0; i < 28 && a; i++) {
            if (hasSaveTitleIn(a)) return true;
            a = a.parentElement;
          }
        }
        return false;
      },
      { timeout: 30000 }
    );
    const saved = await page.evaluate(() => {
      const norm = (t) => String(t).replace(/\s+/g, "").trim();
      const hasSaveTitleIn = (root) =>
        [...root.querySelectorAll("span")].some((s) =>
          norm(s.textContent).includes("保存权限")
        );
      for (const label of document.querySelectorAll("label")) {
        if (!label.textContent.includes("不允许")) continue;
        const inp = label.querySelector('input[value="0"]');
        if (!inp || (inp.type !== "checkbox" && inp.type !== "radio")) continue;
        let a = label;
        for (let i = 0; i < 28 && a; i++) {
          if (hasSaveTitleIn(a)) {
            label.click();
            return true;
          }
          a = a.parentElement;
        }
      }
      return false;
    });
    if (!saved) throw new Error("未找到保存权限-不允许");

    // 引导浮层（如「视频预览功能」）会挡住后续点击，先关掉
    await dismissDyGuideModals(page);

    // 自定义封面（可选）：需视频就绪后设置；横封面由抖音基于竖封面自动生成
    const coverPath = data.data && data.data.coverPath;
    if (coverPath) {
      if (data.dualCover) {
        await uploadDyCustomCover(page, data.dualCover.verticalCover, "竖封面3:4");
        await uploadDyCustomCover(page, data.dualCover.horizontalCover, "横封面4:3");
      } else await uploadDyCustomCover(page, coverPath);
      await dismissDyGuideModals(page);
    }

    // 自主声明入口在视频转码完成后才出现，必须在点击发布前完成
    await selectDyCreativeStatementWithRetry(page, data);

    // 挂车未确认成功时必须进入同一失败分支，不能继续发布无商品的视频。
    const productLink = resolveVideoLinkOption("抖音", data.publishOptions);
    if (productLink.enabled) await attachDyProductLink(page, productLink);

    // 发布前最后一道闸：复核简介未重复/未残缺（中间步骤可能动过编辑器状态），
    // 复核不过自动重填一轮，仍不过则中止——绝不带重复/空简介点发布
    await verifyDyDescriptionBeforePublish(page, text, data);

    if (data.platformSchedule) await setDySchedule(page, data.platformSchedule);
    const urlBefore = readPageUrl(page);
    await clickDyPublish(page, isDraftMode, data.platformSchedule);
    // 抖音网页端没有草稿箱：点击成功 ≠ 草稿已留底，回执必须如实标注（P1-4）
    console.log(
      isDraftMode
        ? "✅ 抖音已点击存草稿（网页端无草稿箱，未能核验）"
        : "✅ 抖音视频上传成功"
    );
    await replyPublishOutcome({
      page,
      data,
      window,
      event,
      urlBefore,
      isDraftMode,
      successMessage: isDraftMode
        ? "已点击存草稿（抖音网页端无草稿箱，无法核验）"
        : "上传成功",
      extraPayload: isDraftMode ? { draftUnverified: true } : {},
    });
  } catch (e) {
    const detail = (e && e.message) || String(e);
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: detail.length > 200 ? `${detail.slice(0, 200)}…` : detail,
      // 抖音发布失败后窗口是否关闭沿用原行为（上游统一处理）
      closeWindow: false,
    });
    console.error("❌ 上传失败", e);
  }
}
