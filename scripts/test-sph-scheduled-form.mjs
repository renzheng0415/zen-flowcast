import assert from "node:assert/strict";
import { test } from "node:test";
import { coverApplied, coverStageChanged, setSphScheduledText } from "../src/main/services/upLoad/sphForm.js";

const persistentShell = "finder-common-dialog edit-cover-dialog";
const cropDialog = "weui-desktop-dialog";
const before = {
  editor: true, dialogClasses: [persistentShell], busy: false, confirmCount: 0,
  images: [{ source: "https://example.test/frame", width: 1080, height: 1920, ready: true }],
};
const cropped = { source: "https://example.test/cover", width: 607, height: 809, ready: true };

test("accepts a decoded changed portrait cover when the inactive dialog shell is retained", () => {
  const after = { ...before, images: [cropped] };
  assert.equal(coverApplied(before, after, false), true);
  assert.equal(coverApplied(before, after, true), false);
  assert.equal(coverApplied(before, { ...after, images: [{ ...cropped, width: 800, height: 600 }] }, true), true);
  assert.equal(coverApplied(before, { ...after, confirmCount: 1 }, false), false);
  assert.equal(coverApplied(before, { ...after, dialogClasses: [persistentShell, cropDialog] }, false), false);
  assert.equal(coverApplied(before, before, false), false);
  assert.equal(coverApplied(before, { ...after, images: [{ ...cropped, source: "data:image/jpeg;base64," }] }, false), false);
});

test("advances to the second crop confirmation when its DOM classes stay the same", () => {
  const editor = { dialogClasses: [persistentShell, cropDialog], crop: true, confirmCount: 1, busy: false };
  const initial = { ...editor, preview: [{ ...cropped, width: 1080, height: 1440 }] };
  const second = { ...editor, preview: [cropped] };
  assert.equal(coverStageChanged(initial, second), true);
  assert.equal(coverStageChanged(initial, initial), false);
  assert.equal(coverStageChanged(initial, { ...second, busy: true }), false);
  assert.equal(coverStageChanged(initial, { ...second, confirmCount: 0 }), false);
});

test("requires the complete description and short title to be read back", async () => {
  const calls = [];
  let shorten = false;
  const values = new Map();
  const page = {
    async waitForFunction() {},
    async waitForTimeout() {},
    async evaluate(callback, args) {
      if (callback.name === "replaceField") {
        values.set(args.selector, args.value);
        calls.push(args);
        return true;
      }
      const value = values.get(args.selector);
      return shorten ? value.slice(0, -1) : value;
    },
  };
  const text = { description: "核对整段，保留 #open深楼市", shortTitle: "街道房价体检" };
  await setSphScheduledText(page, text);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].value, text.description);
  assert.equal(calls[1].value, text.shortTitle);
  shorten = true;
  await assert.rejects(setSphScheduledText(page, text), /回读不一致/);
});
