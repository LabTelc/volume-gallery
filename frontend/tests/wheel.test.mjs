import test from "node:test";
import assert from "node:assert/strict";
import { wheelSteps } from "../js/slice/wheel.js";

const run = (events) => {
  let acc = 0, total = 0;
  for (const e of events) { const r = wheelSteps(acc, e); acc = r.acc; total += r.steps; }
  return total;
};
const px = (deltaY, more = {}) => ({ deltaY, deltaMode: 0, ...more });

test("one mouse-wheel notch is one slice, whatever the browser reports", () => {
  for (const notch of [100, 120, 125, 150, 200, 240, 53]) { // Chrome / Edge / Safari, with display scaling, accelerated
    assert.equal(run([px(notch)]), 1, `${notch} px`);
    assert.equal(run([px(-notch)]), -1);
    assert.equal(run(Array(7).fill(px(notch))), 7, `7 notches of ${notch} px`); // (before: 17 for 100 px)
  }
  assert.equal(run([{ deltaY: 3, deltaMode: 1 }, { deltaY: 3, deltaMode: 1 }]), 2); // Firefox: lines
  assert.equal(run([{ deltaY: -1, deltaMode: 2 }]), -1); // pages
});

test("small deltas (a trackpad) add up to a slice every 40 px", () => {
  assert.equal(run(Array(10).fill(px(4))), 1);
  assert.equal(run(Array(20).fill(px(4))), 2);
  assert.equal(run([px(30), px(-4), px(-30), px(-30)]), -1); // turning back starts afresh
  assert.equal(run([px(39), px(100)]), 1); // a notch drops what a trackpad left
});

test("Shift + wheel (a horizontal scroll in many browsers) still scrolls", () => {
  assert.equal(run([{ deltaY: 0, deltaX: 100, deltaMode: 0, shiftKey: true }]), 1);
  assert.equal(run([{ deltaY: 0, deltaX: 100, deltaMode: 0 }]), 0); // a sideways scroll without Shift is not a slice
});
