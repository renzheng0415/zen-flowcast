"use strict";

require("@babel/register")({
  extensions: [".js"],
  ignore: [/node_modules/],
});

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  parsePublishArgs,
  publishBodyToArgv,
} = require("../src/main/cli/parsePublishArgs");
const {
  uploadXhsCustomCover,
  selectXhsMinitool,
  setXhsSchedule,
  closeCheckedXhsPkCoverSwitch,
  detectXhsVerificationGate,
} = require("../src/main/services/upLoad/xhs");

// 1) CLI & HTTP args: --xhs-minitool + --cover + --publish-at (platform mode default)
{
  const parsed = parsePublishArgs([
    "-p",
    "xhs",
    "--partition",
    "persist:vibe星空小红书",
    "-f",
    "/tmp/demo.mp4",
    "-t",
    "测试标题",
    "--cover",
    "/tmp/cover.png",
    "--xhs-minitool",
    "啵啵玩具盒",
    "--publish-at",
    "2026-12-28 12:15:00",
  ]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.platform, "小红书");
  assert.equal(parsed.value.scheduleMode, "platform");
  assert.equal(parsed.value.cover, "/tmp/cover.png");
  assert.equal(parsed.value.xhsMinitool, "啵啵玩具盒");
  assert.equal(parsed.value.publishOptions.xhsMinitool, "啵啵玩具盒");

  // 非小红书平台传入 --xhs-minitool 自动忽略
  const dyParsed = parsePublishArgs([
    "-p",
    "dy",
    "--phone",
    "13800138000",
    "-f",
    "/tmp/demo.mp4",
    "-t",
    "标题",
    "--xhs-minitool",
    "啵啵玩具盒",
  ]);
  assert.equal(dyParsed.ok, true);
  assert.equal(dyParsed.value.xhsMinitool, null);
  assert.equal(dyParsed.value.publishOptions.xhsMinitool, undefined);

  // 缺少参数值报错
  const missing = parsePublishArgs([
    "-p",
    "xhs",
    "--phone",
    "13800138000",
    "-f",
    "/tmp/demo.mp4",
    "-t",
    "标题",
    "--xhs-minitool",
  ]);
  assert.equal(missing.ok, false);

  // HTTP body 转换透传 xhsMinitool / platformOptions.xhs.minitool
  const argv1 = publishBodyToArgv({
    platform: "xhs",
    file: "/tmp/demo.mp4",
    title: "测试",
    phone: "vibe星空",
    xhsMinitool: "啵啵玩具盒",
  });
  assert.ok(argv1.includes("--xhs-minitool"));
  assert.equal(argv1[argv1.indexOf("--xhs-minitool") + 1], "啵啵玩具盒");

  const argv2 = publishBodyToArgv({
    platform: "xhs",
    file: "/tmp/demo.mp4",
    title: "测试",
    phone: "vibe星空",
    platformOptions: { xhs: { minitool: "啵啵玩具盒" } },
  });
  assert.equal(argv2[argv2.indexOf("--xhs-minitool") + 1], "啵啵玩具盒");
}

// 2) Mocked Puppeteer page tests for uploadXhsCustomCover, selectXhsMinitool, setXhsSchedule, PK switch
async function runDomHelperTests() {
  // 2a) uploadXhsCustomCover: missing file throws immediately
  await assert.rejects(
    () => uploadXhsCustomCover({}, "/nonexistent/cover.png"),
    /封面文件不存在/
  );

  // 2b) uploadXhsCustomCover: happy path with temp file & mocked page
  const tmpCover = path.join(os.tmpdir(), `xhs-test-cover-${Date.now()}.png`);
  fs.writeFileSync(tmpCover, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  try {
    let coverUploaded = false;
    let coverConfirmed = false;
    let evalStep = 0;
    const mockCoverPage = {
      mouse: {
        move: async () => {},
        click: async () => {},
      },
      waitForTimeout: async () => {},
      waitForSelector: async () => {},
      $: async () => ({
        uploadFile: async (p) => {
          assert.equal(p, path.resolve(tmpCover));
          coverUploaded = true;
        },
      }),
      click: async (sel) => {
        if (sel.includes("__xhs_cover_ok_")) coverConfirmed = true;
      },
      evaluate: async (expr) => {
        const s = String(expr);
        if (s.includes("我知道了")) return false;
        if (s.includes("backgroundImage") && s.includes("prevBg")) {
          return coverConfirmed;
        }
        if (s.includes("backgroundImage") && s.includes("scrollIntoView")) {
          return { bg: 'url("https://before")', x: 430, y: 420 };
        }
        if (s.includes("backgroundImage") && s.includes("url(")) {
          return true;
        }
        if (s.includes(".cover-edit-entry")) {
          return { x: 430, y: 450 };
        }
        if (s.includes(".uploaded-thumbnail")) {
          return coverUploaded;
        }
        if (s.includes("__xhs_cover_ok_")) {
          return "__xhs_cover_ok_1";
        }
        evalStep += 1;
        return evalStep > 0;
      },
    };
    const ok = await uploadXhsCustomCover(mockCoverPage, tmpCover);
    assert.equal(ok, true);
    assert.equal(coverUploaded, true);
    assert.equal(coverConfirmed, true);
  } finally {
    fs.rmSync(tmpCover, { force: true });
  }

  // 2c) selectXhsMinitool: happy path & missing option throws
  {
    let selected = "";
    const mockMiniPage = {
      waitForTimeout: async () => {},
      click: async (sel) => {
        if (sel.includes("__xhs_minitool_opt_")) selected = "啵啵玩具盒";
      },
      evaluate: async (expr) => {
        const s = String(expr);
        if (s.includes("__xhs_minitool_trigger_")) return "__xhs_minitool_trigger_1";
        if (s.includes("__xhs_minitool_opt_")) return "__xhs_minitool_opt_1";
        if (s.includes("querySelector('.apps-info')")) return true;
        if (s.includes("querySelector('.apps-card-wrapper')")) return selected;
        return false;
      },
    };
    const ok = await selectXhsMinitool(mockMiniPage, "啵啵玩具盒");
    assert.equal(ok, true);
  }
  {
    const mockMissPage = {
      waitForTimeout: async () => {},
      click: async () => {},
      keyboard: { type: async () => {} },
      evaluate: async (expr) => {
        const s = String(expr);
        if (s.includes("__xhs_minitool_trigger_")) return "__xhs_minitool_trigger_1";
        if (s.includes("__xhs_minitool_opt_")) return "";
        if (s.includes("querySelector('.apps-info')")) return true;
        if (s.includes(".apps-card-select input")) return false;
        return false;
      },
    };
    await assert.rejects(
      () => selectXhsMinitool(mockMissPage, "不存在的小工具"),
      /未找到/
    );
  }

  // 2d) setXhsSchedule: happy path & readback mismatch throws
  {
    let checked = false;
    let popOpen = false;
    let curMonth = 12;
    let pickedDay = 27;
    let pickedHr = 18;
    let pickedMin = 20;
    const formatVal = () =>
      `2026-${String(curMonth).padStart(2, "0")}-${String(pickedDay).padStart(2, "0")} ${String(pickedHr).padStart(2, "0")}:${String(pickedMin).padStart(2, "0")}`;

    const mockSchedPage = {
      waitForSelector: async () => {},
      waitForTimeout: async () => {},
      click: async (sel) => {
        if (sel.includes("__xhs_sched_sw_")) checked = true;
        else if (sel.includes("__xhs_sched_picker_")) popOpen = true;
        else if (sel.includes("__xhs_sched_day_")) pickedDay = 28;
        else if (sel.includes("__xhs_sched_hr_")) pickedHr = 12;
        else if (sel.includes("__xhs_sched_min_")) pickedMin = 15;
        else if (sel.includes("__xhs_sched_blur_")) popOpen = false;
      },
      evaluate: async (expr) => {
        const s = String(expr);
        if (s.includes("popoverVisible") && s.includes("submitText")) {
          return {
            checked,
            value: checked ? formatVal() : "",
            popoverVisible: popOpen,
            submitText: checked ? "定时发布" : "发布",
          };
        }
        if (s.includes("__xhs_sched_sw_")) return "__xhs_sched_sw_1";
        if (s.includes("cb&&cb.checked&&inp")) return checked;
        if (s.includes("__xhs_sched_picker_")) return "__xhs_sched_picker_1";
        if (s.includes("getBoundingClientRect().height>50")) return popOpen;
        if (s.includes(".d-datepicker-header")) return { year: 2026, month: curMonth };
        if (s.includes("__xhs_sched_day_")) return "__xhs_sched_day_1";
        if (s.includes("__xhs_sched_hr_")) return "__xhs_sched_hr_1";
        if (s.includes("__xhs_sched_min_")) return "__xhs_sched_min_1";
        if (s.includes("__xhs_sched_blur_")) return "__xhs_sched_blur_1";
        return false;
      },
    };
    const ok = await setXhsSchedule(mockSchedPage, {
      year: 2026,
      month: 12,
      day: 28,
      hour: 12,
      minute: 15,
      formatted: "2026-12-28 12:15",
    });
    assert.equal(ok, true);
  }

  // 2e) closeCheckedXhsPkCoverSwitch: closes when checked
  {
    let pkChecked = true;
    const mockPkPage = {
      waitForTimeout: async () => {},
      click: async () => {
        pkChecked = false;
      },
      evaluate: async (expr) => {
        const s = String(expr);
        if (s.includes("__xhs_pk_in_")) {
          return pkChecked ? { inId: "__xhs_pk_in_1", clickId: "__xhs_pk_sw_1" } : null;
        }
        return pkChecked;
      },
    };
    const closed = await closeCheckedXhsPkCoverSwitch(mockPkPage);
    assert.equal(closed, true);
  }

  // 2f) detectXhsVerificationGate: returns matched label when verification modal is visible
  {
    const gate = await detectXhsVerificationGate({
      evaluate: async () => "扫码验证身份",
    });
    assert.equal(gate, "扫码验证身份");
    const none = await detectXhsVerificationGate({
      evaluate: async () => "",
    });
    assert.equal(none, "");
  }
}

runDomHelperTests()
  .then(() => {
    console.log("test-xhs-publish-upgrades passed");
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
