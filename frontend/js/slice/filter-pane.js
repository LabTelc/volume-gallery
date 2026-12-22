// The right pane of the Filter layout: the filtered copy of the slice the left (original) pane shows.
//
// It is a slice Pane (slice-views.js) that never loads anything: its picture comes from the original pane (the
// image that pane already holds, see FilterView) or from stage 1's result, and it draws it with the ordinary
// display shader (stage 2), plus the display effects. Because it shows the same plane with the same geometry and
// reads the same per-axis view (state.views[axis]), zoom and pan are linked to the original pane without any code
// of its own; its input (zoom, pan, the lock) is the Pane's.
//
// The Pane class is passed in (defineFilteredPane(Pane)) rather than imported: slice-views.js imports the Filter
// layout's controller, so an import back would be a cycle in which this class could be defined before Pane is.

import { tn, tr } from "../i18n.js";
import { effectUniforms } from "./filter-chain.js";
import { absView, textureFormatFor } from "./geometry.js";
import { needsLut } from "./transfer-function.js";

const classes = new WeakMap();

/** The FilteredPane class for a given Pane class. */
export function defineFilteredPane(Pane) {
  if (classes.has(Pane)) return classes.get(Pane);

  class FilteredPane extends Pane {
    /**
     * @param {import("./slice-views.js").SliceViews} views
     * @param {"xy"|"xz"|"yz"} axis
     * @param {HTMLElement} el
     * @param {import("./filter-view.js").FilterView} ctl
     */
    constructor(views, axis, el, ctl) {
      super(views, axis, el);
      this.ctl = ctl;
      // what the GPU draws: the original's texture or the filtered one (renderer.draw takes a pane-like object)
      this.view = { texture: null, plane: null, uniforms: this.gpu.uniforms, bindGroups: new Map() };
      el.classList.add("slice-pane-filtered");
      const title = el.querySelector(".slice-title");
      title.textContent = tr("Filtered");
      title.removeAttribute("style");
      title.title = tr("The slice on the left, through the filter chain (display only: the data is not changed)");
      title.insertAdjacentHTML("afterend", `<span class="filter-badge" title="${tr("Only the picture is filtered: values under the pointer, exports and measurements use the original data")}">${tr("Display only")}</span><span class="filter-count"></span>`);
      this.countEl = el.querySelector(".filter-count");
      this.visible = true;
      el.dataset.visible = "1";
      this.resize();
    }

    /** The image the original pane holds (hover reads the raw value from it). */
    get shown() {
      return this.ctl?.source?.shown ?? null;
    }
    set shown(_) { /* (it is always the original's) */ }

    setAxis(axis) {
      this.axis = axis;
      this.views.requestRender();
    }

    setVisible() { /* always on while the Filter layout is */ }
    sync() { /* never loads: see FilterView */ }
    prefetch() { /* (nor does it prefetch) */ }

    draw() {
      if (!this.visible) return;
      const st = this.state;
      const { dpr } = this.size;
      const ppv = this.ppv();
      const pic = this.ctl.picture(); // { texture, dtype, stride, geom, filtered } or null
      if (pic) {
        if (this.view.texture !== pic.texture) this.view.bindGroups.clear(); // (bind groups hold the texture)
        this.view.texture = pic.texture;
        this.view.plane = { dtype: pic.dtype, stride: pic.stride };
      } else {
        this.view.texture = null;
        this.view.plane = null;
      }
      if (this.view.plane && !textureFormatFor(this.view.plane.dtype)) this.view.plane = null;
      const tg = pic?.geom ?? st.paneGeom(this.axis);
      const fx = effectUniforms(this.ctl.effects); // (contour lines, relief, tone curve, equalise: this pane only)
      // relief: the shader works in texels; a texel is this many finest voxels
      const finest = Math.min(st.spacing.x, st.spacing.y, st.spacing.z) || 1;
      this.views.renderer.draw(this.view, this.ctx.getCurrentTexture().createView(), this.format, {
        width: this.canvas.width,
        height: this.canvas.height,
        extent: { u: tg.width, v: tg.height },
        view: absView(st.views[this.axis], tg),
        ppv: { u: ppv.u * dpr, v: ppv.v * dpr },
        flip: st.flips[this.axis],
        window: st.window,
        invert: st.invert,
        gamma: st.gamma,
        lut: needsLut(st.tf),
        ...this.views.filterDisplayOptions(),
        contours: fx.contours,
        relief: fx.relief,
        reliefAngle: fx.reliefAngle,
        tone: fx.tone,
        toneContrast: fx.toneContrast,
        toneMidpoint: fx.toneMidpoint,
        equalise: fx.equalise,
        voxelsPerTexel: (tg.pixel / finest) * (pic?.stride ?? 1),
        // orientation colouring: hue and saturation from its own texture, only over the filtered picture it was made for
        orientation: pic?.filtered ? this.ctl.orientation : 0,
      });
      this.drawOverlay(ppv);
      this.updateHeader();
      const n = this.ctl.activeCount();
      const text = this.ctl.bypass ? tr("bypassed") : n ? tn(n, "{n} filter", "{n} filters") : tr("no filters");
      if (this.countEl.textContent !== text) this.countEl.textContent = text;
    }

    dispose() {
      // (the textures it draws belong to the original pane and to the pipeline: only its own buffer goes)
      this.view.texture = null;
      this.view.bindGroups.clear();
      super.dispose();
      this.el.classList.remove("slice-pane-filtered");
    }
  }

  classes.set(Pane, FilteredPane);
  return FilteredPane;
}
