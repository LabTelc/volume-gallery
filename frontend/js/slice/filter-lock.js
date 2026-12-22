// The lock of the Filter layout: which pane input may run while the original slice is locked. No DOM, no
// WebGPU: unit-tested in frontend/tests/filter-lock.test.mjs.
//
// The Filter layout compares one slice with its filtered copy, often after minutes of tuning a chain for that
// slice; a stray wheel notch would move both panes to another slice. So while the lock is on, nothing a pane
// does with the pointer, the wheel, the keyboard or a finger may change the cursor, the slice or the plane
// orientation. Looking around (zoom, pan, reset view) stays allowed. Explicit actions elsewhere (the Position
// fields, a bookmark, a link, a slice sweep) are not pane input and are not checked here.

/** Every kind of pane input the lock decides about. */
import { tr } from "../i18n.js";

export const INPUT_ACTIONS = Object.freeze([
  "wheel-step",   // the wheel without Ctrl: the next / previous slice
  "key-step",     // ArrowUp / ArrowDown / PageUp / PageDown: the next / previous slice
  "key-move",     // ArrowLeft / ArrowRight: moves the cursor in the plane
  "cursor-drag",  // dragging the cursor with the mouse
  "rotate-drag",  // dragging a crosshair line (tilts the planes)
  "touch-scroll", // the one-finger "scroll" tool
  "touch-cursor", // the one-finger "cursor" tool (moves the cursor or turns the planes)
  "maximize",     // double-click / double tap / the maximise button: leaves the layout
  "zoom",         // Ctrl + wheel, pinch
  "pan",          // right or middle button, Shift / Space + drag, two fingers, the "pan" tool
  "reset-view",   // Home, r, the reset button
]);

/** What stays possible while locked: it changes how the slice is looked at, never which slice it is. */
const ALLOWED_WHEN_LOCKED = new Set(["zoom", "pan", "reset-view"]);

/** Shown in the pane for a moment when input was refused. */
export const LOCK_MESSAGE = tr("Locked: click the padlock to change slice");
export const LOCK_MESSAGE_MS = 1500;

/**
 * Whether pane input of kind `action` may run.
 * @param {boolean} locked
 * @param {string} action  one of INPUT_ACTIONS; an unknown action is refused while locked (a new input path
 *   must be added here on purpose, not slip through)
 */
export function isInputAllowed(locked, action) {
  if (!locked) return true;
  return ALLOWED_WHEN_LOCKED.has(action);
}
