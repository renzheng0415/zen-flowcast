import fs from "fs";
import path from "path";
import {
  readPageUrl,
  replyPublishFailure,
  replyPublishOutcome,
} from "./publishOutcome.js";
import { normalizeCoverForUpload } from "../coverCompat.js";
import {
  isCreativeStatementNone,
  resolveXhsCreativeStatementLabel,
} from "../../../shared/creativeStatement.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  pollPageUntil,
} from "./uploadTimeouts.js";
import {
  getRandomDelayMs,
  getXhsSecondClickDelayMs,
} from "../../../shared/xhsPublishPolicy.js";
import {
  buildPlatformVideoText,
  normalizeVideoTags,
} from "../../../shared/videoMetadata.js";

/**
 * 生成 [min, max] 范围内的随机整数，用于像素偏移、步数等非时间场景。
 * 与 getRandomDelayMs 实现一致，但语义更清晰。
 */
function getRandomInt(min, max) {
  const safeMin = Number(min) || 0;
  const safeMax = Math.max(safeMin, Number(max) || safeMin);
  return Math.round(safeMin + (safeMax - safeMin) * Math.random());
}

// 小红书下拉里直接展示的支持选项；未匹配则跳过。
const XHS_SUPPORTED_STATEMENT_LABELS = new Set([
  "笔记含AI合成内容",
  "虚构演绎，仅供娱乐",
  "内容包含营销广告",
]);

async function selectXhsCreativeStatement(page, data) {
  const value = data.data && data.data.creativeStatement;
  console.log("[xhs] creativeStatement 值 =", value);
  if (isCreativeStatementNone(value)) {
    console.log("[xhs] 无标注，小红书保持不选");
    return;
  }
  const label = resolveXhsCreativeStatementLabel(value);
  if (!XHS_SUPPORTED_STATEMENT_LABELS.has(label)) {
    console.warn(`[xhs] 当前声明值 "${value}" 在小红书没有对应选项，跳过`);
    return;
  }
  console.log("[xhs] 准备选择内容类型声明:", label);

  // 1. 找到「添加内容类型声明」对应的 .d-select 触发器，给它打临时 id 让 page.click 命中
  //    （小红书的 d-select 实际监听 mousedown，纯 el.click() 不会打开下拉）
  const triggerId = await page.evaluate(
    "(function(){" +
      "var ps=document.querySelectorAll('.d-select-placeholder');" +
      "for(var i=0;i<ps.length;i++){" +
      "if((ps[i].textContent||'').replace(/\\s+/g,'').trim()==='添加内容类型声明'){" +
      "var sel=ps[i].closest('.d-select')||ps[i].parentElement;" +
      "if(!sel)return '';" +
      "var id='__xhs_stmt_'+Date.now();" +
      "sel.setAttribute('id',id);" +
      "return id;" +
      "}" +
      "}" +
      "return '';" +
      "})()"
  );
  if (!triggerId) {
    console.warn("未找到小红书「添加内容类型声明」入口，跳过");
    return;
  }
  try {
    await page.click("#" + triggerId, { delay: 80 });
    console.log("[xhs] 已 page.click 打开内容类型声明下拉");
  } catch (e) {
    console.warn(
      "[xhs] page.click 失败，尝试 DOM 派发 mousedown:",
      e?.message || e
    );
    await page.evaluate(
      "(function(id){" +
        "var el=document.getElementById(id);" +
        "if(!el)return;" +
        "var r=el.getBoundingClientRect();" +
        "var o={bubbles:true,cancelable:true,view:window,clientX:r.left+r.width/2,clientY:r.top+r.height/2,button:0};" +
        "el.dispatchEvent(new MouseEvent('mousedown',o));" +
        "el.dispatchEvent(new MouseEvent('mouseup',o));" +
        "el.dispatchEvent(new MouseEvent('click',o));" +
        "})(" +
        JSON.stringify(triggerId) +
        ")"
    );
  }

  // 2. 等下拉项渲染（字符串 evaluate，避开 babel 转译）
  try {
    await page.waitForFunction(
      "(function(){" +
        "var ns=document.querySelectorAll('.d-options-wrapper .d-option-name');" +
        "for(var i=0;i<ns.length;i++){" +
        "if((ns[i].textContent||'').replace(/\\s+/g,'').trim()===" +
        JSON.stringify(label.replace(/\s+/g, "").trim()) +
        ")return true;" +
        "}" +
        "return false;" +
        "})()",
      { timeout: WAIT_SELECTOR_APPEAR_MS }
    );
  } catch (e) {
    console.warn("小红书声明下拉项未出现:", e?.message || e);
    return;
  }

  // 3. 找目标行对应的 handler：.d-options 里 handler 和 content 是兄弟 grid-item，
  //    用 style="grid-area: N / x / ..." 里的行号 N 对齐。打临时 id 后用 page.click 真鼠标事件。
  const optId = await page.evaluate(
    "(function(){" +
      "var target=" +
      JSON.stringify(label.replace(/\s+/g, "").trim()) +
      ";" +
      "var items=document.querySelectorAll('.d-options-wrapper .d-option-name');" +
      "for(var i=0;i<items.length;i++){" +
      "var t=(items[i].textContent||'').replace(/\\s+/g,'').trim();" +
      "if(t!==target)continue;" +
      "var row=items[i].closest('.d-grid-item');" +
      "if(!row)return '';" +
      // 解析 grid-area 起始行号
      "var ga=row.getAttribute('style')||'';" +
      "var m=ga.match(/grid-area:\\s*(\\d+)/);" +
      "var rowNum=m?m[1]:'';" +
      "var handler=null;" +
      "if(rowNum&&row.parentElement){" +
      "var sibs=row.parentElement.querySelectorAll('.d-grid-item');" +
      "for(var s=0;s<sibs.length;s++){" +
      "var sga=sibs[s].getAttribute('style')||'';" +
      "var sm=sga.match(/grid-area:\\s*(\\d+)/);" +
      "if(sm&&sm[1]===rowNum){" +
      "var h=sibs[s].querySelector('.d-option-handler');" +
      "if(h){handler=h;break;}" +
      "}" +
      "}" +
      "}" +
      // 兜底：找不到对应行的 handler 就退到 content 行容器
      "if(!handler)handler=items[i].closest('.d-option')||row;" +
      "var id='__xhs_opt_'+Date.now();" +
      "handler.setAttribute('id',id);" +
      "return id;" +
      "}" +
      "return '';" +
      "})()"
  );
  if (!optId) {
    console.warn("未找到小红书声明选项: " + label);
    return;
  }
  try {
    await page.click("#" + optId, { delay: 80 });
  } catch (e) {
    console.warn("[xhs] 点击选项 page.click 失败，DOM 派发:", e?.message || e);
    await page.evaluate(
      "(function(id){" +
        "var el=document.getElementById(id);" +
        "if(!el)return;" +
        "var r=el.getBoundingClientRect();" +
        "var o={bubbles:true,cancelable:true,view:window,clientX:r.left+r.width/2,clientY:r.top+r.height/2,button:0};" +
        "el.dispatchEvent(new MouseEvent('mousedown',o));" +
        "el.dispatchEvent(new MouseEvent('mouseup',o));" +
        "el.dispatchEvent(new MouseEvent('click',o));" +
        "})(" +
        JSON.stringify(optId) +
        ")"
    );
  }
  await page.waitForTimeout(400);

  // 4. 验证：只看声明 select 自己的 placeholder/description（按 triggerId 限定范围），
  //    避免把页面其它 .d-select-placeholder（如"添加地点"）当成结果。
  const selectedNow = await page.evaluate(
    "(function(id){" +
      "var sel=document.getElementById(id);" +
      "if(!sel)return '';" +
      "var d=sel.querySelector('.d-select-description');" +
      "var dt=d?(d.textContent||'').replace(/\\s+/g,'').trim():'';" +
      "if(dt)return dt;" +
      "var p=sel.querySelector('.d-select-placeholder');" +
      "var pt=p?(p.textContent||'').replace(/\\s+/g,'').trim():'';" +
      "if(pt&&pt!=='添加内容类型声明')return pt;" +
      "return '';" +
      "})(" +
      JSON.stringify(triggerId) +
      ")"
  );
  if (selectedNow) {
    console.log(
      "[xhs] 已选择内容类型声明: " + label + "（页面显示=" + selectedNow + "）"
    );
  } else {
    console.warn(
      "[xhs] 点了选项但未观察到 placeholder 被替换，可能没真正选中: " + label
    );
  }
}

async function clickElementById(page, elementId, label = "") {
  // 优先用 scrollIntoView + boundingBox + page.mouse.click，避免 Electron 24 下
  // page.click 在 fixed 弹窗（如封面编辑器）里偶发卡死在 scrollIntoViewIfNeeded。
  if (page.mouse && typeof page.mouse.click === "function") {
    try {
      const rect = await page.evaluate(
        "(function(id){" +
          "var el=document.getElementById(id);" +
          "if(!el)return null;" +
          "el.scrollIntoView({block:'center',inline:'center'});" +
          "var r=el.getBoundingClientRect();" +
          "return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height};" +
          "})(" +
          JSON.stringify(elementId) +
          ")"
      );
      if (rect && rect.w > 0 && rect.h > 0) {
        if (typeof page.mouse.move === "function") {
          await page.mouse.move(rect.x, rect.y, { steps: 3 });
        }
        await page.mouse.click(rect.x, rect.y, { delay: 60 });
        return;
      }
    } catch (e) {
      console.warn(
        `[xhs] page.mouse.click ${label || elementId} 失败，改用 page.click/DOM 事件:`,
        e?.message || e
      );
    }
  }
  try {
    if (typeof page.click === "function") {
      await page.click("#" + elementId, { delay: 80 });
      return;
    }
  } catch (e) {
    console.warn(
      `[xhs] page.click ${label || elementId} 失败，改用 DOM 鼠标事件:`,
      e?.message || e
    );
  }
  await page.evaluate(
    "(function(id){" +
      "var el=document.getElementById(id);" +
      "if(!el)return;" +
      "el.scrollIntoView({block:'center',inline:'center'});" +
      "var r=el.getBoundingClientRect();" +
      "var o={bubbles:true,cancelable:true,view:window,clientX:r.left+r.width/2,clientY:r.top+r.height/2,button:0};" +
      "el.dispatchEvent(new MouseEvent('mousedown',o));" +
      "el.dispatchEvent(new MouseEvent('mouseup',o));" +
      "el.dispatchEvent(new MouseEvent('click',o));" +
      "})(" +
      JSON.stringify(elementId) +
      ")"
  );
}

async function dismissXhsCoverTooltip(page) {
  try {
    await page.evaluate(
      "(function(){" +
        "var els=document.querySelectorAll('button,span,div');" +
        "for(var i=0;i<els.length;i++){" +
        "var t=(els[i].textContent||'').replace(/\\s+/g,'').trim();" +
        "if(t==='我知道了'){var r=els[i].getBoundingClientRect();if(r.width>0&&r.height>0){els[i].click();return true;}}" +
        "}" +
        "return false;" +
        "})()"
    );
  } catch (_) {}
}

export async function closeCheckedXhsPkCoverSwitch(page) {
  const switchInfo = await page.evaluate(
    "(function(){" +
      "var input=document.querySelector('.pk-cover-panel input[type=\"checkbox\"], .pk-cover-title-wrapper input[type=\"checkbox\"]');" +
      "if(!input||!input.checked)return null;" +
      "var ts=Date.now();" +
      "var inId='__xhs_pk_in_'+ts;" +
      "input.setAttribute('id',inId);" +
      "var sw=input.closest('.d-switch')||input;" +
      "var clickId='__xhs_pk_sw_'+ts;" +
      "sw.setAttribute('id',clickId);" +
      "return {inId:inId,clickId:clickId};" +
      "})()"
  );
  if (!switchInfo) {
    console.log("[xhs] PK封面开关未开启，无需关闭");
    return false;
  }

  await clickElementById(page, switchInfo.clickId, "PK封面开关");
  await page.waitForTimeout(300);

  const stillChecked = await page.evaluate(
    "(function(id){" +
      "var input=document.getElementById(id);" +
      "return !!(input&&input.checked);" +
      "})(" +
      JSON.stringify(switchInfo.inId) +
      ")"
  );
  if (stillChecked) {
    console.warn("[xhs] 已点击PK封面开关，但页面仍显示开启");
  } else {
    console.log("[xhs] 已关闭PK封面开关");
  }
  return !stillChecked;
}

export async function uploadXhsCustomCover(page, coverPath) {
  if (!coverPath) return false;
  const resolvedInput = path.resolve(coverPath);
  if (!fs.existsSync(resolvedInput)) {
    throw new Error(`小红书封面文件不存在: ${resolvedInput}`);
  }
  const normalizedCover = await normalizeCoverForUpload(resolvedInput);
  await dismissXhsCoverTooltip(page);

  // 等封面预览区就绪（出现默认抽帧图 background-image）
  await pollPageUntil(
    page,
    "(function(){" +
      "var box=document.querySelector('.default--ai-cover-layout')||document.querySelector('.cover-plugin-preview .default');" +
      "if(!box)return false;" +
      "var r=box.getBoundingClientRect();" +
      "if(r.width<=0||r.height<=0)return false;" +
      "var bg=getComputedStyle(box).backgroundImage||'';" +
      "return bg.indexOf('url(')!==-1;" +
      "})()",
    WAIT_SELECTOR_APPEAR_MS
  );

  const coverMeta = await page.evaluate(
    "(function(){" +
      "var box=document.querySelector('.default--ai-cover-layout')||document.querySelector('.cover-plugin-preview .default');" +
      "if(!box)return null;" +
      "box.scrollIntoView({block:'center',inline:'center'});" +
      "var r=box.getBoundingClientRect();" +
      "return {bg:getComputedStyle(box).backgroundImage||'',x:r.left+r.width/2,y:r.top+r.height/2};" +
      "})()"
  );
  if (!coverMeta) {
    throw new Error("未找到小红书封面预览容器");
  }
  const bgBefore = coverMeta.bg;

  // 鼠标移入封面区域，触发 hover 浮层「编辑封面」显示
  if (page.mouse && typeof page.mouse.move === "function") {
    await page.mouse.move(coverMeta.x, coverMeta.y, { steps: 4 });
  }
  await page.waitForTimeout(500);

  const entryBox = await page.evaluate(
    "(function(){" +
      "var el=document.querySelector('.cover-edit-entry');" +
      "if(!el)return null;" +
      "var r=el.getBoundingClientRect();" +
      "if(r.width<=0||r.height<=0)return null;" +
      "return {x:r.left+r.width/2,y:r.top+r.height/2};" +
      "})()"
  );
  if (entryBox && page.mouse && typeof page.mouse.click === "function") {
    await page.mouse.click(entryBox.x, entryBox.y, { delay: 60 });
  } else {
    await page.evaluate(
      "(function(){" +
        "var el=document.querySelector('.cover-edit-entry')||document.querySelector('.default--ai-cover-layout');" +
        "if(el)el.click();" +
        "})()"
    );
  }

  // 等封面弹窗与图片上传 file input 出现
  const coverInputSelector =
    ".cover-modal input[type='file'][accept*='image'], .main-cover-editor-modal input[type='file'][accept*='image'], .upload-btn input[type='file'][accept*='image']";
  await page.waitForSelector(coverInputSelector, {
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });
  const coverInput = await page.$(coverInputSelector);
  if (!coverInput) {
    throw new Error("未找到小红书自定义封面上传 input");
  }
  await coverInput.uploadFile(path.resolve(normalizedCover));
  console.log("[xhs] 已注入自定义封面文件:", normalizedCover);

  // 等待封面上传缩略图出现及「完成」按钮可用
  try {
    await pollPageUntil(
      page,
      "(function(){" +
        "var modal=document.querySelector('.cover-modal, .main-cover-editor-modal');" +
        "if(!modal)return false;" +
        "var hasThumb=!!modal.querySelector('.uploaded-thumbnail');" +
        "var btns=modal.querySelectorAll('button');" +
        "var okReady=false;" +
        "for(var i=0;i<btns.length;i++){" +
        "var t=(btns[i].textContent||'').replace(/\\s+/g,'').trim();" +
        "if((t==='完成'||t==='确定')&&!btns[i].disabled){okReady=true;break;}" +
        "}" +
        "return hasThumb&&okReady;" +
        "})()",
      15 * 1000
    );
  } catch (_) {
    await page.waitForTimeout(2500);
  }
  await page.waitForTimeout(1000);

  const confirmBtnId = await page.evaluate(
    "(function(){" +
      "var modal=document.querySelector('.cover-modal, .main-cover-editor-modal');" +
      "if(!modal)return '';" +
      "var btns=modal.querySelectorAll('button');" +
      "for(var i=0;i<btns.length;i++){" +
      "var t=(btns[i].textContent||'').replace(/\\s+/g,'').trim();" +
      "if((t==='完成'||t==='确定')&&!btns[i].disabled){" +
      "var id='__xhs_cover_ok_'+Date.now();" +
      "btns[i].setAttribute('id',id);" +
      "return id;" +
      "}" +
      "}" +
      "return '';" +
      "})()"
  );
  if (!confirmBtnId) {
    throw new Error("小红书封面弹窗中未找到可用的「完成」按钮");
  }
  await clickElementById(page, confirmBtnId, "封面完成按钮");

  // 确认弹窗关闭且封面预览区背景图发生变化
  try {
    await pollPageUntil(
      page,
      "(function(prevBg){" +
        "var modal=document.querySelector('.cover-modal, .main-cover-editor-modal');" +
        "if(modal&&modal.getBoundingClientRect().width>100)return false;" +
        "var box=document.querySelector('.default--ai-cover-layout')||document.querySelector('.cover-plugin-preview .default');" +
        "if(!box)return false;" +
        "var cur=getComputedStyle(box).backgroundImage||'';" +
        "return cur.indexOf('url(')!==-1&&cur!==prevBg;" +
        "})(" +
        JSON.stringify(bgBefore) +
        ")",
      20 * 1000
    );
  } catch (_) {
    throw new Error("小红书自定义封面确认后预览图未更新，已中止发布");
  }
  console.log("[xhs] 自定义封面已上传并确认生效");
  await page.waitForTimeout(1500);
  return true;
}

export async function selectXhsMinitool(page, minitoolName) {
  const target = String(minitoolName || "").trim();
  if (!target) return false;
  console.log("[xhs] 准备挂载小工具:", target);

  const triggerId = await page.evaluate(
    "(function(){" +
      "var sel=document.querySelector('.apps-card-select .d-select')||document.querySelector('.apps-card-wrapper .d-select');" +
      "if(!sel)return '';" +
      "sel.scrollIntoView({block:'center',inline:'center'});" +
      "var id='__xhs_minitool_trigger_'+Date.now();" +
      "sel.setAttribute('id',id);" +
      "return id;" +
      "})()"
  );
  if (!triggerId) {
    throw new Error("小红书发布页未找到「添加小工具」入口");
  }

  await clickElementById(page, triggerId, "添加小工具下拉");
  await page.waitForTimeout(1000);

  const findAndMarkOption = async () =>
    page.evaluate(
      "(function(query){" +
        "var norm=function(s){return String(s||'').replace(/\\s+/g,'').trim();};" +
        "var q=norm(query);" +
        "var wrappers=document.querySelectorAll('.d-options-wrapper');" +
        "var exactEl=null, fuzzyEl=null;" +
        "for(var w=0;w<wrappers.length;w++){" +
        "var wr=wrappers[w].getBoundingClientRect();" +
        "if(wr.width<=0||wr.height<=0)continue;" +
        "var items=wrappers[w].querySelectorAll('.d-grid-item');" +
        "for(var i=0;i<items.length;i++){" +
        "var item=items[i];" +
        "var info=item.querySelector('.apps-info');" +
        "if(!info)continue;" +
        "var titleEl=info.firstElementChild;" +
        "var titleText=norm(titleEl?titleEl.textContent:info.textContent);" +
        "var fullText=norm(info.textContent);" +
        "if(titleText===q){exactEl=item;break;}" +
        "if(!fuzzyEl&&fullText.indexOf(q)!==-1){fuzzyEl=item;}" +
        "}" +
        "if(exactEl)break;" +
        "}" +
        "var hit=exactEl||fuzzyEl;" +
        "if(!hit)return '';" +
        "hit.scrollIntoView({block:'center',inline:'center'});" +
        "var id='__xhs_minitool_opt_'+Date.now();" +
        "hit.setAttribute('id',id);" +
        "return id;" +
        "})(" +
        JSON.stringify(target) +
        ")"
    );

  let optId = "";
  try {
    await pollPageUntil(
      page,
      "(function(){" +
        "var ws=document.querySelectorAll('.d-options-wrapper');" +
        "for(var i=0;i<ws.length;i++){" +
        "var r=ws[i].getBoundingClientRect();" +
        "if(r.width>0&&r.height>20&&ws[i].querySelector('.apps-info'))return true;" +
        "}" +
        "return false;" +
        "})()",
      8000
    );
    optId = await findAndMarkOption();
  } catch (_) {
    optId = "";
  }

  // 列表中未直接展示时尝试在下拉搜索框输入名称过滤
  if (!optId) {
    const typed = await page.evaluate(
      "(function(){" +
        "var inp=document.querySelector('.apps-card-select input');" +
        "if(!inp)return false;" +
        "inp.focus();" +
        "return true;" +
        "})()"
    );
    if (typed && page.keyboard && typeof page.keyboard.type === "function") {
      await page.keyboard.type(target, { delay: 60 });
      await page.waitForTimeout(2000);
      optId = await findAndMarkOption();
    }
  }

  if (!optId) {
    throw new Error(`小红书「添加小工具」列表中未找到「${target}」`);
  }

  await clickElementById(page, optId, `小工具选项 ${target}`);
  await page.waitForTimeout(800);

  const selectedText = await page.evaluate(
    "(function(){" +
      "var wrap=document.querySelector('.apps-card-wrapper');" +
      "if(!wrap)return '';" +
      "return (wrap.innerText||wrap.textContent||'').replace(/\\s+/g,' ').trim();" +
      "})()"
  );
  if (!selectedText || selectedText === "添加小工具" || selectedText.indexOf(target) === -1) {
    throw new Error(
      `小红书小工具「${target}」回读校验失败（当前显示：${selectedText || "空"}）`
    );
  }
  console.log("[xhs] 已挂载小工具并回读确认:", selectedText);
  return true;
}

export async function detectXhsVerificationGate(page) {
  try {
    return await page.evaluate(
      "(function(){" +
        "var text=(document.body&&(document.body.innerText||document.body.textContent))||'';" +
        "var hit=text.match(/扫码验证身份|扫码验证|安全验证|身份验证|滑块验证|短信验证/);" +
        "if(!hit)return '';" +
        "var modals=document.querySelectorAll('.d-modal,[role=\"dialog\"],[class*=\"verify\" i],[class*=\"captcha\" i],[class*=\"qrcode\" i]');" +
        "for(var i=0;i<modals.length;i++){" +
        "var r=modals[i].getBoundingClientRect();" +
        "if(r.width>120&&r.height>120){" +
        "var mt=(modals[i].innerText||modals[i].textContent||'');" +
        "var mh=mt.match(/扫码验证身份|扫码验证|安全验证|身份验证|滑块验证|短信验证/);" +
        "if(mh)return mh[0];" +
        "}" +
        "}" +
        "return text.indexOf('二维码1分钟失效')!==-1?'扫码验证':'';" +
        "})()"
    );
  } catch (_) {
    return "";
  }
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export async function readXhsScheduleState(page) {
  return page.evaluate(
    "(function(){" +
      "var wrap=document.querySelector('.post-time-wrapper');" +
      "var cb=wrap?wrap.querySelector('input[type=\"checkbox\"]'):null;" +
      "var inp=wrap?wrap.querySelector('.d-datepicker input.d-text'):null;" +
      "var pop=document.querySelector('.post-time-date-picker-popover-class');" +
      "var pubBtn=document.querySelector('xhs-publish-btn');" +
      "return {" +
      "  checked:!!(cb&&cb.checked)," +
      "  value:inp?String(inp.value||'').trim():''," +
      "  popoverVisible:!!(pop&&pop.getBoundingClientRect().height>0)," +
      "  submitText:pubBtn?String(pubBtn.getAttribute('submit-text')||''):''" +
      "};" +
      "})()"
  );
}

export async function setXhsSchedule(page, schedule) {
  if (!schedule || !schedule.formatted) return false;
  console.log("[xhs] 准备设置小红书平台定时发布:", schedule.formatted);

  await page.waitForSelector(".post-time-wrapper", {
    timeout: WAIT_SELECTOR_APPEAR_MS,
  });

  // 1. 开启定时发布开关（未开时点击 .d-switch）
  const initialState = await readXhsScheduleState(page);
  if (!initialState.checked) {
    const swId = await page.evaluate(
      "(function(){" +
        "var sw=document.querySelector('.post-time-wrapper .d-switch');" +
        "if(!sw)return '';" +
        "sw.scrollIntoView({block:'center',inline:'center'});" +
        "var id='__xhs_sched_sw_'+Date.now();" +
        "sw.setAttribute('id',id);" +
        "return id;" +
        "})()"
    );
    if (!swId) throw new Error("未找到小红书「定时发布」开关");
    await clickElementById(page, swId, "定时发布开关");
    await pollPageUntil(
      page,
      "(function(){" +
        "var cb=document.querySelector('.post-time-wrapper input[type=\"checkbox\"]');" +
        "var inp=document.querySelector('.post-time-wrapper .d-datepicker input.d-text');" +
        "return !!(cb&&cb.checked&&inp);" +
        "})()",
      10000
    );
    await page.waitForTimeout(500);
  }

  // 2. 打开日期时间选择弹层（禁止直接清空输入框，否则组件会自动关闭定时开关）
  const pickerId = await page.evaluate(
    "(function(){" +
      "var el=document.querySelector('.post-time-wrapper .d-datepicker');" +
      "if(!el)return '';" +
      "el.scrollIntoView({block:'center',inline:'center'});" +
      "var id='__xhs_sched_picker_'+Date.now();" +
      "el.setAttribute('id',id);" +
      "return id;" +
      "})()"
  );
  if (!pickerId) throw new Error("未找到小红书定时发布日期选择框");
  await clickElementById(page, pickerId, "定时发布日期选择框");

  await pollPageUntil(
    page,
    "(function(){" +
      "var pop=document.querySelector('.post-time-date-picker-popover-class');" +
      "return !!(pop&&pop.getBoundingClientRect().height>50);" +
      "})()",
    10000
  );
  await page.waitForTimeout(400);

  // 3. 对齐日历年月（最多翻 12 次）
  const targetYm = schedule.year * 12 + schedule.month;
  for (let step = 0; step < 12; step++) {
    const headerYm = await page.evaluate(
      "(function(){" +
        "var h=document.querySelector('.post-time-date-picker-popover-class .d-datepicker-header');" +
        "if(!h)return null;" +
        "var m=(h.innerText||h.textContent||'').match(/(\\d{4})\\s*年\\s*(\\d{1,2})\\s*月/);" +
        "if(!m)return null;" +
        "return {year:Number(m[1]),month:Number(m[2])};" +
        "})()"
    );
    if (!headerYm) break;
    const curYm = headerYm.year * 12 + headerYm.month;
    if (curYm === targetYm) break;
    const iconIdx = curYm < targetYm ? 4 : 1;
    const navId = await page.evaluate(
      "(function(idx){" +
        "var icons=document.querySelectorAll('.post-time-date-picker-popover-class .d-datepicker-header .d-clickable');" +
        "var el=icons[idx];" +
        "if(!el)return '';" +
        "var id='__xhs_sched_nav_'+Date.now();" +
        "el.setAttribute('id',id);" +
        "return id;" +
        "})(" +
        iconIdx +
        ")"
    );
    if (!navId) break;
    await clickElementById(page, navId, "日历翻月按钮");
    await page.waitForTimeout(300);
  }

  // 4. 点选目标日期（排除 disabled 与跨月 placeholder）
  const dayId = await page.evaluate(
    "(function(dayStr){" +
      "var pop=document.querySelector('.post-time-date-picker-popover-class');" +
      "if(!pop)return '';" +
      "var cells=pop.querySelectorAll('.d-datepicker-cell:not(.disabled)');" +
      "var hit=null;" +
      "for(var i=0;i<cells.length;i++){" +
      "var t=(cells[i].textContent||'').trim();" +
      "if(t!==dayStr)continue;" +
      "if(String(cells[i].className||'').indexOf('color-text-placeholder')===-1){hit=cells[i];break;}" +
      "if(!hit)hit=cells[i];" +
      "}" +
      "if(!hit)return '';" +
      "var id='__xhs_sched_day_'+Date.now();" +
      "hit.setAttribute('id',id);" +
      "return id;" +
      "})(" +
      JSON.stringify(String(schedule.day)) +
      ")"
  );
  if (!dayId) {
    throw new Error(`小红书定时日历中无法选择日期 ${schedule.year}-${pad2(schedule.month)}-${pad2(schedule.day)}`);
  }
  await clickElementById(page, dayId, `日历日期 ${schedule.day}`);
  await page.waitForTimeout(400);

  // 5. 点选小时
  const hourStr = pad2(schedule.hour);
  const hourId = await page.evaluate(
    "(function(hStr){" +
      "var pop=document.querySelector('.post-time-date-picker-popover-class');" +
      "var bars=pop?pop.querySelectorAll('.d-timepicker-timebar'):[];" +
      "if(bars.length<2)return '';" +
      "var items=bars[0].querySelectorAll('.d-timepicker-time');" +
      "for(var i=0;i<items.length;i++){" +
      "if(String(items[i].className||'').indexOf('disabled')!==-1)continue;" +
      "var digits=(items[i].textContent||'').replace(/[^0-9]/g,'');" +
      "if(digits===hStr){" +
      "items[i].scrollIntoView({block:'center'});" +
      "var id='__xhs_sched_hr_'+Date.now();" +
      "items[i].setAttribute('id',id);" +
      "return id;" +
      "}" +
      "}" +
      "return '';" +
      "})(" +
      JSON.stringify(hourStr) +
      ")"
  );
  if (!hourId) {
    throw new Error(`小红书定时选择器中无法选择小时 ${hourStr}`);
  }
  await clickElementById(page, hourId, `小时 ${hourStr}`);
  await page.waitForTimeout(400);

  // 6. 点选分钟
  const minStr = pad2(schedule.minute);
  const minId = await page.evaluate(
    "(function(mStr){" +
      "var pop=document.querySelector('.post-time-date-picker-popover-class');" +
      "var bars=pop?pop.querySelectorAll('.d-timepicker-timebar'):[];" +
      "if(bars.length<2)return '';" +
      "var items=bars[1].querySelectorAll('.d-timepicker-time');" +
      "for(var i=0;i<items.length;i++){" +
      "if(String(items[i].className||'').indexOf('disabled')!==-1)continue;" +
      "var digits=(items[i].textContent||'').replace(/[^0-9]/g,'');" +
      "if(digits===mStr){" +
      "items[i].scrollIntoView({block:'center'});" +
      "var id='__xhs_sched_min_'+Date.now();" +
      "items[i].setAttribute('id',id);" +
      "return id;" +
      "}" +
      "}" +
      "return '';" +
      "})(" +
      JSON.stringify(minStr) +
      ")"
  );
  if (!minId) {
    throw new Error(`小红书定时选择器中无法选择分钟 ${minStr}`);
  }
  await clickElementById(page, minId, `分钟 ${minStr}`);
  await page.waitForTimeout(400);

  // 7. 收起日期弹层（点标题框，避免点到「更多设置」折叠头或定时开关）
  const neutralId = await page.evaluate(
    "(function(){" +
      "var el=document.querySelector('.publish-page-content-base .edit-container .d-input input.d-text');" +
      "if(!el)return '';" +
      "var id='__xhs_sched_blur_'+Date.now();" +
      "el.setAttribute('id',id);" +
      "return id;" +
      "})()"
  );
  if (neutralId) {
    await clickElementById(page, neutralId, "收起日期弹层");
  }
  await page.waitForTimeout(600);

  // 8. 严格回读确认
  const state = await readXhsScheduleState(page);
  if (
    !state.checked ||
    (state.value !== schedule.formatted && state.value !== `${schedule.formatted}:00`) ||
    state.popoverVisible ||
    (state.submitText && state.submitText !== "定时发布")
  ) {
    throw new Error(
      `小红书定时发布回读不一致（期望 ${schedule.formatted}，实际 checked=${state.checked}, value="${state.value}", popoverVisible=${state.popoverVisible}, submitText="${state.submitText}"）`
    );
  }
  console.log("[xhs] 平台定时发布已设置并回读确认:", JSON.stringify(state));
  return true;
}

function xhsTypeDelay() {
  return getRandomDelayMs(80, 180);
}

async function waitXhs(page, min = 1500, max = 4000) {
  await page.waitForTimeout(getRandomDelayMs(min, max));
}

export default async function (page, data, window, event) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  console.log("小红书上传开始:", data);

  try {
    const uploadSelector = "input.upload-input[type='file']";
    await page.waitForSelector(uploadSelector, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const uploadInput = await page.$(uploadSelector);
    if (!uploadInput) throw new Error("未找到上传 input");
    await uploadInput.uploadFile(path.resolve(data.filePath));
  } catch (err) {
    console.error("❌ 小红书文件上传失败:", err);
    // 文件上传是流程起点，失败必须重试，把异常抛给 puppeteerFile 的 actionCheckTimer
    throw new Error(`小红书文件上传失败：${err?.message || err}`);
  }

  try {
    const text = buildPlatformVideoText("小红书", data.data);
    const titleSelector =
      ".publish-page-content-base .edit-container .d-input input.d-text";
    await page.waitForSelector(titleSelector, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const titleInput = await page.$(titleSelector);
    if (!titleInput) throw new Error("未找到标题输入框");
    const rawTitle = text.title;
    const titleText = rawTitle.slice(0, 20);
    if (rawTitle.length > 20) {
      console.warn(
        `[xhs] ⚠️ 标题共${rawTitle.length}字，超过20字限制，已截断为: "${titleText}"`
      );
    }
    await titleInput.click({ clickCount: 3 });
    await page.keyboard.press("Backspace");
    if (titleText) {
      await page.type(titleSelector, titleText, { delay: xhsTypeDelay() });
    }
  } catch (err) {
    console.error("❌ 小红书标题填写失败:", err);
    // 标题也是必填，挂了直接抛触发重试
    throw new Error(`小红书标题填写失败：${err?.message || err}`);
  }

  await waitXhs(page);

  // 正文/标签：用 keyboard.type + 字符串形式的 page.evaluate（避免 webpack 转译炸 "n is not defined"）
  try {
    const editorSelector = ".tiptap.ProseMirror";
    await page.waitForSelector(editorSelector, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    const editor = await page.$(editorSelector);
    if (!editor) throw new Error("未找到正文编辑器");

    const descText = String(data.data?.description || "").trim();
    const tags = normalizeVideoTags(data.data?.tags);

    // 聚焦编辑器（先 puppeteer click 定位 caret，再字符串 evaluate 调 .focus() 双保险）
    await editor.click({ clickCount: 2 });
    await waitXhs(page, 1500, 2500);
    // 注意：page.evaluate 传字符串而不是函数，webpack/babel 不会去转译它，避免 "n is not defined"
    await page.evaluate(
      "(function(){var el=document.querySelector(" +
        JSON.stringify(editorSelector) +
        ");if(el)el.focus();})()"
    );
    await waitXhs(page, 1500, 2500);
    // 清掉旧内容再输入：小红书简介为「正文+#标签」拼接，同分区恢复草稿 / 重试残留
    // 时不清空会把新正文追加成双份。与快手适配器同一套 selectAllChildren + delete。
    await page.evaluate(
      "(function(){var el=document.querySelector(" +
        JSON.stringify(editorSelector) +
        ");if(!el)return;el.focus();var s=window.getSelection();if(s&&s.selectAllChildren){s.selectAllChildren(el);if(document.execCommand)document.execCommand('delete');}})()"
    );
    await waitXhs(page, 1500, 2500);

    // 输入正文描述
    if (descText) {
      await page.keyboard.type(descText, { delay: xhsTypeDelay() });
      await waitXhs(page);
      // 校验是否真的写进去了；没有则 fallback 用 execCommand insertText
      const ok = await page.evaluate(
        "(function(){var el=document.querySelector(" +
          JSON.stringify(editorSelector) +
          ");return !!(el && (el.textContent||'').trim());})()"
      );
      if (!ok) {
        console.warn("[xhs] keyboard.type 未写入正文，尝试 execCommand 兜底");
        await page.evaluate(
          "(function(){var el=document.querySelector(" +
            JSON.stringify(editorSelector) +
            ");if(!el)return;el.focus();document.execCommand('insertText',false," +
            JSON.stringify(descText) +
            ");})()"
        );
        await waitXhs(page, 1500, 2500);
      }
    }

    // 输入标签：每个 #xxx 后 Enter 选中候选弹窗第一项
    if (tags.length) {
      if (descText) {
        await page.keyboard.press("Enter");
        await waitXhs(page);
      }
      for (let i = 0; i < tags.length; i++) {
        const tag = tags[i];
        await page.keyboard.type("#" + tag, { delay: xhsTypeDelay() });
        await waitXhs(page); // 等小红书话题候选弹窗
        await page.keyboard.press("Enter"); // 选候选第一条 → 变成话题胶囊
        await waitXhs(page, 1500, 3000);
        if (i < tags.length - 1) {
          await page.keyboard.type(" ", { delay: xhsTypeDelay() });
        }
      }
    }
  } catch (err) {
    console.error("❌ 小红书正文/标签填写失败:", err);
    throw new Error(`小红书正文/标签填写失败：${err?.message || err}`);
  }

  await waitXhs(page);

  try {
    // 等视频上传完成：新版小红书在 .video-plugin-title-action 出现 "重新上传" 文案表示上传完成。
    // 老版兼容：找任何带 src 的 <video>。超时 2 分钟，到点不抛错继续。
    try {
      await pollPageUntil(
        page,
        "(function(){" +
          // 1) 新版：.video-plugin-title-action 含"重新上传"
          "var actions=document.querySelectorAll('.video-plugin-title-action');" +
          "for(var i=0;i<actions.length;i++){" +
          "var t=(actions[i].textContent||'').replace(/\\s+/g,'').trim();" +
          "if(t.indexOf('重新上传')!==-1)return true;" +
          "}" +
          // 2) 老版兜底：任何 video 元素有 src
          "var vs=document.querySelectorAll('video');" +
          "for(var j=0;j<vs.length;j++){" +
          "var s=vs[j].getAttribute('src')||vs[j].currentSrc||'';" +
          "if(String(s).trim().length>0)return true;" +
          "}" +
          "return false;" +
          "})()",
        WAIT_UPLOAD_PROCESSING_MS
      );
      console.log("[xhs] 视频上传完成（重新上传按钮已出现）");
    } catch (_) {
      console.log("[xhs] 视频上传等待超时，继续走发布流程");
    }

    // === PK封面开关：不需要 PK 封面，若页面默认开启则关闭 ===
    try {
      await closeCheckedXhsPkCoverSwitch(page);
    } catch (err) {
      console.warn("小红书PK封面开关处理未完成:", err?.message || err);
    }

    // === 自定义封面上传：显式传 coverPath 时必须成功生效，失败中止发布 ===
    const coverPath = data.data && data.data.coverPath;
    if (coverPath) {
      await uploadXhsCustomCover(page, coverPath);
      try {
        await closeCheckedXhsPkCoverSwitch(page);
      } catch (_) {}
    }

    // 选择内容类型声明（无标注 / 不支持值会跳过）
    try {
      await selectXhsCreativeStatement(page, data);
    } catch (e) {
      console.warn("小红书内容类型声明选择未完成:", e?.message || e);
    }

    // === 小工具挂载：显式传 xhsMinitool 时必须挂载并回读确认，失败中止发布 ===
    const xhsMinitool = data.publishOptions && data.publishOptions.xhsMinitool;
    if (xhsMinitool) {
      await selectXhsMinitool(page, xhsMinitool);
    }

    // === 平台原生定时发布：非草稿模式下开启定时开关并选择预约时间，回读确认 ===
    const platformSchedule = !isDraftMode ? data.platformSchedule : null;
    if (platformSchedule) {
      await setXhsSchedule(page, platformSchedule);
    }

    // 新版发布按钮在 <xhs-publish-btn> 的 closed shadow root 里，
    // 标准 DOM API 拿不到内部 button。改用鼠标坐标点击：浏览器会自然把点击事件路由进 shadow 内部。
    // 宿主元素属性: is-publish="true" is-save-draft="true" submit-text="发布"/"定时发布" save-text="暂存离开"
    // 内部布局是 .publish-page-publish-btn 横向 flex：左=暂存离开，右=发布/定时发布
    console.log("[xhs] 等 xhs-publish-btn 宿主出现...");
    let hostHandle = null;
    try {
      hostHandle = await page.waitForSelector("xhs-publish-btn", {
        visible: true,
        timeout: 30 * 1000,
      });
    } catch (e) {
      console.warn("[xhs] 未找到 xhs-publish-btn 宿主元素:", e?.message || e);
    }
    if (!hostHandle) {
      // 老版兜底：直接找 .publish-page-publish-btn 里的 button
      hostHandle = await page.$(".publish-page-publish-btn");
    }
    if (!hostHandle) throw new Error("未找到任何可点击的发布按钮容器");

    // 等按钮变成"可点击"状态：宿主的 submit-disabled / save-disabled 属性为 false
    if (!isDraftMode) {
      console.log("[xhs] 等发布按钮 enable...");
      try {
        await pollPageUntil(
          page,
          "(function(){" +
            "var h=document.querySelector('xhs-publish-btn');" +
            "if(!h)return false;" +
            "return h.getAttribute('submit-disabled')==='false';" +
            "})()",
          30 * 1000
        );
        console.log("[xhs] 发布按钮已可用");
      } catch (_) {
        console.log("[xhs] 等发布按钮 enable 超时（30s），强行点击");
      }
    }

    // 提交前再核验一次定时发布状态，严防误点成立即发布
    if (platformSchedule) {
      const preCheck = await readXhsScheduleState(page);
      if (
        !preCheck.checked ||
        (preCheck.value !== platformSchedule.formatted &&
          preCheck.value !== `${platformSchedule.formatted}:00`) ||
        preCheck.popoverVisible ||
        (preCheck.submitText && preCheck.submitText !== "定时发布")
      ) {
        throw new Error(
          `小红书定时发布提交前状态变化，已停止提交：${JSON.stringify(preCheck)}`
        );
      }
    }

    // 用 page.mouse.click 在宿主对应位置点 —— 坐标会被浏览器路由进 closed shadow 内部 button
    const box = await hostHandle.boundingBox();
    if (!box) throw new Error("发布按钮宿主无 boundingBox（未渲染或被遮挡）");
    console.log(
      "[xhs] 宿主 box=",
      JSON.stringify({ x: box.x, y: box.y, w: box.width, h: box.height })
    );
    // 基于宿主横向居中计算两个按钮的坐标（兼容不同窗口宽度）：
    // 左按钮「暂存离开」在中心左侧 ~75px，右按钮「发布/定时发布」在中心右侧 ~75px
    const jitterX = getRandomInt(-8, 8);
    const jitterY = getRandomInt(-5, 5);
    const centerX = box.width > 0 ? box.x + box.width / 2 : box.x + 375;
    const cx = centerX + (isDraftMode ? -75 : 75) + jitterX;
    const cy = box.y + (box.height > 0 ? box.height / 2 : 40) + jitterY;

    const targetText = isDraftMode
      ? "暂存离开"
      : platformSchedule
      ? "定时发布"
      : "发布";
    const urlBefore = readPageUrl(page);
    let clickedOk = false;
    let verifyGate = "";
    const verifyWaitMs = Number(data.xhsVerifyWaitMs) > 0 ? Number(data.xhsVerifyWaitMs) : 75000;
    for (let attempt = 1; attempt <= 2; attempt++) {
      // 模拟鼠标移动轨迹：先移到附近位置，再点击，避免从 (0,0) 直接跳变
      const preX = cx + getRandomInt(-20, 20);
      const preY = cy + getRandomInt(-15, 15);
      await page.mouse.move(preX, preY, { steps: getRandomInt(3, 8) });
      await page.waitForTimeout(getRandomInt(30, 80));
      await page.mouse.click(cx, cy, { delay: 80 });
      console.log(
        `[xhs] 第 ${attempt} 次点击「${targetText}」at (${Math.round(
          cx
        )},${Math.round(cy)})`
      );
      await page.waitForTimeout(2000);

      // 优先检查是否弹出小红书安全/扫码验证：一旦弹窗出现，不要盲目二次点击
      verifyGate = await detectXhsVerificationGate(page);
      if (verifyGate) {
        console.warn(
          `[xhs] ⚠️ 检测到小红书「${verifyGate}」弹窗，请在已打开窗口中使用小红书 App 扫码/完成验证（最多等待 ${Math.round(
            verifyWaitMs / 1000
          )} 秒）...`
        );
        const deadline = Date.now() + verifyWaitMs;
        while (Date.now() < deadline) {
          await page.waitForTimeout(1500);
          const stillThereNow = await page.evaluate(
            "(function(){return !!document.querySelector('xhs-publish-btn');})()"
          );
          if (!stillThereNow) {
            console.log("[xhs] 验证完成后发布按钮已消失，发布动作生效");
            clickedOk = true;
            verifyGate = "";
            break;
          }
          const gateNow = await detectXhsVerificationGate(page);
          if (!gateNow) {
            console.log("[xhs] 安全验证弹窗已关闭，检查提交状态...");
            await page.waitForTimeout(2000);
            const stillAfterClose = await page.evaluate(
              "(function(){return !!document.querySelector('xhs-publish-btn');})()"
            );
            if (!stillAfterClose) {
              clickedOk = true;
              verifyGate = "";
              break;
            }
            verifyGate = "";
            break;
          }
        }
        if (clickedOk || verifyGate) break;
      }

      // 验证成功：宿主消失/换页/属性变化
      const stillThereBeforeWait = await page.evaluate(
        "(function(){return !!document.querySelector('xhs-publish-btn');})()"
      );
      if (!stillThereBeforeWait) {
        console.log(`[xhs] xhs-publish-btn 宿主已消失，发布动作生效`);
        clickedOk = true;
        break;
      }

      if (attempt < 2) {
        const secondClickDelay = getXhsSecondClickDelayMs();
        console.log(`[xhs] 等待 ${secondClickDelay}ms 后判断是否第二次点击`);
        await page.waitForTimeout(secondClickDelay);
      } else {
        await waitXhs(page, 2500, 4500);
      }
      // 再次检查是否触发验证或已消失
      verifyGate = await detectXhsVerificationGate(page);
      if (verifyGate) break;
      const stillThere = await page.evaluate(
        "(function(){return !!document.querySelector('xhs-publish-btn');})()"
      );
      if (!stillThere) {
        console.log(`[xhs] xhs-publish-btn 宿主已消失，发布动作生效`);
        clickedOk = true;
        break;
      }
    }

    if (!clickedOk) {
      if (verifyGate) {
        throw new Error(
          `小红书发布触发「${verifyGate}」验证，等待人工完成验证超时，请使用小红书 App 扫码验证后重试`
        );
      }
      // 最后 dump 一下宿主属性，便于排查
      const attrDump = await page.evaluate(
        "(function(){" +
          "var h=document.querySelector('xhs-publish-btn');" +
          "if(!h)return 'host-gone';" +
          "var o={};for(var i=0;i<h.attributes.length;i++){o[h.attributes[i].name]=h.attributes[i].value;}return o;" +
          "})()"
      );
      console.warn("[xhs] 2 次点击后宿主仍在，属性:", JSON.stringify(attrDump));
      throw new Error(`未能成功点击「${targetText}」按钮`);
    }

    console.log(
      isDraftMode
        ? "✅ 小红书视频已保存草稿"
        : platformSchedule
        ? `✅ 小红书视频已预约定时发布 (${platformSchedule.formatted})`
        : "✅ 小红书视频上传成功"
    );
    await replyPublishOutcome({
      page,
      data,
      window,
      event,
      urlBefore,
      isDraftMode,
      successMessage: isDraftMode
        ? "保存草稿成功"
        : platformSchedule
        ? `定时发布成功 (${platformSchedule.formatted})`
        : "上传成功",
      // 草稿保存成功后用户需回到Zen FlowCast手动发布，web 窗口已无用，强制关闭；
      // 直接发布仍保留保守模式（closeWindowAfterPublish=false）让用户核对。
      closeWindowData: isDraftMode
        ? { ...data, closeWindowAfterPublish: true }
        : data,
    });
  } catch (err) {
    // 失败瞬间截图留证：小红书风控弹窗（如「操作过于频繁」）只有截图能看出来
    await replyPublishFailure({
      page,
      data,
      window,
      event,
      message: err?.message || "上传失败",
      closeWindow: data.closeWindowAfterPublish !== false,
    });
    console.error("❌ 小红书发布失败:", err);
  }
}
