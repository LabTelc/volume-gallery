import test from "node:test";
import assert from "node:assert/strict";
import { MAX_NOTES, NOTE_MAX_LENGTH, cleanNoteText, decodeNotes, encodeNotes, notesCsv, shortNote } from "../js/slice/notes.js";

const dims = { x: 100, y: 100, z: 100 };

test("note text: whitespace folded, cut to the limit", () => {
  assert.equal(cleanNoteText("  a \n\t b  "), "a b");
  assert.equal(cleanNoteText("x".repeat(500)).length, NOTE_MAX_LENGTH);
  assert.equal(cleanNoteText(undefined), "");
});

test("notes survive the URL form, with commas, semicolons, quotes, percent signs and non-Latin text", () => {
  const list = [
    { id: 1, p: { x: 1.234, y: 2, z: 3 }, text: "crack, 2nd; \"large\" 100% čeština ✓" },
    { id: 2, p: { x: 50, y: 60, z: 70 }, text: "" },
  ];
  const text = encodeNotes(list);
  assert.equal(text.split(";").length, 2);
  const back = decodeNotes(text, dims);
  assert.equal(back.length, 2);
  assert.equal(back[0].text, list[0].text);
  assert.deepEqual(back[0].p, { x: 1.23, y: 2, z: 3 });
  assert.equal(back[1].text, "");
  // and through a real URL query string (the page puts it in the address bar)
  const q = new URLSearchParams({ notes: text });
  assert.deepEqual(decodeNotes(new URLSearchParams(q.toString()).get("notes"), dims), back);
});

test("decodeNotes drops malformed notes, ones outside the volume, and bad escapes", () => {
  assert.deepEqual(decodeNotes("1,2,3", dims), []);
  assert.deepEqual(decodeNotes("1,2,x,hi", dims), []);
  assert.deepEqual(decodeNotes("1,2,300,hi", dims), []);
  assert.deepEqual(decodeNotes("1,2,3,%E0%A4%A", dims), []);
  assert.deepEqual(decodeNotes("1,2,3,ok", dims).map((n) => n.text), ["ok"]);
  assert.deepEqual(decodeNotes(undefined, dims), []);
  assert.deepEqual(decodeNotes("1,2,3,a".repeat(40000), dims), []);
});

test("at most MAX_NOTES notes travel", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: i, p: { x: i, y: 0, z: 0 }, text: `n${i}` }));
  assert.equal(encodeNotes(many).split(";").length, MAX_NOTES);
  assert.equal(decodeNotes(Array.from({ length: 40 }, () => "1,1,1,a").join(";"), dims).length, MAX_NOTES);
});

test("the encoded notes of a full set stay small enough for a saved view", () => {
  const worst = Array.from({ length: MAX_NOTES }, (_, i) => ({ id: i, p: { x: 99.99, y: 99.99, z: 99.99 }, text: "č".repeat(NOTE_MAX_LENGTH) }));
  assert.ok(encodeNotes(worst).length < 30000);
});

test("CSV and short labels", () => {
  assert.equal(notesCsv([{ id: 1, p: { x: 1, y: 2, z: 3 }, text: 'say "hi"' }]), 'id,x,y,z,text\n1,1,2,3,"say ""hi"""');
  assert.equal(shortNote("abcdef", 4), "abc…");
  assert.equal(shortNote("abc", 4), "abc");
});
