import test from "node:test";
import assert from "node:assert/strict";
import { SliceViews } from "../js/slice/slice-views.js";
import { SliceState } from "../js/slice/cursor.js";
import { setupSliceIntegration } from "../js/slice/slice-integration.js";

// No DOM and no GPU: the slice views are a stand-in that, like SliceViews.create, applies the page's parameters
// (the layout of a reloaded page or a link) while it is made.
function fakeViews(params) {
  const state = new SliceState({ dims: { x: 8, y: 8, z: 8 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8" });
  state.applyParams(params);
  return { state, attachViewer() {} };
}
const fakeSeg = () => ({ dataset: {}, querySelectorAll: () => [] });
const fakeGrid = () => ({ querySelector: () => null, parentElement: null });

test("a page opened in a slice layout tells the page (the control panel hides its 3D-only rows)", async (t) => {
  const create = SliceViews.create;
  t.after(() => { SliceViews.create = create; });
  SliceViews.create = async ({ params }) => fakeViews(params);
  for (const layout of ["xy", "quad"]) {
    const params = new URLSearchParams({ layout });
    const slices = setupSliceIntegration({ grid: fakeGrid(), seg: fakeSeg(), getAccessUrl: async () => "/s/", params, onError: (m) => assert.fail(m) });
    const heard = [];
    slices.onLayout((l) => heard.push(l)); // (the control panel listens like this, from before the views exist)
    await slices.applyInitial();
    assert.equal(slices.layout, layout);
    assert.deepEqual(heard, [layout]); // before: [] - the layout was set while the views were made, before anybody listened
  }
});
