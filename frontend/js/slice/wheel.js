// Scrolling through slices with the wheel: one notch of a mouse wheel is one slice.
//
// Browsers report a notch very differently: Firefox in lines (deltaMode 1, ~3 lines), Chrome / Edge / Safari in
// pixels (100 or 120, times the display scaling, sometimes more with acceleration). Counting pixels made a notch two
// or three slices. So an event that is a notch (in lines or pages, or at least NOTCH_PX at once) is one slice, and
// small pixel deltas (a trackpad, a free-spinning or high-resolution wheel: many small events) add up to a slice
// every TRACKPAD_PX. No DOM: unit-tested in frontend/tests/.

export const NOTCH_PX = 50;
export const TRACKPAD_PX = 40;

/**
 * The slices one wheel event scrolls by, and the leftover of small deltas to carry to the next event.
 * @param {number} acc  the leftover of the previous events (pixels)
 * @param {{deltaY: number, deltaX?: number, deltaMode: number, shiftKey?: boolean}} e
 * @returns {{steps: number, acc: number}}  steps: signed, in slices (before the Shift x10)
 */
export function wheelSteps(acc, e) {
  // Shift + wheel is a horizontal scroll in many browsers: the notch then comes as deltaX
  const d = e.deltaY || (e.shiftKey ? e.deltaX || 0 : 0);
  if (!d) return { steps: 0, acc };
  if (e.deltaMode !== 0 || Math.abs(d) >= NOTCH_PX) return { steps: Math.sign(d), acc: 0 }; // a notch: one slice
  if (acc && Math.sign(acc) !== Math.sign(d)) acc = 0; // turning back starts afresh
  acc += d;
  const steps = Math.trunc(acc / TRACKPAD_PX);
  return { steps, acc: acc - steps * TRACKPAD_PX };
}
