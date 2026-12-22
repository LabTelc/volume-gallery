// The slices of regions grown through the volume (Tools > Measure & regions; the server keeps their masks), for drawing them in the
// slice panes (region-svg.js): each pane asks for the slice it shows; what the server sends is kept (the last few hundred
// slices), and only one request per region and plane is on its way at a time (the newest slice wanted is fetched next).
// No DOM: the image of a slice is made by `makeUrl` (tests give a stub).

const ix = { x: 0, y: 1, z: 2 };
const PLANES = { xy: ["x", "y", "z"], xz: ["x", "z", "y"], yz: ["y", "z", "x"] };
const KEEP = 300;

/** The server's slice of a mask ({plane, index, scale, u0, v0, width, height, runs}) as what region-svg.js draws, or null
 * when the slice misses the region. `toBits(runs, w, h)` and `makeUrl(bits, w, h)` make the bits and the image. */
export function sliceMaskFrom(m, toBits, makeUrl) {
  if (!m.width || !m.height) return null;
  const [u, v, n] = PLANES[m.plane];
  const su = m.scale[ix[u]], sv = m.scale[ix[v]], sn = m.scale[ix[n]];
  const bits = toBits(m.runs, m.width, m.height);
  return {
    plane: m.plane, bits, w: m.width, h: m.height, url: makeUrl(bits, m.width, m.height),
    a0: m.u0 * su, a1: (m.u0 + m.width) * su, b0: m.v0 * sv, b1: (m.v0 + m.height) * sv, n0: m.index * sn, n1: (m.index + 1) * sn,
  };
}

export class RegionSliceMasks {
  /**
   * @param {object} o
   * @param {(regionId: number, slice: {plane: string, index: number}) => Promise<object>} o.fetch
   * @param {(bits: Uint8Array, w: number, h: number, color: string) => string} o.makeUrl
   * @param {(runs: number[], w: number, h: number) => Uint8Array} o.toBits
   * @param {() => void} o.onReady   a slice came: draw again
   */
  constructor({ fetch, makeUrl, toBits, onReady }) {
    Object.assign(this, { fetchMask: fetch, makeUrl, toBits, onReady });
    this.cache = new Map();      // key -> mask | null (the slice misses the region)
    this.busy = new Map();       // `${id}:${plane}` -> the key on its way
    this.wanted = new Map();     // `${id}:${plane}` -> {key, region, plane, index}: the next to fetch
  }

  /** The slice `t` (voxel coordinate along the plane's normal) of region `r` ({id, spec, updated, color}) in `plane`: the
   * mask when it is here (null otherwise, and it is fetched). */
  get(r, plane, t) {
    const index = Math.floor(t);
    const key = `${r.id}:${r.updated}:${plane}:${index}`;
    if (this.cache.has(key)) {
      const m = this.cache.get(key);
      this.cache.delete(key);   // (most recent last)
      this.cache.set(key, m);
      if (m && m.color !== r.color) Object.assign(m, { color: r.color, url: this.makeUrl(m.bits, m.w, m.h, r.color) });
      return m;
    }
    const lane = `${r.id}:${plane}`;
    this.wanted.set(lane, { key, id: r.id, plane, index, color: r.color });
    if (!this.busy.has(lane)) this._next(lane);
    return null;
  }

  _next(lane) {
    const w = this.wanted.get(lane);
    this.wanted.delete(lane);
    if (!w || this.cache.has(w.key)) { this.busy.delete(lane); return; }
    this.busy.set(lane, w.key);
    this.fetchMask(w.id, { plane: w.plane, index: w.index })
      .then((m) => {
        const mask = sliceMaskFrom(m, this.toBits, (bits, width, height) => this.makeUrl(bits, width, height, w.color));
        if (mask) mask.color = w.color;
        this._keep(w.key, mask);
        this.onReady();
      })
      .catch(() => this._keep(w.key, null))   // (not grown yet, or gone: drawn without it)
      .finally(() => this._next(lane));
  }

  _keep(key, m) {
    this.cache.set(key, m);
    while (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value);
  }
}
