import test from "node:test";
import assert from "node:assert/strict";
import { SliceState } from "../js/slice/cursor.js";
import { decodeOne, encodeOne, makeMeasure, shown } from "../js/slice/measure-kinds.js";
import { decodeRois, encodeRois, makeRoi } from "../js/slice/roi.js";
import { decodeNotes, encodeNotes } from "../js/slice/notes.js";

const dims = { x: 64, y: 48, z: 32 };
const make = () => new SliceState({ dims, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8", unit: "micrometer" });
const P = (x, y, z) => ({ x, y, z });

test("visibility: each measurement, region and note can be hidden and shown again, one at a time", () => {
  const s = make();
  s.placePoint(P(1, 1, 1));
  s.placePoint(P(4, 5, 1));
  s.placePoint(P(2, 2, 2));
  s.placePoint(P(6, 2, 2));
  const [m1, m2] = s.measures;
  const roi = s.addRoi("rect", "xy", [P(1, 1, 3.5), P(9, 9, 3.5)]);
  const note = s.addNote(P(5, 5, 5), "here");
  const events = [];
  s.on("change", (e) => events.push(`${e.event}:${e.kind}`));

  s.setMeasureHidden(m1.id, true);
  assert.equal(m1.hidden, true);
  assert.equal(shown(m2), true, "only that one");
  s.setMeasureHidden(m1.id, true); // (no change, no event)
  s.setRoiHidden(roi, true);
  s.setNoteHidden(note, true);
  assert.deepEqual(events, ["measure:hidden", "roi:hidden", "notes:hidden"]);
  assert.equal(s.measures.length, 2, "hidden ones stay in the list");

  s.setMeasureHidden(m1.id, false);
  assert.equal("hidden" in m1, false, "shown again: as it always was");
  assert.equal(shown(m1), true);
});

test("visibility: hiding the selected item deselects it, so Delete cannot remove what is out of sight", () => {
  const s = make();
  s.placePoint(P(1, 1, 1));
  s.placePoint(P(4, 5, 1));
  const id = s.measures[0].id;
  assert.equal(s.measureSel, id);
  s.setMeasureHidden(id, true);
  assert.equal(s.measureSel, null);
  const note = s.addNote(P(5, 5, 5));
  assert.equal(s.noteEdit, note);
  s.setNoteHidden(note, true);
  assert.equal(s.noteSel, null);
  assert.equal(s.noteEdit, null);
});

test("visibility: hidden items travel with links and saved views, marked with ~", () => {
  const s = make();
  s.placePoint(P(1, 1, 1));
  s.placePoint(P(4, 5, 1));
  s.placePoint(P(2, 2, 2));
  s.placePoint(P(6, 2, 2));
  s.setMeasureHidden(s.measures[1].id, true);
  s.setRoiHidden(s.addRoi("ellipse", "xz", [P(1, 3.5, 1), P(9, 3.5, 9)]), true);
  s.addNote(P(5, 5, 5), "shown");
  s.setNoteHidden(s.addNote(P(6, 6, 6), "a, b; c"), true);
  const p = s.toParams();
  assert.match(p.meas, /;~/);
  assert.match(p.roi, /^~e:/);
  assert.match(p.notes, /;~6,6,6,/);

  const t = make();
  t.applyParams(p);
  assert.deepEqual(t.measures.map((m) => !!m.hidden), [false, true]);
  assert.deepEqual(t.rois.map((r) => !!r.hidden), [true]);
  assert.deepEqual(t.notes.map((n) => [n.text, !!n.hidden]), [["shown", false], ["a, b; c", true]]);
  assert.deepEqual(t.toParams(), p, "the round trip keeps everything");
});

test("visibility: the URL forms, and what is not hidden keeps its old form", () => {
  const line = makeMeasure(1, "line", [P(1, 2, 3), P(4, 5, 6)]);
  assert.equal(encodeOne(line), "1,2,3,4,5,6");
  assert.equal(encodeOne({ ...line, hidden: true }), "~1,2,3,4,5,6");
  assert.deepEqual(decodeOne("~a:1,0,0,0,0,0,0,1,0", dims), { kind: "angle", pts: [P(1, 0, 0), P(0, 0, 0), P(0, 1, 0)], hidden: true });
  assert.equal("hidden" in decodeOne("1,2,3,4,5,6", dims), false);
  assert.equal(decodeOne("~~1,2,3,4,5,6", dims), null);

  const roi = makeRoi(1, "rect", "xy", [P(1, 1, 3), P(5, 5, 3)]);
  assert.ok(!encodeRois([roi]).startsWith("~"));
  assert.equal(decodeRois(encodeRois([{ ...roi, hidden: true }]), dims)[0].hidden, true);
  assert.equal("hidden" in decodeRois(encodeRois([roi]), dims)[0], false);

  assert.equal(encodeNotes([{ p: P(1, 2, 3), text: "x" }]), "1,2,3,x");
  assert.deepEqual(decodeNotes("~1,2,3,x", dims), [{ p: P(1, 2, 3), text: "x", hidden: true }]);
});
