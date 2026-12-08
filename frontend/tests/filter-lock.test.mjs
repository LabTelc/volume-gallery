import test from "node:test";
import assert from "node:assert/strict";
import { INPUT_ACTIONS, LOCK_MESSAGE, isInputAllowed } from "../js/slice/filter-lock.js";

test("while locked only zoom, pan and reset view pass", () => {
  const allowed = INPUT_ACTIONS.filter((a) => isInputAllowed(true, a));
  assert.deepEqual(allowed.sort(), ["pan", "reset-view", "zoom"]);
  for (const a of ["wheel-step", "key-step", "key-move", "cursor-drag", "rotate-drag", "touch-scroll", "touch-cursor", "maximize"]) {
    assert.equal(isInputAllowed(true, a), false, a);
  }
});

test("unlocked, everything passes", () => {
  for (const a of INPUT_ACTIONS) assert.equal(isInputAllowed(false, a), true, a);
});

test("an action the lock does not know is refused while locked", () => {
  assert.equal(isInputAllowed(true, "something-new"), false);
  assert.equal(isInputAllowed(false, "something-new"), true);
});

test("the message tells how to unlock", () => {
  assert.match(LOCK_MESSAGE, /padlock/);
});
