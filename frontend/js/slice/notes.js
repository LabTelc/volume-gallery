// Pinned notes: a short text fixed to a point of the volume (a position in voxel coordinates), shown where the point is: in
// the slice pane whose slice it is on and in the 3D view. Pure code, no DOM: unit-tested.
//
// A note is { id, p: {x, y, z}, text, hidden? } (hidden: not drawn; it stays in the list). Notes travel with a link and with a saved view (the `notes` parameter, see
// SliceState.toParams), so whoever opens a saved view, or a share link to one, sees them.

export const MAX_NOTES = 20;
export const NOTE_MAX_LENGTH = 140;

const round2 = (v) => Math.round(v * 100) / 100;

/** The text of a note as it is kept: whitespace folded, cut to NOTE_MAX_LENGTH characters. */
export function cleanNoteText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, NOTE_MAX_LENGTH);
}

/** "x,y,z,text;x,y,z,text": the text is percent-encoded, so it can hold commas and semicolons. A hidden note starts with "~". */
export function encodeNotes(list) {
  return list.slice(0, MAX_NOTES).map((n) => (n.hidden ? "~" : "") + [round2(n.p.x), round2(n.p.y), round2(n.p.z), encodeURIComponent(cleanNoteText(n.text))].join(",")).join(";");
}

/** The notes in a text made by encodeNotes (without ids; hidden: true when it is); malformed ones and ones outside `dims` are dropped. */
export function decodeNotes(text, dims) {
  const out = [];
  if (typeof text !== "string" || text.length > 30000) return out;
  for (const raw of text.split(";").slice(0, MAX_NOTES)) {
    const hidden = raw.startsWith("~");
    const f = (hidden ? raw.slice(1) : raw).split(",");
    if (f.length !== 4) continue;
    const [x, y, z] = f.slice(0, 3).map(Number);
    if (![x, y, z].every(Number.isFinite) || x < 0 || x > dims.x || y < 0 || y > dims.y || z < 0 || z > dims.z) continue;
    let body;
    try { body = decodeURIComponent(f[3]); } catch (_) { continue; }
    out.push({ p: { x, y, z }, text: cleanNoteText(body), ...(hidden ? { hidden } : {}) });
  }
  return out;
}

/** The notes as CSV text (header included). */
export function notesCsv(list) {
  const rows = [["id", "x", "y", "z", "text"]];
  for (const n of list) rows.push([n.id, n.p.x, n.p.y, n.p.z, `"${String(n.text).replace(/"/g, '""')}"`]);
  return rows.map((r) => r.join(",")).join("\n");
}

/** A note's text for display in a small label: the first `max` characters, with an ellipsis when cut. */
export const shortNote = (text, max = 36) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
