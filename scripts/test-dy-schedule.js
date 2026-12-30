"use strict";

/**
 * 验证抖音平台原生预约时间选择与回读校验逻辑（setDySchedule / computeDyWheelTargetScrollTop / parseDyScheduleInputValue）：
 * 1. parseDyScheduleInputValue：合法解析 YYYY-MM-DD HH:mm[:ss]，拒绝空串/残缺值（防 Number("") === 0 误判 minute=00）
 * 2. computeDyWheelTargetScrollTop：
 *    - 正常比例（scaleY=1）命中最近有效副本
 *    - 2026-12-30 实测回归：Semi 弹层 scale 动画缩放态（scaleY=0.88 / 0.9188 / 1.0095）下仍精确算得目标 scrollTop，不偏移到 17时
 *    - 动画初期极小缩放（scaleY < 0.5）返回 null 等待布局稳定
 *    - 自定义 selector 选中线偏移 & minute=00 负偏移副本过滤
 * 3. setDySchedule 端到端 mock：
 *    - 缩放动画态下精准选中目标日期 + 18:00 并通过回读校验
 *    - 跨年跨月（2026-12 → 2027-01 与 2027-01 → 2026-12）无 aria-label 仅 chevron SVG 图标按钮正常翻月
 *    - 旧版 aria-label="Next month" 兼容
 *    - 首次滚动被组件挂载复位干扰时，有界重试 + 目标 li 点击兜底后通过回读校验
 *    - 回读始终不一致时必须报错中止（绝不放水跳过校验）
 *    - 收起弹层后最终回读不一致时必须报错中止
 */

const path = require("path");
const fs = require("fs");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");

const root = path.join(__dirname, "..");
const outDir = path.join(root, "test/.cache");
fs.mkdirSync(outDir, { recursive: true });

const dyOutfile = path.join(outDir, "dySchedule.cjs");
buildSync({
  entryPoints: [path.join(root, "src/main/services/upLoad/dy.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: dyOutfile,
  external: ["electron"],
});

const {
  parseDyScheduleInputValue,
  computeDyWheelTargetScrollTop,
  setDySchedule,
} = require(dyOutfile);

// ---------------------------------------------------------------------------
// 1. parseDyScheduleInputValue
// ---------------------------------------------------------------------------
assert.deepEqual(parseDyScheduleInputValue("2026-12-30 18:00"), {
  date: "2026-12-30",
  hour: 18,
  minute: 0,
  second: 0,
});
assert.deepEqual(parseDyScheduleInputValue("2027-01-01 09:05:30"), {
  date: "2027-01-01",
  hour: 9,
  minute: 5,
  second: 30,
});
assert.equal(parseDyScheduleInputValue("2026-12-30 "), null);
assert.equal(parseDyScheduleInputValue("2026-12-30"), null);
assert.equal(parseDyScheduleInputValue(""), null);

// ---------------------------------------------------------------------------
// 2. computeDyWheelTargetScrollTop
// ---------------------------------------------------------------------------
{
  const clientHeight = 267;
  const scrollHeight = 1860;
  const itemHeight = 36;
  const boundsTop = 321;

  const makeScaledItems = (scrollTop, scaleY, indices) =>
    indices.map((idx) => ({
      top: boundsTop + (idx * itemHeight - scrollTop) * scaleY,
      height: itemHeight * scaleY,
    }));

  // 2a) Normal scaleY = 1.0: current 13时 (scrollTop=1216.5), target 18 (idx 18 & 42) -> idx 42 at 1396.5
  const rNormal = computeDyWheelTargetScrollTop({
    scrollTop: 1216.5,
    scrollHeight,
    clientHeight,
    offsetHeight: clientHeight,
    boundsTop,
    boundsHeight: clientHeight,
    selectorTop: boundsTop + (clientHeight - itemHeight) / 2,
    selectorHeight: itemHeight,
    items: makeScaledItems(1216.5, 1.0, [18, 42]),
  });
  assert.ok(rNormal);
  assert.equal(rNormal.index, 1);
  assert.ok(Math.abs(rNormal.position - 1396.5) < 0.01, `expected 1396.5, got ${rNormal.position}`);

  // 2b) Regression: 12时 (1180.5) -> 18时 (1396.5) during Semi scale(0.88) animation!
  // Old buggy formula produced ~1354.6 (snapping to 17时=1360.5); fixed formula must produce exact 1396.5.
  const scale88 = 0.88;
  const rScaled88 = computeDyWheelTargetScrollTop({
    scrollTop: 1180.5,
    scrollHeight,
    clientHeight,
    offsetHeight: clientHeight,
    boundsTop: 257,
    boundsHeight: clientHeight * scale88,
    selectorTop: 257 + ((clientHeight - itemHeight) / 2) * scale88,
    selectorHeight: itemHeight * scale88,
    items: [18, 42].map((idx) => ({
      top: 257 + (idx * itemHeight - 1180.5) * scale88,
      height: itemHeight * scale88,
    })),
  });
  assert.ok(rScaled88);
  assert.ok(
    Math.abs(rScaled88.position - 1396.5) < 0.01,
    `scale=0.88 must still target 1396.5, got ${rScaled88.position}`
  );

  // 2c) Spring overshoot scaleY = 1.0095 (captured in live probe): 18时 (1396.5) -> 20时 (1468.5)
  const scaleOver = 1.00948948;
  const rOver = computeDyWheelTargetScrollTop({
    scrollTop: 1396.5,
    scrollHeight,
    clientHeight,
    offsetHeight: clientHeight,
    boundsTop: 227.95,
    boundsHeight: clientHeight * scaleOver,
    selectorTop: 227.95 + ((clientHeight - itemHeight) / 2) * scaleOver,
    selectorHeight: itemHeight * scaleOver,
    items: [20, 44].map((idx) => ({
      top: 227.95 + (idx * itemHeight - 1396.5) * scaleOver,
      height: itemHeight * scaleOver,
    })),
  });
  assert.ok(rOver);
  assert.ok(Math.abs(rOver.position - 1468.5) < 0.01, `overshoot expected 1468.5, got ${rOver.position}`);

  // 2d) Degenerate scale (< 0.5) returns null to wait for animation frame
  const rTiny = computeDyWheelTargetScrollTop({
    scrollTop: 1216.5,
    scrollHeight,
    clientHeight,
    offsetHeight: clientHeight,
    boundsTop: 321,
    boundsHeight: clientHeight * 0.2,
    items: [{ top: 321, height: 7.2 }],
  });
  assert.equal(rTiny, null);

  // 2e) Minute 00: idx 0 yields -115.5 (filtered out), idx 60 yields 2044.5
  const rMin0 = computeDyWheelTargetScrollTop({
    scrollTop: 2224.5,
    scrollHeight: 4452,
    clientHeight: 267,
    offsetHeight: 267,
    boundsTop: 321,
    boundsHeight: 267,
    selectorTop: 436.5,
    selectorHeight: 36,
    items: [0, 60].map((idx) => ({
      top: 321 + (idx * 36 - 2224.5),
      height: 36,
    })),
  });
  assert.ok(rMin0);
  assert.equal(rMin0.index, 1);
  assert.ok(Math.abs(rMin0.position - 2044.5) < 0.01);
}

// ---------------------------------------------------------------------------
// 3. Mocked Puppeteer page + Semi DatePicker DOM harness for setDySchedule
// ---------------------------------------------------------------------------
function pad2(n) {
  return String(n).padStart(2, "0");
}

function createFakeDouyinSchedulePage({
  initialYear = 2026,
  initialMonth = 12,
  initialDay = 30,
  initialHour = 12,
  initialMinute = 55,
  wheelScaleY = 0.88,
  useAriaLabelsForMonthNav = false,
  hourMountResetOnFirstScroll = false,
  stuckHourValue = null,
  revertInputOnClose = null,
} = {}) {
  const state = {
    radioScheduled: false,
    panelOpen: false,
    openType: "date", // "date" | "time"
    viewYear: initialYear,
    viewMonth: initialMonth,
    selectedDate: `${initialYear}-${pad2(initialMonth)}-${pad2(initialDay)}`,
    selectedHour: initialHour,
    selectedMinute: initialMinute,
    hourScrollAttempts: 0,
    hourClicks: 0,
    monthStepClicks: [],
    inputValue: `${initialYear}-${pad2(initialMonth)}-${pad2(initialDay)} ${pad2(initialHour)}:${pad2(initialMinute)}`,
  };

  const clientHeight = 267;
  const itemHeight = 36;
  const boundsTop = 321;

  const makeWheelState = (unit, count, currentVal) => {
    const scrollHeight = count * 2 * itemHeight + 132;
    const initialIdx = count + currentVal;
    const wheel = {
      unit,
      count,
      scrollTop: initialIdx * itemHeight + itemHeight / 2 - clientHeight / 2,
      scrollHeight,
      clientHeight,
      offsetHeight: clientHeight,
      items: [],
    };
    const commitFromScrollTop = () => {
      const centerIdx = Math.round((wheel.scrollTop + clientHeight / 2 - itemHeight / 2) / itemHeight);
      const val = ((centerIdx % count) + count) % count;
      if (unit === "hour") {
        if (stuckHourValue !== null) {
          state.selectedHour = stuckHourValue;
        } else if (hourMountResetOnFirstScroll && state.hourScrollAttempts === 1) {
          // Simulate Semi mount-time scrollToIndex resetting scrollTop back to initialHour
          state.selectedHour = initialHour;
          wheel.scrollTop = (count + initialHour) * itemHeight + itemHeight / 2 - clientHeight / 2;
        } else {
          state.selectedHour = val;
        }
      } else {
        state.selectedMinute = val;
      }
      state.inputValue = `${state.selectedDate} ${pad2(state.selectedHour)}:${pad2(state.selectedMinute)}`;
    };

    for (let i = 0; i < count * 2; i++) {
      const v = i % count;
      const item = {
        _idx: i,
        _val: v,
        get textContent() {
          const isSel = unit === "hour" ? state.selectedHour === v : state.selectedMinute === v;
          const suffix = isSel ? (unit === "hour" ? "时" : "分") : "";
          return `${pad2(v)}${suffix}`;
        },
        matches: () => false,
        getBoundingClientRect() {
          const scale = wheelScaleY;
          return {
            top: boundsTop + (i * itemHeight - wheel.scrollTop) * scale,
            bottom: boundsTop + ((i + 1) * itemHeight - wheel.scrollTop) * scale,
            height: itemHeight * scale,
            width: 100,
          };
        },
        click() {
          if (unit === "hour") {
            state.hourClicks += 1;
            if (stuckHourValue !== null) {
              state.selectedHour = stuckHourValue;
            } else {
              state.selectedHour = v;
              wheel.scrollTop = i * itemHeight + itemHeight / 2 - clientHeight / 2;
            }
          } else {
            state.selectedMinute = v;
            wheel.scrollTop = i * itemHeight + itemHeight / 2 - clientHeight / 2;
          }
          state.inputValue = `${state.selectedDate} ${pad2(state.selectedHour)}:${pad2(state.selectedMinute)}`;
        },
      };
      wheel.items.push(item);
    }

    wheel.scrollerNode = {
      get scrollTop() {
        return wheel.scrollTop;
      },
      set scrollTop(v) {
        wheel.scrollTop = v;
      },
      get scrollHeight() {
        return wheel.scrollHeight;
      },
      get clientHeight() {
        return wheel.clientHeight;
      },
      get offsetHeight() {
        return wheel.offsetHeight;
      },
      getBoundingClientRect() {
        return {
          top: boundsTop,
          bottom: boundsTop + clientHeight * wheelScaleY,
          height: clientHeight * wheelScaleY,
          width: 120,
        };
      },
      querySelectorAll(sel) {
        return sel === "li" ? wheel.items : [];
      },
      scrollTo({ top }) {
        if (unit === "hour") state.hourScrollAttempts += 1;
        wheel.scrollTop = top;
        commitFromScrollTop();
      },
      dispatchEvent() {
        commitFromScrollTop();
      },
    };
    return wheel;
  };

  const hourWheel = makeWheelState("hour", 24, initialHour);
  const minuteWheel = makeWheelState("minute", 60, initialMinute);

  const visibleNode = (extra = {}) => ({
    getClientRects: () => [{ width: 20, height: 20 }],
    closest: () => null,
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    ...extra,
  });

  const makeRadio = (labelText, isScheduled) =>
    visibleNode({
      textContent: labelText,
      getAttribute(attr) {
        if (attr === "data-checked") {
          return String(isScheduled ? state.radioScheduled : !state.radioScheduled);
        }
        return null;
      },
      click() {
        state.radioScheduled = isScheduled;
      },
    });

  const makeInputNode = () =>
    visibleNode({
      get value() {
        return state.inputValue;
      },
      readOnly: false,
      click() {
        state.panelOpen = true;
      },
    });

  const makeMonthButton = (dir) => {
    const isNext = dir > 0;
    const iconToken = isNext ? "chevron_right" : "chevron_left";
    const ariaName = isNext ? "Next month" : "Previous month";
    const useEl = {
      getAttribute(name) {
        return name === "xlink:href" ? `#semi-icons-${iconToken}` : null;
      },
    };
    return visibleNode({
      disabled: false,
      textContent: "",
      getAttribute(attr) {
        if (attr === "aria-label" && useAriaLabelsForMonthNav) return ariaName;
        return null;
      },
      querySelector(sel) {
        if (sel.includes(iconToken)) return { tagName: "SVG" };
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "use") return [useEl];
        return [];
      },
      click() {
        state.monthStepClicks.push(dir);
        let m = state.viewMonth + dir;
        let y = state.viewYear;
        if (m > 12) {
          m = 1;
          y += 1;
        } else if (m < 1) {
          m = 12;
          y -= 1;
        }
        state.viewYear = y;
        state.viewMonth = m;
      },
    });
  };

  const makeDayCells = () => {
    const daysInMonth = new Date(state.viewYear, state.viewMonth, 0).getDate();
    const cells = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${state.viewYear}-${pad2(state.viewMonth)}-${pad2(d)}`;
      cells.push(
        visibleNode({
          textContent: String(d),
          getAttribute(attr) {
            if (attr === "title") return iso;
            return null;
          },
          click() {
            state.selectedDate = iso;
            state.inputValue = `${state.selectedDate} ${pad2(state.selectedHour)}:${pad2(state.selectedMinute)}`;
          },
        })
      );
    }
    return cells;
  };

  const makeNavMonthNode = () =>
    visibleNode({
      get textContent() {
        return `${state.viewYear}年 ${state.viewMonth}月`;
      },
    });

  const makeNavContainer = () => {
    const prevBtn = makeMonthButton(-1);
    const nextBtn = makeMonthButton(1);
    return visibleNode({
      querySelectorAll(sel) {
        if (sel === "button") return [prevBtn, nextBtn];
        return [];
      },
    });
  };

  const makeColumnNode = (wheel) =>
    visibleNode({
      querySelector(sel) {
        if (sel.includes("-scrolllist-list-outer")) return wheel.scrollerNode;
        if (sel.includes("-scrolllist-selector")) {
          return visibleNode({
            getBoundingClientRect() {
              const top = boundsTop + ((clientHeight - itemHeight) / 2) * wheelScaleY;
              return { top, height: itemHeight * wheelScaleY, width: 120 };
            },
          });
        }
        return null;
      },
    });

  const makePanelNode = () => {
    const prevBtn = makeMonthButton(-1);
    const nextBtn = makeMonthButton(1);
    return visibleNode({
      querySelector(sel) {
        if (sel.includes("-datepicker-navigation-month")) return makeNavMonthNode();
        if (sel.includes("-datepicker-navigation")) return makeNavContainer();
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes('aria-label="Next month"')) {
          return useAriaLabelsForMonthNav ? [nextBtn] : [];
        }
        if (sel.includes('aria-label="Previous month"')) {
          return useAriaLabelsForMonthNav ? [prevBtn] : [];
        }
        if (sel.includes("datepicker-day") || sel.includes("gridcell")) {
          return state.openType === "date" ? makeDayCells() : [];
        }
        return [];
      },
    });
  };

  const fakeDocument = {
    body: {
      dispatchEvent(ev) {
        if (ev && ev.type === "mousedown") {
          state.panelOpen = false;
          if (revertInputOnClose !== null) {
            state.inputValue = revertInputOnClose;
          }
        }
      },
    },
    querySelector(sel) {
      if (sel === 'input[placeholder="日期和时间"]') return makeInputNode();
      if (sel.includes("-datepicker-navigation-month")) {
        return state.panelOpen && state.openType === "date" ? makeNavMonthNode() : null;
      }
      if (sel.includes("-list-hour") && sel.includes("selected")) {
        return { textContent: `${pad2(state.selectedHour)}时` };
      }
      if (sel.includes("-list-minute") && sel.includes("selected")) {
        return { textContent: `${pad2(state.selectedMinute)}分` };
      }
      if (sel.includes("-list-hour") && sel.includes("list-outer")) return hourWheel.scrollerNode;
      if (sel.includes("-list-minute") && sel.includes("list-outer")) return minuteWheel.scrollerNode;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'label,[role="radio"]') {
        return [makeRadio("立即发布", false), makeRadio("定时发布", true)];
      }
      if (sel === 'input[placeholder="日期和时间"]') {
        return [makeInputNode()];
      }
      if (sel.includes('[x-open-type="time"]')) {
        return state.panelOpen && state.openType === "time" ? [visibleNode()] : [];
      }
      if (sel.includes("Switch to date panel")) {
        return state.panelOpen
          ? [visibleNode({ click: () => { state.openType = "date"; } })]
          : [];
      }
      if (sel.includes("Switch to time panel")) {
        return state.panelOpen
          ? [visibleNode({ click: () => { state.openType = "time"; } })]
          : [];
      }
      if (sel.includes("-list-hour")) {
        return state.panelOpen && state.openType === "time" ? [makeColumnNode(hourWheel)] : [];
      }
      if (sel.includes("-list-minute")) {
        return state.panelOpen && state.openType === "time" ? [makeColumnNode(minuteWheel)] : [];
      }
      if (sel === '[class$="-datepicker-month-grid"][x-type="dateTime"]') {
        return state.panelOpen ? [makePanelNode()] : [];
      }
      return [];
    },
  };

  const withGlobals = (fn, ...args) => {
    const prevDoc = global.document;
    const prevGCS = global.getComputedStyle;
    const prevMouseEvent = global.MouseEvent;
    const prevEvent = global.Event;
    global.document = fakeDocument;
    global.getComputedStyle = () => ({ visibility: "visible" });
    global.MouseEvent = class MockMouseEvent {
      constructor(type, opts) {
        this.type = type;
        this.opts = opts;
      }
    };
    global.Event = class MockEvent {
      constructor(type) {
        this.type = type;
      }
    };
    try {
      return fn(...args);
    } finally {
      global.document = prevDoc;
      global.getComputedStyle = prevGCS;
      global.MouseEvent = prevMouseEvent;
      global.Event = prevEvent;
    }
  };

  const wrapHandle = (val) => ({
    asElement: () => val,
    evaluate: async (fn, ...args) => withGlobals(fn, val, ...args),
    jsonValue: async () => val,
    dispose: async () => {},
  });

  const makeTimeoutError = () => {
    const err = new Error("waiting failed: timeout");
    err.name = "TimeoutError";
    return err;
  };

  const page = {
    state,
    async evaluate(fn, ...args) {
      return withGlobals(fn, ...args);
    },
    async $eval(sel, fn, ...args) {
      const node = fakeDocument.querySelector(sel);
      return withGlobals(fn, node, ...args);
    },
    async $$eval(sel, fn, ...args) {
      const nodes = fakeDocument.querySelectorAll(sel);
      return withGlobals(fn, nodes, ...args);
    },
    async waitForSelector(sel, opts = {}) {
      if (opts.hidden) {
        if (sel.includes("datepicker-month-grid") && !state.panelOpen) return null;
        throw makeTimeoutError();
      }
      if (sel.includes("-datepicker-navigation-month")) {
        if (state.panelOpen && state.openType === "date") {
          return wrapHandle(makeNavMonthNode());
        }
        throw makeTimeoutError();
      }
      return wrapHandle(fakeDocument.querySelector(sel));
    },
    async waitForFunction(fn, _opts, ...args) {
      const res = withGlobals(fn, ...args);
      if (res) return wrapHandle(res);
      throw makeTimeoutError();
    },
    keyboard: {
      async press(key) {
        if (key === "Escape") state.panelOpen = false;
      },
      async down() {},
      async up() {},
      async type() {},
    },
  };

  return page;
}

async function run() {
  // 3a) Regression: scale(0.88) animation on same month -> 2026-12-30 18:00
  {
    const page = createFakeDouyinSchedulePage({
      initialYear: 2026,
      initialMonth: 12,
      initialDay: 30,
      initialHour: 12,
      initialMinute: 55,
      wheelScaleY: 0.88,
    });
    await setDySchedule(page, {
      year: 2026,
      month: 12,
      day: 30,
      hour: 18,
      minute: 0,
      formatted: "2026-12-30 18:00",
    });
    assert.equal(page.state.inputValue, "2026-12-30 18:00");
    assert.equal(page.state.radioScheduled, true);
    assert.equal(page.state.panelOpen, false);
    assert.equal(page.state.hourScrollAttempts, 1, "scale-corrected scroll should land on first attempt");
  }

  // 3b) Cross-year / cross-month WITHOUT aria-label (Dec 2026 -> Jan 2027)
  {
    const page = createFakeDouyinSchedulePage({
      initialYear: 2026,
      initialMonth: 12,
      initialDay: 30,
      initialHour: 13,
      initialMinute: 10,
      wheelScaleY: 0.92,
      useAriaLabelsForMonthNav: false,
    });
    await setDySchedule(page, {
      year: 2027,
      month: 1,
      day: 1,
      hour: 18,
      minute: 0,
      formatted: "2027-01-01 18:00",
    });
    assert.deepEqual(page.state.monthStepClicks, [1]);
    assert.equal(page.state.inputValue, "2027-01-01 18:00");
  }

  // 3c) Cross-year backward WITHOUT aria-label (Jan 2027 -> Dec 2026) + aria-label compat
  {
    const page = createFakeDouyinSchedulePage({
      initialYear: 2027,
      initialMonth: 1,
      initialDay: 2,
      initialHour: 18,
      initialMinute: 0,
      useAriaLabelsForMonthNav: false,
    });
    await setDySchedule(page, {
      year: 2026,
      month: 12,
      day: 31,
      hour: 18,
      minute: 0,
      formatted: "2026-12-31 18:00",
    });
    assert.deepEqual(page.state.monthStepClicks, [-1]);
    assert.equal(page.state.inputValue, "2026-12-31 18:00");

    const legacyAriaPage = createFakeDouyinSchedulePage({
      initialYear: 2026,
      initialMonth: 12,
      initialDay: 30,
      useAriaLabelsForMonthNav: true,
    });
    await setDySchedule(legacyAriaPage, {
      year: 2027,
      month: 1,
      day: 3,
      hour: 18,
      minute: 0,
      formatted: "2027-01-03 18:00",
    });
    assert.deepEqual(legacyAriaPage.state.monthStepClicks, [1]);
    assert.equal(legacyAriaPage.state.inputValue, "2027-01-03 18:00");
  }

  // 3d) Mount-time reset interference -> bounded retry + li.click() fallback succeeds
  {
    const page = createFakeDouyinSchedulePage({
      initialYear: 2026,
      initialMonth: 12,
      initialDay: 30,
      initialHour: 12,
      initialMinute: 55,
      hourMountResetOnFirstScroll: true,
    });
    await setDySchedule(page, {
      year: 2026,
      month: 12,
      day: 30,
      hour: 18,
      minute: 0,
      formatted: "2026-12-30 18:00",
    });
    assert.equal(page.state.inputValue, "2026-12-30 18:00");
    assert.equal(page.state.hourScrollAttempts, 2);
    assert.equal(page.state.hourClicks, 1);
  }

  // 3e) Strict readback gate: stuck on 17时 must throw, NEVER silently pass
  {
    const page = createFakeDouyinSchedulePage({
      initialYear: 2026,
      initialMonth: 12,
      initialDay: 30,
      initialHour: 12,
      initialMinute: 55,
      stuckHourValue: 17,
    });
    await assert.rejects(
      () =>
        setDySchedule(page, {
          year: 2026,
          month: 12,
          day: 30,
          hour: 18,
          minute: 0,
          formatted: "2026-12-30 18:00",
        }),
      /抖音预约小时滚动后回读不一致，已停止提交/
    );
    assert.equal(page.state.hourScrollAttempts, 4, "should exhaust bounded retries before failing");
  }

  // 3f) Final post-close readback gate: reverting value after closing panel must throw
  {
    const page = createFakeDouyinSchedulePage({
      initialYear: 2026,
      initialMonth: 12,
      initialDay: 30,
      initialHour: 12,
      initialMinute: 55,
      revertInputOnClose: "2026-12-30 17:55",
    });
    await assert.rejects(
      () =>
        setDySchedule(page, {
          year: 2026,
          month: 12,
          day: 30,
          hour: 18,
          minute: 0,
          formatted: "2026-12-30 18:00",
        }),
      /抖音预约时间回读不一致，已停止提交/
    );
  }

  console.log("dy schedule tests passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
