// Regions inside the 3D view (Tools > Measure & regions, "In 3D"): each shown region becomes a label layer of kiln-render, tinted (or
// drawn as a surface) in its colour inside the volume rendering. The server makes the label image of any region on the fly
// (OME-Zarr, GET /api/volumes/{id}/regions/files/{token}/{region}/labels/{version}/..., routers/regions.py); kiln reads it
// brick by brick with the volume, at the same level of detail.
//
// kiln's sharded data provider (the gallery's) has no labels of its own: the layer's source is the label image's URL, and
// the provider is given `labelLocation` (the URL as it is) so kiln opens it. At most MAX layers are shown at once
// (kiln's limit): the selected region first, then in the panel's order.
//
// kiln draws a region's surface where a ray enters it, in front of the rendering behind; material in front of it hides it
// like anything else in direct volume rendering. A region inside an opaque sample (a pore) is seen with less density or
// opacity in the transfer function, or with a crop. "Tinted" colours the visible samples inside a region (nothing inside an
// empty pore).

const MAX = 8;
const RENEW_SHARE = 0.75;   // the links are fetched again after this share of their lifetime

const rgb = (hex) => {
  const c = String(hex || "#ffb020").replace("#", "");
  return [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) || 0);
};

/** Which regions get a layer, and the version of each (a new version is a new layer). Pure: unit-tested. */
export function wantedLayers(regions, selected, style, max = MAX) {
  if (style === "off") return [];
  const order = [...regions].sort((a, b) => (b.id === selected) - (a.id === selected));
  return order.slice(0, max).map((r) => ({
    id: r.id, color: r.color,
    version: `${r.updated ?? ""}`.replace(/[^\w.-]+/g, "_") || "v",
  }));
}

export class RegionLabels3d {
  /**
   * @param {object} o
   * @param {import("./slice-views.js").SliceViews} o.views
   * @param {() => Promise<{labels: string, expires_in_minutes: number}>} o.files  where the label images are (api.regionFiles)
   */
  constructor({ views, files }) {
    this.views = views;
    this.files = files;
    this.style = "surface";
    this.opacity = 0.9;
    this.layers = new Map();      // region id -> {key, layer|null, pending}
    this.viewer = null;
    this.base = null;
    this.baseAt = 0;
    this.baseTtl = 0;
    this.busy = null;
    this.again = false;
    this.off = views.state.on("regions", () => this.sync());
    (views._viewerHooks ??= new Set()).add(this._onViewer = () => this.sync());
    this.sync();
  }

  setStyle(style) {
    if (style === this.style) return;
    this.style = style;
    for (const e of this.layers.values()) if (e.layer) e.layer.style3d = style === "off" ? "off" : style;
    this.sync();
  }

  async _base() {
    const now = Date.now();
    if (!this.base || now - this.baseAt > this.baseTtl * RENEW_SHARE) {
      const f = await this.files();
      const renewed = !!this.base;
      this.base = f.labels;
      this.baseAt = now;
      this.baseTtl = Math.max(1, f.expires_in_minutes) * 60_000;
      if (renewed) this._clear();   // (the old links run out: every layer is opened again with the new one)
      clearTimeout(this.renewTimer);
      this.renewTimer = setTimeout(() => this.sync(), this.baseTtl * RENEW_SHARE + 1000);
    }
    return this.base;
  }

  _clear() {
    const labels = this.viewer?.labels;
    for (const e of this.layers.values()) if (e.layer && labels) try { labels.remove(e.layer); } catch (_) { /* gone */ }
    this.layers.clear();
  }

  /** Brings the layers in line with the regions shown (runs one at a time; a call meanwhile runs again after). */
  sync() {
    if (this.busy) { this.again = true; return this.busy; }
    this.busy = this._sync().catch((err) => console.warn("[Regions] 3D labels:", err))
      .finally(() => { this.busy = null; if (this.again) { this.again = false; this.sync(); } });
    return this.busy;
  }

  async _sync() {
    const viewer = this.views.viewer;
    if (viewer !== this.viewer) {
      this.layers.clear();        // (a new viewer has none of the old one's layers)
      this.viewer = viewer;
    }
    const labels = viewer?.labels;
    const provider = viewer?.engine?.dataProvider;
    if (!labels || !provider) return;
    if (!provider.labelLocation) provider.labelLocation = (source) => source;
    const st = this.views.state;
    const want = wantedLayers(st.regions ?? [], st.regionSel, this.style);
    const keep = new Set(want.map((w) => w.id));
    for (const [id, e] of this.layers) {
      if (!keep.has(id)) { if (e.layer) labels.remove(e.layer); this.layers.delete(id); }
    }
    if (!want.length) return;
    const base = await this._base();
    for (const w of want) {
      const key = `${w.version}`;
      const e = this.layers.get(w.id);
      if (e && e.key === key) {
        if (e.layer) {
          const c = rgb(w.color);
          if (String(e.layer.color) !== String(c)) e.layer.color = c;
        }
        continue;
      }
      if (e?.layer) labels.remove(e.layer);
      const entry = { key, layer: null };
      this.layers.set(w.id, entry);
      try {
        const layer = await labels.add(`${base}/${w.id}/labels/${key}`, {
          color: rgb(w.color), opacity: this.opacity, style3d: this.style, slice: "off",
        });
        if (this.layers.get(w.id) !== entry || this.views.viewer !== viewer) { labels.remove(layer); continue; }
        entry.layer = layer;
      } catch (err) {
        console.warn(`[Regions] region ${w.id} not shown in 3D:`, err?.message ?? err);
      }
    }
  }

  dispose() {
    this.off?.();
    this.views._viewerHooks?.delete(this._onViewer);
    clearTimeout(this.renewTimer);
    this._clear();
  }
}
