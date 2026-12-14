// The address of the compare view (js/compare/compare-url.js): what is the compare view's own, what is volume A's.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeCompareState, encodeCompareState, sliceParamsOf } from "../js/compare/compare-url.js";

test("defaults when the query says nothing (or nonsense)", () => {
  assert.deepEqual(decodeCompareState(new URLSearchParams("")), { cmp: null, mode: "side", mix: 0.5, split: 0.5, linked: true, align: false });
  const odd = decodeCompareState(new URLSearchParams("cmp=-3&mode=psychedelic&mix=abc&split=7&unlink=0&align=yes"));
  assert.deepEqual(odd, { cmp: null, mode: "side", mix: 0.5, split: 1, linked: true, align: false });
  assert.equal(decodeCompareState(new URLSearchParams("cmp=1.5")).cmp, null);
});

test("a short link of a project carries id=<project>: the comparison is cmp", () => {
  const s = decodeCompareState(new URLSearchParams("id=4&cmp=12&mode=swipe&split=0.3"));
  assert.equal(s.cmp, 12);
  assert.equal(s.mode, "swipe");
  assert.equal(s.split, 0.3);
});

test("round trip, with only what differs from the defaults written", () => {
  const state = { cmp: 7, mode: "blend", mix: 0.25, split: 0.5, linked: false, align: true };
  const q = encodeCompareState(state, { cursor: "10,20,30", layout: "quad", ang: "0,0,15" });
  assert.equal(q, "cmp=7&mode=blend&mix=0.25&unlink=1&align=1&cursor=10%2C20%2C30&layout=quad&ang=0%2C0%2C15");
  const back = new URLSearchParams(q);
  assert.deepEqual(decodeCompareState(back), state);
  assert.deepEqual(Object.fromEntries(sliceParamsOf(back)), { cursor: "10,20,30", layout: "quad", ang: "0,0,15" });
  assert.equal(encodeCompareState({ cmp: 7, mode: "side", mix: 0.5, split: 0.5, linked: true }), "cmp=7");
  // the mix only matters for an overlay, the divider only for the swipe
  assert.equal(encodeCompareState({ cmp: 7, mode: "swipe", mix: 0.9, split: 0.2 }), "cmp=7&mode=swipe&split=0.2");
});

test("the slice views cannot overwrite the compare view's own keys", () => {
  const q = encodeCompareState({ cmp: 3, mode: "side" }, new URLSearchParams("cmp=99&mode=diff&id=5&cursor=1,2,3"));
  assert.equal(q, "cmp=3&cursor=1%2C2%2C3");
  assert.deepEqual(Object.fromEntries(sliceParamsOf({ cmp: "3", align: "1", meas: "x" })), { meas: "x" });
});
