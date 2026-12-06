const descriptionSelector = ".post-desc-box .input-editor";
const shortTitleSelector = 'input[placeholder="填写短标题有机会获得更多流量"]';

export function coverApplied(before, after, horizontal) {
  return Boolean(after && !after.busy && !after.crop && !after.confirmCount
    && (!after.editor || after.dialogClasses.join("|") === before.dialogClasses.join("|"))
    && after.images.some((image) => image.ready && /^https?:\/\//.test(image.source)
      && !before.images.some((original) => original.source === image.source)
      && Math.abs(image.width / image.height - (horizontal ? 4 / 3 : 3 / 4)) <= 0.025));
}

export function coverStageChanged(previous, current) {
  const previewSize = (state) => state.preview.filter((image) => image.ready)
    .map((image) => `${image.width}x${image.height}`).sort().join("|");
  const currentSize = previewSize(current);
  return Boolean(current.confirmCount && !current.busy
    && (current.dialogClasses.join("|") !== previous.dialogClasses.join("|")
      || previous.crop !== current.crop || (currentSize && currentSize !== previewSize(previous))));
}

function readCover({ horizontal, action }) {
  const root = (document.querySelector("wujie-app.wujie_iframe") || document.querySelector("wujie-app"))?.shadowRoot;
  if (!root) return null;
  const visible = (node) => node?.getClientRects().length
    && (typeof node.checkVisibility !== "function" || node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }));
  const horizontalWrappers = ".horizon-img-wrap,.horizontal-cover-wrap,.share-cover-wrap";
  const imageSelector = horizontal
    ? ".horizon-img-wrap img,.horizontal-cover-wrap img,.share-cover-wrap img"
    : ".vertical-img-wrap img.vertical-img-size,.vertical-cover-wrap img.cover-img-vertical";
  const dialogs = [...root.querySelectorAll(".edit-cover-dialog,.weui-desktop-dialog,[role=dialog]")].filter(visible);
  const editor = dialogs.find((node) => node.matches(".edit-cover-dialog"))
    || dialogs.find((node) => node.textContent.includes("编辑封面"));
  if (action === "open") {
    const preview = root.querySelector(".cover-preview-wrap");
    const entry = horizontal
      ? root.querySelector(".horizon-img-wrap .edit-btn,.horizontal-cover-wrap .edit-btn,.share-cover-wrap .edit-btn")
      : root.querySelector(".vertical-cover-wrap") || preview;
    if (typeof preview?.__vue__?.openEditDialog === "function") {
      preview.__vue__.openEditDialog(horizontal);
      return true;
    }
    if (entry) {
      entry.click();
      return true;
    }
    return false;
  }
  const input = editor?.querySelector('.single-cover-uploader-wrap input[type=file], input[type=file][accept*="image"]');
  if (action === "input") return input || null;
  const imageState = (images) => images.map((image) => ({
    source: image.currentSrc || image.getAttribute("src"),
    ready: image.complete && image.naturalWidth > 0,
    width: image.naturalWidth,
    height: image.naturalHeight,
  })).filter((image) => image.source);
  const crop = [...dialogs].reverse().find((dialog) => dialog !== editor
    && dialog.querySelector(".cover-croppie") && (dialog.innerText || "").includes("裁剪封面图"));
  const active = crop || editor;
  const controls = active ? [...active.querySelectorAll("button,.weui-desktop-btn,[role=button]")].filter((button) =>
    visible(button) && !button.disabled && button.getAttribute("aria-disabled") !== "true"
    && /^(确认|确定|完成)$/.test((button.innerText || "").trim())) : [];
  const editorModel = editor?.closest(".edit-cover-dialog-container")?.__vue__;
  const busy = Boolean((!crop && (editorModel?.isCroppieLoading || editorModel?.isSettingCover))
    || (active && [...active.querySelectorAll(
      '[aria-busy="true"],.weui-desktop-loading,[class*="uploading"],.setting-cover-mask'
    )].some(visible)));
  const cropImages = active ? imageState([...active.querySelectorAll(".cover-croppie img.cr-image")].filter(visible)) : [];
  const cropModel = editorModel?.$refs?.cropRef;
  const uploaded = editor?.querySelector(".single-cover-uploader-wrap .finish-wrap img");
  const effect = editor?.querySelector(".preview-area img[alt=Preview]");
  // 上传缩略图会先亮。等裁剪器绑定了新图，或效果预览与上传图一致再确认。
  const bound = editorModel?.useCustomCover && editorModel.customCoverPreviewUrl
    && cropModel?.isCroppieReady && cropModel.lastImageUrl === editorModel.customCoverPreviewUrl;
  const effectMatches = () => {
    const localReady = (image) => image?.complete && image.naturalWidth && /^(data:image\/|blob:)/.test(image.currentSrc);
    if (!localReady(uploaded) || !localReady(effect) || !visible(effect)) return false;
    const ratio = (image) => image.naturalWidth / image.naturalHeight;
    if (Math.abs(ratio(uploaded) - ratio(effect)) > 0.025) return false;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return false;
    const pixels = (image) => {
      context.clearRect(0, 0, 16, 16);
      context.drawImage(image, 0, 0, 16, 16);
      return context.getImageData(0, 0, 16, 16).data;
    };
    try {
      const actual = pixels(effect);
      const expected = pixels(uploaded);
      return actual.reduce((sum, channel, index) => sum + Math.abs(channel - expected[index]), 0) / actual.length < 6;
    } catch (error) {
      if (error.name !== "SecurityError") throw error;
      return false;
    }
  };
  const cropReady = crop ? cropImages.some((image) => image.ready)
    : Boolean((bound && cropImages.some((image) => image.ready)) || (!busy && effectMatches()));
  if (action === "confirm") {
    const button = controls.at(-1);
    if (!button || busy || !cropReady) return null;
    button.scrollIntoView({ block: "center", inline: "center" });
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }
  return {
    editor: Boolean(editor),
    crop: Boolean(crop),
    busy,
    cropReady,
    confirmCount: controls.length,
    dialogClasses: dialogs.map((node) => String(node.className)),
    preview: cropImages.map(({ ready, width, height }) => ({ ready, width, height })),
    images: imageState([...root.querySelectorAll(imageSelector)].filter((node) =>
      visible(node) && !dialogs.some((dialog) => dialog.contains(node))
      && (horizontal || !node.closest(horizontalWrappers)))),
  };
}

async function waitForState(page, read, predicate, timeout) {
  const deadline = Date.now() + timeout;
  do {
    const state = await read();
    if (state && predicate(state)) return state;
    await page.waitForTimeout(400);
  } while (Date.now() < deadline);
  return null;
}

export async function setSphCover(page, normalizedPath, horizontal) {
  const label = horizontal ? "4:3分享封面" : "3:4主页封面";
  if (horizontal) {
    // 新版视频号发表页已取消独立的 4:3 分享封面槽位（页面上只有 vertical-img-wrap，
    // 编辑弹窗内的分享卡片预览也由主页封面派生）。没有入口时直接跳过，
    // 不能因为找不到槽位就判定失败并中止整条预约。
    const hasEntry = await page.evaluate(() => {
      const root = (document.querySelector("wujie-app.wujie_iframe") || document.querySelector("wujie-app"))?.shadowRoot;
      return Boolean(root && root.querySelector(".horizon-img-wrap,.horizontal-cover-wrap,.share-cover-wrap"));
    });
    if (!hasEntry) {
      console.log("[sph][cover] 平台当前发表页未提供独立 4:3 分享封面入口，分享卡片沿用主页封面，跳过该步");
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(1000);
      return false;
    }
  }
  const read = (action) => page.evaluate(readCover, { horizontal, action });
  const before = await read();
  if (!before || !await read("open")) throw new Error(`未找到视频号${label}编辑入口`);
  const handle = await page.waitForFunction(readCover, { timeout: 12000 }, { horizontal, action: "input" });
  try {
    await handle.asElement().uploadFile(normalizedPath);
  } finally {
    await handle.dispose();
  }
  const canConfirm = (state) => state.confirmCount && state.cropReady && !state.busy;
  let stage = await waitForState(page, read, canConfirm, 24000);
  if (!stage) throw new Error(`视频号${label}自定义封面裁剪预览未就绪`);
  const completed = (state) => coverApplied(before, state, horizontal);
  for (let confirmation = 0; confirmation < 3; confirmation += 1) {
    const point = await waitForState(page, () => read("confirm"), Boolean, 5000);
    if (!point) break;
    await page.mouse.click(point.x, point.y);
    const next = await waitForState(page, read,
      (state) => completed(state) || (canConfirm(state) && coverStageChanged(stage, state)), 24000);
    if (!next) break;
    if (completed(next)) return;
    stage = next;
  }
  if (await waitForState(page, read, completed, 20000)) return;
  const observed = await read();
  const sizes = observed?.images.map((image) => image.ready ? `${image.width}×${image.height}` : "加载中");
  throw new Error(`视频号${label}未确认更新（确认按钮 ${observed?.confirmCount ?? 0}，槽位图片 ${sizes?.join("、") || "未读取"}）`);
}

function replaceField({ selector, value, plainInput }) {
  const root = document.querySelector("wujie-app.wujie_iframe")?.shadowRoot;
  const field = root?.querySelector(selector);
  if (!field || field.disabled || field.readOnly) return false;
  field.focus();
  if (plainInput) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set;
    if (!setter) return false;
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  } else {
    if (!field.isContentEditable) return false;
    const selection = root.getSelection?.() || document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(field);
    selection.removeAllRanges();
    selection.addRange(range);
    if (value && !document.execCommand("insertText", false, value)) return false;
    if (!value && field.textContent && !document.execCommand("delete")) return false;
  }
  field.blur();
  return true;
}

export async function setSphScheduledText(page, { description, shortTitle }) {
  const fields = [{ selector: descriptionSelector, value: description || "", plainInput: false }];
  if (shortTitle) fields.push({
    selector: shortTitleSelector,
    value: shortTitle.replace(/[，。、\/,;:!?'"()\[\]{}<>]/g, " "),
    plainInput: true,
  });
  const normalize = (value) => String(value ?? "").replace(/\s+/g, "").trim();
  for (const field of fields) {
    await page.waitForFunction((selector) =>
      Boolean(document.querySelector("wujie-app.wujie_iframe")?.shadowRoot?.querySelector(selector)),
    { timeout: 8000 }, field.selector);
    if (!await page.evaluate(replaceField, field)) throw new Error("视频号定时文案填写失败");
    await page.waitForTimeout(300);
    const actual = await page.evaluate(({ selector, plainInput }) => {
      const input = document.querySelector("wujie-app.wujie_iframe")?.shadowRoot?.querySelector(selector);
      return input ? (plainInput ? input.value : input.textContent) : null;
    }, field);
    if (actual == null || normalize(actual) !== normalize(field.value)) throw new Error("视频号定时文案回读不一致");
  }
}
