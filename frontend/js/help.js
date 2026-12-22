// The gallery's help. One source of truth, used in three places:
//   * the Help page (/help.html, "Help" in the side menu): every topic that applies to the user's role;
//   * short notes at the top of the other pages, each describing its part in a sentence or two and
//     linking to the matching topic on the Help page (pageHint);
//   * a floating, non-modal panel in the viewers (toggleHelpPanel): it shows the viewer's topic, can
//     be moved and resized, and does not block the viewer.
// The content depends on the signed-in user's role: readers get the viewing basics, editors also see
// uploading and managing, admins also see user management. Rendering-engine credits are shown to everyone.
// The desktop edition (one local admin, this computer only) leaves out users, sharing, share links and the account.
//
// Self-contained on purpose (no imports), so the version query string of api.js does not matter here.

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const ext = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;

// Add or change an engine here. `refs` are links, `papers` are plain citations.
const ENGINES = [
  {
    name: "kiln-render",
    usedFor: "CT volumes",
    text: "A WebGPU-native, out-of-core volume renderer. It streams large kiln sharded binary datasets over HTTP into a fixed-size " +
          "GPU cache, using virtual texturing and compute-shader ray marching, so volumes much larger than the GPU memory " +
          "can still be explored interactively. This gallery uses a patched build.",
    refs: [
      ["https://github.com/MPanknin/kiln-render", "kiln-render on GitHub (M. Panknin)"],
      ["https://dev.to/mpanknin/kiln-webgpu-native-out-of-core-volume-rendering-for-multi-gb-datasets-2alb", "Kiln: WebGPU-Native Out-of-Core Volume Rendering for Multi-GB Datasets"],
      ["https://github.com/MPanknin/kiln-render", "kiln-render sharded binary format"],
    ],
    papers: [],
  },
  {
    name: "3DHOP and Nexus",
    usedFor: "Meshes",
    text: "3DHOP (3D Heritage Online Presenter) is the web viewer. Uploaded meshes are converted to Nexus, a multiresolution " +
          "format that is streamed and refined on demand, so even very large meshes open quickly.",
    refs: [
      ["https://github.com/cnr-isti-vclab/3DHOP", "3DHOP on GitHub (Visual Computing Lab, CNR-ISTI)"],
      ["https://github.com/cnr-isti-vclab/nexus", "Nexus on GitHub (Visual Computing Lab, CNR-ISTI)"],
    ],
    papers: [
      "Potenziani, M., Callieri, M., Dellepiane, M., Corsini, M., Ponchio, F., Scopigno, R. (2015). 3DHOP: 3D Heritage Online Presenter. Computers & Graphics 52, 129\u2013141.",
      "Ponchio, F., Dellepiane, M. (2016). Multiresolution and fast decompression for optimal web-based rendering. Graphical Models 88.",
    ],
  },
  {
    name: "Potree and PotreeConverter",
    usedFor: "Point clouds",
    text: "Potree is the web viewer for large point clouds. Uploaded files are converted with PotreeConverter into an " +
          "octree that the viewer loads progressively, showing more detail as you zoom in.",
    refs: [
      ["https://github.com/potree/potree", "Potree on GitHub"],
      ["https://github.com/potree/PotreeConverter", "PotreeConverter on GitHub"],
    ],
    papers: [
      "Sch\u00fctz, M. (2016). Potree: Rendering Large Point Clouds in Web Browsers. Master\u2019s thesis, TU Wien.",
      "Sch\u00fctz, M., Ohrhallinger, S., Wimmer, M. (2020). Fast Out-of-Core Octree Generation for Massive Point Clouds. Computer Graphics Forum 39(7).",
    ],
  },
];


const DESKTOP_INTRO = "This is the <strong>desktop edition</strong>: the gallery runs on this computer, from the disk it is on. Everything on the disk is yours to view, add to and manage; there are no user accounts and nothing is shared over the network.";
// The read-only viewer of the desktop edition (getRole() is "reader" there).
const VIEWER_INTRO = "This is the <strong>viewer</strong> of the desktop edition: the gallery runs on this computer and shows the data on the disk it came on. You can open and explore every item, save views and animation paths, sort items into your own folders and export TIFF stacks, images and PDF reports. The data itself cannot be changed or deleted here.";

const ROLE_INTRO = {
  reader: "You are signed in as a <strong>reader</strong>. You see the items an editor or administrator has shared with you and can view them. Meshes can be downloaded only if that was allowed for you.",
  editor: "You are signed in as an <strong>editor</strong>. You see every item in the gallery, can upload new ones and manage existing ones.",
  admin: "You are signed in as an <strong>administrator</strong>. You can do everything an editor can, and you also manage the user accounts.",
};

function overview(role, branding, desktop) {
  const about = (branding.about || "")
    .split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => `<p>${esc(p)}</p>`).join("");
  const empty = desktop && role === "reader"
    ? "If the gallery is empty, there is no data on this disk."
    : role === "reader"
    ? "If the gallery is empty, nothing has been shared with you yet: ask an editor or administrator."
    : "If the gallery is empty, use <strong>Upload</strong> in the side menu to add the first item.";
  return `${about}
    ${desktop ? `<p>${role === "reader" ? VIEWER_INTRO : DESKTOP_INTRO}</p>` : `<p><span class="help-role">${esc(role)}</span></p>
    <p>${ROLE_INTRO[role] || ROLE_INTRO.reader}</p>`}
    <p>The gallery lists three kinds of items. Each row shows a thumbnail, or a label when there is none:</p>
    <ul>
      <li><strong>CT</strong>: a volume (a 3D scan), shown as a volume rendering and as slices.</li>
      <li><strong>MSH</strong>: a 3D mesh model.</li>
      <li><strong>PTS</strong>: a point cloud.</li>
    </ul>
    <p>Click a title to open an item; in the <em>List</em> layout a click anywhere on its row does the same (Ctrl or \u2318 opens it in a new tab). ${empty}</p>
    <p>Above the list you can <strong>search</strong> (title, description, slug and tags), choose the <strong>type</strong> of item to show, and <strong>sort</strong> by newest, oldest, name, type or status. <strong>Group by</strong> chooses how the list is laid out: <em>By folder</em> (the default) shows one folder at a time with a path above it, <em>Flat list</em> shows everything in one list, and <em>By type</em> separates volumes, meshes and point clouds. <strong>Layout</strong> switches between <em>List</em> (rows with a description and tags) and <em>Squares</em> (a card per item with its thumbnail, filling the width of the page; the title is the link, and Manage and the \u22ef menu appear when you point at a card). A project\u2019s datasets can be shown without opening it: in the list, the arrow at the left of its row lists them under it; in the squares, the button at the bottom right of its card shows them as small squares inside the card (press it again to see the project\u2019s picture). Each opens its viewer. A search always looks through every folder. Click a tag on an item, or in the tag bar, to show only the items that have it; click it again to undo. Your choices are remembered in this browser.</p>
    <p>An item that is still being prepared shows a <em>processing</em> badge and cannot be opened until it is done. The list updates by itself. A <em>failed</em> item shows the reason in red${role === "reader" && !desktop ? "; ask an editor to upload it again" : ""}.</p>`;
}

function volumeViewer(desktop) {
  return `<p>Open a CT item to see the volume in 3D. Drag with the left button to turn it freely, in any direction and over the poles, and scroll (or pinch) to zoom. Hold <code>Shift</code> and drag sideways to roll it about the viewing direction; drag with the right button to pan. The <strong>Volume controls</strong> panel has everything else.</p>
    <ul>
      <li><strong>Layout</strong> (3D, Quad, XY, XZ, YZ): the 3D view only, the 3D view with the three slice views, or one slice plane. XY steps through slices along Z, XZ along Y and YZ along X.</li>
      <li><strong>Render mode</strong>: <em>DVR</em> (direct volume rendering) shows the volume semi-transparent, shaped by the transfer function. <em>MIP</em> (maximum intensity projection) shows the brightest value along each line of sight. <em>ISO</em> shows a solid surface at the chosen threshold.</li>
      <li><strong>Transfer function</strong> (colour and opacity curve): click to add a point, drag a point to move it, double-click a point to remove it. The dark area behind the curve is a histogram of the volume\u2019s intensities (logarithmic height), so you can see where the data is. It is missing for volumes whose histogram has not been computed yet. <em>Undo</em> and <em>Redo</em> under the curve (or Ctrl/Cmd + Z and Ctrl/Cmd + Shift + Z after you have clicked in the editor) step back and forward through your changes to the colours, the curve, and in the 3D view also the density. A whole drag counts as one step. The slice views have their own transfer function with its own undo.</li>
      <li><strong>View</strong>: choose which axis points up (this also resets the view), switch <em>Free rotation</em> off to get a turntable that keeps that axis upright, and show a wireframe, axes or a <em>scale bar</em>.</li>
      <li><strong>Crop</strong> removes parts of the volume. The <em>Box clip</em> sliders (Clip X / Y / Z) cut the volume open: only the part between the two handles on each axis stays. In the 3D view you can also remove parts with a <em>Plane</em>, a <em>Cube</em>, a <em>Cylinder</em> or a <em>Sphere</em>. Switch a shape on, then choose whether it removes its inside (a hole is cut) or its outside (only the inside stays); the plane removes one side of itself. Position, size and rotation are sliders (positions are shown in voxels, sizes as a percentage of the longest side of the volume). You can also edit a shape with the mouse: under <em>Mouse in the 3D view</em> (or with the <em>View / Crop edit</em> switch in the corner of the 3D view) choose <em>Edit crop shape</em>, pick <em>Move</em>, <em>Rotate</em> or <em>Scale</em> and drag in the 3D view &ndash; arrows, rings or squares act on one axis, a drag anywhere else moves in the screen plane, turns like a trackball or scales all sizes together. The sliders follow the mouse and the other way round. In this mode the left button edits the shape while the right button and the wheel still move the camera; <em>Move the view</em> or Esc gives the left button back to the camera. The ruler and crop editing are exclusive. Several shapes can be on at once; each removes its own part. Crop affects the 3D view only, not the slice views, and 3D points do not land on what is cropped away.</li>
      <li><strong>Slice views</strong> (Quad, XY, XZ, YZ): drag the cursor (the small circle where the crosshair lines cross) to move it &ndash; a click elsewhere does not move it &ndash; scroll to step through the slices (hold Shift for steps of 10), Ctrl + scroll to zoom, drag with the right or middle button (or Shift or Space + drag) to pan, double-click a view (the 3D view too) to maximise it, and double-click again to bring the other views back. The reset button in the corner of a slice (or <code>r</code>) resets its zoom and pan. Arrow keys move the cursor, <code>i</code> inverts. The <em>Slice views</em> section of the control panel sets the colour map and crosshairs. While only slices are on screen, the 3D render controls are hidden.</li>
      <li><strong>Tilting the planes</strong>: drag a coloured crosshair line in any slice pane to turn the three planes about the cursor (hold Shift for 15° steps); the other panes then show the tilted planes, and the planes turn in the 3D view too. Use <em>Reset to axis-aligned</em> under <em>Slice views</em> to level them again, or set the three angles with the sliders there. A tilted pane shows <em>tilted</em> in its title; stacks can be played or saved only for panes along their own axis.</li>
      <li><strong>Thick slices</strong>: under <em>Slice views</em>, <em>Projection</em> makes each slice view show, instead of the one slice through the cursor, the <em>Mean</em>, <em>Median</em> or <em>Maximum</em> of several slices around it (<em>Slices</em>: 2 to 64, centred on the cursor&rsquo;s slice, one voxel apart across the view; for a view along its own axis these are the slices of the stack, for a tilted view planes parallel to it). The maximum shows thin bright structures that run through the slab, the mean and the median smooth noise (the median keeps edges sharper). Near a face of the volume only the slices inside it are combined. A slice view that shows a thick slice says so at its bottom, the value under the pointer is the combined one, saved images are of the thick slice, and the setting is part of the link and of saved views. Each slice of a slab is loaded like a single slice, so a thick slice takes longer to fill in, especially on a slow connection.</li>
      <li><strong>Tools</strong> (top bar): <em>Compare</em> lists the comparisons of this volume with others of its project (editors can make one); <em>Filter</em> opens the Filter layout below (choose it again, or a layout, to leave it); <em>Create mesh</em> opens a panel that makes a mesh dataset from a range of intensities, previewed as a tint in the slice views (it opens the Quad layout when no slice is on screen), with the server&rsquo;s estimate of the triangles, pieces and time before you create it; <em>Regions</em> lists the named 3D regions of the volume (see below).</li>
      <li><strong>Regions</strong> (the <em>Regions</em> list of <em>Measure &amp; regions</em>): named regions saved with the volume, each with a colour, a description and the statistics of the voxels inside it (voxels, volume, mean &plusmn; SD, min &ndash; max, median). <em>Slice regions</em>: <em>Rectangle</em> and <em>Ellipse</em> (drag in a slice pane), <em>Polygon</em> (click its corners; click the first one again or press <code>Enter</code> to close it, <code>Backspace</code> takes one back) and <em>Grow</em> are drawn on one slice; <em>XY slice</em> and <em>Thickness</em> in the panel move it to another slice and extend it through that many slices, centred on it (the panes across it show it as a band; its statistics add the area, perimeter and equivalent diameter). <em>Regions in 3D</em>: choose <em>Box</em> and drag a rectangle in a slice pane (the box is as deep as it is wide), or <em>Sphere</em> / <em>Cylinder</em> and drag from the centre outwards (a cylinder lies along that pane&rsquo;s normal); <code>Esc</code> stops drawing. <em>Grow</em>: click a voxel in a slice pane; the region takes in the voxels of that slice connected to it whose values are on its side of Otsu&rsquo;s threshold (worked out around the click), shown at once as a yellow preview. <em>Tolerance</em> moves the threshold (to the right: more), the range can also be typed, and <em>Corners connect</em> lets voxels join through their corners; click elsewhere to start again. <em>Save on this slice</em> keeps it on that slice (the server grows it again on the voxels and measures it; the panes across it show where their slice crosses it). <em>Grow in 3D</em> grows it from the same voxel with the same range through the whole volume, at the level chosen (coarser: faster), as a task on the Queue page; <em>Limit</em> stops it when it would have more voxels than that (it has leaked out of the object). Each pane then shows its own slice of the region; a new range or limit grows it again. Each pane shows how its slice cuts the regions. Click the dot in the middle of a region to select it; drag that dot to move it, or the squares on its sides to move one face. The panel also has the centre and size in voxels, the shape (a cylinder&rsquo;s axis), the name, colour and description. Statistics are computed at full resolution (or a coarser level for speed) when a small region is made or changed, and with <em>Compute</em> otherwise; a large region&rsquo;s run is a task on the Queue page. The eye hides a region in your viewer only; <em>Shown when the volume opens</em> is its default for everybody. Everybody who can see the volume sees its regions; people with an account add them and change their own (editors: all). <em>Download CSV</em> saves the list with the statistics. The regions stay drawn after the panel closes, without handles. The round handle above a selected shape turns it (<em>Turn</em> in the panel gives the angles). <em>Import&hellip;</em> brings back files exported here (one region, or the ZIP of <em>Export all</em>) with their names and colours, as fixed voxels, places a <em>VG object</em> (an export format that saves a shape by its position and size: it imports into any dataset as an editable shape; choose <em>VG objects</em> beside <em>Export all</em> for every shape in one file), or makes a region of every label of a label volume (TIFF, a ZIP of TIFF slices, NRRD or 3D Slicer <code>.seg.nrrd</code>, NIfTI) as large as the volume or one of its levels. <em>Export</em> downloads a region as NRRD or as a ZIP of TIFF slices; <em>Export all</em> saves every region as OME-Zarr labels. <em>Create mesh&hellip;</em> makes a mesh of the voxels inside the region. <em>In 3D</em> draws the regions inside the 3D view (as surfaces, or tinting the material inside them); material in front hides a region inside the sample, so lower the density or opacity, or crop, to see it.</li>
      <li><strong>Filter view</strong> (<em>Tools &rsaquo; Filter</em>): the original slice on the left, a filtered copy on the right and the filter panel between them (below 900&nbsp;px wide they are stacked). The filtering is for viewing only: the data, the value under the pointer (marked <em>raw</em>, read from the original in both panes), exports and measurements are never filtered. Both panes show the same slice with the same zoom, pan, window and colours; a small ring marks the pointer in both, so a detail can be compared. The <em>padlock</em> in the left pane&rsquo;s title (or <code>L</code>) locks the slice, and it is locked every time the layout opens or its plane changes: scrolling, the arrow keys, dragging, the touch tools that move the slice and double-click are then ignored in both panes (a short message says so), while zoom (Ctrl + scroll, pinch), pan and reset view still work. The <em>Position</em> fields of the control panel, saved views and links still change the slice. In the panel: choose the plane (XY, XZ, YZ); <em>Auto window (all panes)</em> sets the window of every slice view to the 0.5 to 99.5 percentile of the original slice (<em>Full range</em> goes back); <em>Add filter</em> appends a filter to the chain, which runs from top to bottom. Each card has a grip to drag it (or Alt + &uarr; / &darr;, or its small arrows), a switch, settings with a slider and a number, <em>Reset</em>, collapse and remove. Filters: <em>Median</em> (3&times;3, 5&times;5, 7&times;7: speckle and hot pixels), <em>Gaussian blur</em> (radius &sigma; in voxels), <em>Sharpen 3&times;3</em>, <em>Unsharp mask</em> (amount, radius, and a threshold in percent of the window width that spares small differences such as noise) and <em>Flatten background</em> (removes slow brightness changes over a radius of 20 to 400 voxels by subtracting or dividing a heavily blurred copy, keeping the mean level). More filters: <em>Edge-preserving smooth</em> (bilateral: one strength, or radius and range under <em>Advanced</em>), <em>Guided filter</em> (smooths flat areas, keeps edges above its threshold), <em>Local contrast (CLAHE)</em> (adaptive equalisation over the slice&rsquo;s own 0.5 to 99.5 percentile range, independent of the window), <em>Multi-scale detail</em> (gains for fine, medium and coarse detail; all 1 leaves the slice unchanged), <em>Flatten background</em> with the <em>Rolling ball</em> method, <em>Ring suppression</em> (ring artefacts of the scan; axial XY slices only: <em>Pick centre</em>, then click the rotation axis in a pane, which does not move the slice) and <em>Destripe</em> (the same artefacts as straight stripes in XZ and YZ). Filters marked <em>Cached</em> take a moment once per slice or setting; panning and zooming stay instant. The <em>Slab</em> card at the top combines 1 to 31 neighbouring slices (average, maximum, minimum, or median of up to 9) before the filters; the extra slices are downloaded (shown with a progress bar and <em>Cancel</em>; on a slow connection each one is a real download), the left pane stays one slice, and very large slices limit the thickness. The <em>Analysis view</em> card at the bottom shows one of <em>Edge map</em>, <em>Outlines (LoG)</em>, <em>Local variance</em>, <em>Band-pass (DoG)</em>, <em>Canny edges</em> (thin, connected edges; thresholds in percent of the slice&rsquo;s strong gradients), <em>Ridge enhancement</em> (vessels, fibres and cracks of a chosen width; needs <em>Apply</em>) or <em>Orientation colouring</em> (the colour shows the local direction of the structures, its strength how clearly they have one; the colour table is not used in the right pane while it is on), placed inside the window so it is visible for any data, blended with the chain&rsquo;s output by <em>Blend</em>; changing the window redraws only this view. Sizes are in voxels of the finest spacing; on a coarse slice a size smaller than a pixel does nothing. <em>Reset all</em> removes every filter and switches the display effects off, <em>Bypass all</em> shows the original on the right while keeping the chain. <em>Display effects</em> are applied while drawing, after the window: <em>Zoom interpolation</em> (pixel, smooth or sharp bicubic when zoomed in) and <em>Clipping indicator</em> (values below the window blue, above it red) affect both panes; <em>Iso-contour lines</em>, <em>Relief shading</em>, <em>Tone curve</em> (sigmoid, log or square root) and <em>Equalise histogram</em> (spreads the values inside the window evenly, blended by its strength) the right one. Some filters are marked <em>Apply</em>: <em>Non-local means</em>, <em>Anisotropic diffusion</em>, <em>Total-variation denoise</em>, <em>Deconvolution (Richardson-Lucy)</em> and its regularised form, and the ridge view. They are too slow to follow every change, so they run only when you press <em>Apply</em>, on the visible area (or the whole slice when it is small), with a progress bar and <em>Cancel</em>; the filters after them keep running live on their result. Until then, and when the result is <em>stale</em> (another slice, a changed setting, or the view moved outside the applied area: the card says which), the filter is skipped and the card offers <em>Apply again</em>. Their strength is relative to the slice&rsquo;s noise, shown in the panel as <em>Noise &sigma; about N</em>. Each of them shows a warning of what it can do wrong; deconvolution in particular can create ringing, amplify noise and invent fine detail. <em>Van Cittert</em> is a quick deconvolution that is not Apply. On the deconvolution cards, <em>Measure blur from an edge</em> sets &sigma; for you: drag a short line across one sharp edge in the left pane (it does not move the slice, even when locked; Esc stops); the card plots the edge and the fitted blur, or says why it could not fit. All filters are display aids: measurements, the value under the pointer and raw exports always use the original values. <em>Save image</em> can save the slice <em>with filters</em> (as the right pane shows it, at full resolution; the file name ends in <code>_filtered</code>; <em>Apply</em> filters and the ridge view are left out, and the dialog names them); raw values and the TIFF stack are never filtered. The filters run on the graphics card once per slice and setting, so panning, zooming and changing the window stay fast; while a new slice loads the right pane keeps the last filtered picture. The chain is kept while the page is open, not in links or saved views (the link keeps the layout and the plane). The ruler and the crosshairs are not available in this layout.</li>
      <li><strong>Scale bar</strong>: shown in the 3D view and in each slice, with its own switch for both. It assumes the voxel spacing stored with the volume is in micrometres. In 3D it is exact for what is at the centre of rotation, since parts nearer to you are drawn larger.</li>
      <li><strong>Advanced</strong>: <em>Render scale</em> trades sharpness for speed, <em>Adaptive detail (LOD)</em> uses coarser data where it makes no visible difference, <em>Max detail level</em> limits the resolution that is streamed (0 is full resolution), and <em>VRAM allocation</em> sets how much graphics memory may cache the volume.</li>
${desktop ? "" : `      <li><strong>Copy link</strong> copies a link to exactly this view. Whoever opens it must sign in and have access to the item.</li>`}
      <li><strong>Save image</strong> saves what you see as an image file: the 3D render or any slice that is on screen. Formats are PNG, JPEG, WebP and TIFF. The 3D render is drawn at render scale 1.00 once the view has finished loading, using the Max detail level you have set (choose 0 under Advanced for the finest detail). A slice is saved at the full resolution of the data, one pixel per voxel, however far you are zoomed; choose <em>Whole slice</em> or <em>Visible area only</em>. Window, colours and orientation are those of the view. As TIFF a slice can also be saved as <em>raw voxel values</em> (8 or 16 bit, or 32 bit float), without window or colours, for measuring in other software. The panel stays open while you move on, and you can drag it by its title.</li>
      <li><strong>On a touch screen</strong> the slice views take one finger or two. <em>Drag</em> the cursor with the &#x2316; tool to move it (a tap elsewhere does not), <em>double-tap</em> to maximise the slice or bring the other views back. <em>Pinch</em> to zoom and <em>drag with two fingers</em> to pan, at the same time. What <em>one finger dragging</em> does is chosen with the buttons at the right edge of each slice: &#x2316; drags the crosshair (start on it), &#x2725; pans, &#x2195; scrolls through the slices (drag up for the next one). The choice is remembered. The small buttons in the corner of a slice (reset, maximise) are always shown on a touch screen.</li>
      ${desktop ? `<li><strong>Saved views</strong> saves the view you have (camera, render mode, transfer function, window, clipping, crop shapes, detail level and the slice position, with a small picture) so you can come back to it: click a saved view to restore it. The camera glides there when only the camera differs; other settings rebuild the view. Saved views are kept on the disk with the volume; the number you can keep per volume is limited. Saved views can be used in animations: in a camera path, <em>+ Saved view</em> adds its view (camera, and clipping, cropping and transfer function if it has them) to the timeline, and a turntable can <em>Start from</em> a saved view.</li>` : `      <li><strong>Saved views</strong> saves the view you have (camera, render mode, transfer function, window, clipping, crop shapes, detail level and the slice position, with a small picture) so you can come back to it: click a saved view to restore it. The camera glides there when only the camera differs; other settings rebuild the view. Every saved view is kept in your account and is private to you until you tick <em>Public</em> (or press <em>Make public</em>); a public saved view can be opened by everybody who can see the volume. <em>Link</em> copies a plain link that opens the volume on that view for anybody who may open the saved view (a private one opens only for you, so make it public to share it). Editors and administrators can also make a short <em>/s/</em> link to a saved view, which opens it without signing in: <em>/s/</em> opens a small dialog to make it, or, once it has one (the button shows ✓), to copy or delete it. A saved view has one short link at most. Deleting a saved view disables its short links, and you are told how many before you confirm. The number of saved views you can keep per volume is limited by the server. Saved views can be used in animations: in a camera path, <em>+ Saved view</em> adds its view (camera, and clipping, cropping and transfer function if it has them) to the timeline, and a turntable can <em>Start from</em> a saved view.</li>`}
      <li><strong>Measure &amp; regions</strong> (the <em>Measure</em> button, <em>M</em> in a slice view, or <em>Tools &rsaquo; Measure &amp; regions</em>): one panel. Its tool bar is grouped: <em>Distance</em>, <em>Angle</em>, <em>Path</em> (measurements) | <em>Rectangle</em>, <em>Ellipse</em>, <em>Polygon</em>, <em>Grow</em> (regions on a slice) | <em>Box</em>, <em>Sphere</em>, <em>Cylinder</em> (regions in 3D) | <em>Note</em>; a tool stays chosen until <code>Esc</code> or its button again, and the line under the bar says what the clicks do. Below are three lists with the same rows (eye, mark or colour, name, value or statistics): <em>Measurements</em>, <em>Regions</em> and <em>Notes</em>. Closing the panel turns the tools off; what was drawn stays. Slice regions that came with an older link or saved view are listed here with <em>Save as regions</em> (one saved before is not saved twice); a share-link guest draws them here, in the viewer only. For a distance, with the ruler on, click a first point and a second point: in a slice view you can also press, drag and release, or tap twice on a touch screen (choose the ruler in the touch tools); in the 3D view click (dragging still rotates). Each measurement shows its length in the units of the volume (micrometres when the volume does not say) and in voxels. Drag an end to move it, <em>Esc</em> cancels the first point, <em>Delete</em> removes the selected item, and the panel lists them (select, show or hide, jump the slice cursor to it, delete, copy or download as CSV with the same column names as the regions&rsquo; CSV). A measurement can join points on different slices: scroll to another slice before the second click; a slice that holds only one end shows a dashed line and an arrow. Measurements, slice regions and notes are part of the link and of saved views.
        <br />In the 3D view, <em>3D points</em> chooses where a click lands: <em>On the volume</em> (the default) finds where the line of sight first meets what the view shows: the surface at the iso value, the brightest point in maximum-intensity mode, or the point where the opacity curve first lets it through, honouring the window and the clipping planes. It works from a coarse copy of the volume that is loaded when the ruler is turned on (a small part of the data), so such a point is only accurate to about half a coarse voxel; the accuracy is shown with the measurement, and you can fine-tune an end in a slice view. <em>On the slice planes</em> places points exactly on the three slice planes shown in the 3D view (move them with the cursor).</li>
      <li><strong>Animate</strong> opens the animation timeline along the bottom of the page. Choose <em>Camera path</em>, <em>Turntable</em> or <em>Slice sweep</em> at its left. A <em>camera path</em> is laid out in time: each view is a diamond on a time axis, and each view can carry four things, shown on four rows: the <em>View</em> (camera), the <em>Clipping</em> planes, the <em>Cropping</em> (the crop shapes that are switched on: plane, cube, cylinder, sphere) and the <em>Transfer function</em> (colours, opacity curve, window and density). Between two views the camera glides, the clipping box slides, the crop shapes move, turn and resize, and the transfer function blends, so a path can cut into the volume, sweep a cutting sphere through it, or fade one structure out and another in. A crop shape that only one of two views has, or whose side (inside or outside) differs, switches half way between them. A thing a view does not carry is left as it is. The timeline is a narrow strip with four tabs: <em>Timeline</em>, <em>Settings</em>, <em>Render</em> and <em>Saved</em>.
        <br />To build a path, turn the 3D view, move the playhead to the time you want and press <em>+ Add current view</em> (tick or untick <em>Clipping</em>, <em>Cropping</em> and <em>Transfer function</em> to choose what it records); change the view and add the next one. <em>+ Saved view</em> adds one to the path. Drag along the time axis to scrub: the view shows that moment. Drag a diamond to retime a view; click it to select it and use the panel beside the axis to take the current camera, clipping, cropping or transfer function again, to clear one of them from it (<em>Clear</em> leaves it as it is on the way there; <em>Take current</em> with no crop shape switched on makes the view an uncropped one), to rename it or to remove it (Delete also removes the selected view; the arrow keys nudge it). <em>Back to my view</em> undoes a scrub. <em>Turntable</em> circles the camera about an axis (a full turn loops): the up axis, the X, Y or Z axis of the volume, or an axis of the current view (screen vertical, screen horizontal or the line of sight), all of those through the centre of the volume. <em>Slice sweep</em> scrolls one slice view from one slice to another, one slice at a time and without fetching ahead.</li>
      <li><strong>Render animation</strong> (the <em>Render</em> tab) renders a video or an image sequence at the size you choose (up to 4K). Every 3D frame is drawn only once all the data it needs has loaded and the image has settled, so a long animation takes minutes: keep the tab in front while it runs. Save as an H.264 MP4 (Chrome, Edge and other browsers with video encoding) or as a zip of PNG, TIFF or JPEG images, which you can turn into a video with ffmpeg; very large sequences are split into several zips. The 3D frames use your Max detail level, so set it to 0 under Advanced for the finest detail. Access to the data is renewed automatically while an animation (or a 3D export) runs; if renewing fails, the frames rendered so far are saved. Afterwards the view, clipping, cropping and transfer function are put back as they were.</li>
      <li><strong>Play</strong> (\u25b6 on the timeline) runs the animation live from the playhead and keeps looping for as long as the page is open, for a display or a demonstration. <em>At the end</em> chooses between stopping, going back to the start and going back and forth. <em>Load the data of the whole path first</em> steps through the 3D path once so that the loops are smooth; if the data does not fit in graphics memory the bar over the view says so. That bar pauses and stops playback (it fades out after a few seconds), and by default touching the view pauses it. Stopping puts the view back as it was. Use the Fullscreen button for a clean display. Access to the data is renewed in the background, so it can run for hours.</li>
      ${desktop ? `<li><strong>Saved paths</strong> (the <em>Saved</em> tab): <em>Save path</em> keeps the animation (with the times, clipping, cropping and transfer function of each view) on the disk with the volume. <em>Load</em> puts a saved path back on the timeline and <em>Play</em> plays it. Saving under the name of a path you already have replaces it. The number of paths you can keep per volume is limited.</li>` : `      <li><strong>Saved paths and links</strong> (the <em>Saved</em> tab): <em>Save path</em> keeps the animation (with the times, clipping, cropping and transfer function of each view) in your account, private to you until you tick <em>Public</em> (or press <em>Make public</em>): then everybody who can see the volume can load and play it. <em>Copy link</em> gives a link that plays it by itself for anybody who may play it (a private path only for you, so make it public to share it). Editors and administrators can also make a short <em>/s/</em> link to a path, which plays it without signing in (<em>/s/ link</em> opens the same dialog; one link per path). Deleting a path disables its short links, and you are told how many before you confirm. The number of paths you can keep per volume is limited by the server. <em>Copy link to this animation</em> puts the animation itself in the link, so anybody can play it without it being saved anywhere (a very long path may not fit; save it then). The clipping planes of the view you have are in the address of the page as well. Stopping removes the autoplay from the address.</li>`}
      <li>The <strong>description</strong> under the title is clipped when it is long: click it to read all of it in a small panel that does not block the view.</li>
      <li><strong>Open mesh</strong> appears when a mesh is attached to the volume, and <strong>Open project</strong> when the volume belongs to a project. <strong>Fullscreen</strong> enlarges the view, and <strong>Help</strong> (far right) shows this text next to the view.</li>
    </ul>
    <h4>Artifacts of out-of-core rendering</h4>
    <p>A large volume is never held in memory as a whole. It is stored as bricks of 64\u00d764\u00d764 voxels at several resolution levels (each level halves the one before it by averaging 2\u00d72\u00d72 voxels), and the viewer streams only the bricks the current view needs into a fixed-size cache in graphics memory: fine ones near the camera, coarse ones further away or while you move. This is what makes very large scans usable, but it produces a few patterns that belong to the display and not to the sample:</p>
    <ul>
      <li><strong>Moir\u00e9 patterns</strong>: wavy, swirling or fan-shaped stripes over anything that repeats regularly, such as lattices, honeycombs, meshes, woven or layered fibres, threads and fine parallel walls. They appear when the period of the structure is close to the spacing at which the image is sampled: the screen pixels, the steps along each ray, or the voxels of a coarse level. The two beat against each other (aliasing). The pattern shifts, shimmers or changes spacing when you rotate or zoom, and it is absent in the slice views.</li>
      <li><strong>Rings, \u201cwood grain\u201d and banding</strong> on smooth, curved or tilted surfaces, especially in ISO mode or with a steep opacity curve. Every ray is sampled in discrete steps, so the surface position is quantised differently for neighbouring rays. The bands follow the camera, not the object. (Ring artifacts of the scanner itself are different: they are circles around the rotation axis and are visible in the XY slices too.)</li>
      <li><strong>Blocky patches and visible brick seams</strong>: square or cube-shaped areas that differ in sharpness or brightness from their neighbours, with straight edges. Neighbouring bricks are at different resolution levels because the finer ones have not arrived yet or do not fit in the cache. Coarser levels are averaged, so they look smoother and lower in contrast.</li>
      <li><strong>Popping and flicker</strong> while moving: areas sharpen suddenly, or alternate between blurry and sharp. The cache is too small for the view, so bricks are dropped and streamed again, or the connection is slow.</li>
      <li><strong>Lost or thinned details</strong> at coarse levels: thin walls, cracks, small pores and fine fibres fade, look thicker or disappear, because averaging lowers their contrast. Do not judge porosity, crack widths or wall thickness from a view that has not finished refining.</li>
      <li><strong>Stair-stepped edges</strong> when <em>Render scale</em> is below 1.00: the image is drawn at a lower resolution and enlarged, so edges look jagged and thin features break up. When you zoom in far enough to see single voxels as blocks, that is the real resolution of the scan.</li>
    </ul>
    <p><strong>How to tell an artifact from the sample.</strong> Hold still and wait for the view to finish refining. Set <em>Render scale</em> to 1.00 and <em>Max detail level</em> to 0 (full resolution) under Advanced, and raise <em>VRAM allocation</em> if it still flickers. Then rotate and zoom a little: something that moves, changes spacing or disappears is an artifact, while a feature of the sample stays attached to the object. The slice views are cut by the server from the stored data, normally at full resolution, so use them to confirm a finding and to measure.</p>
    <p>Artifacts that are in the scan itself (ring artifacts, beam-hardening streaks and cupping, metal streaks, noise, seams between stitched scans) look the same at any zoom and in the slices. The viewer cannot remove them; they have to be corrected during reconstruction.</p>`;
}

function meshViewer(role) {
  const dl = role === "reader"
    ? "<strong>Download</strong> appears only if you were allowed to download the mesh."
    : "<strong>Download</strong> saves the original mesh file (a zip with its texture files, if it came with some).";
  return `<p>Drag with the left button to rotate the model, drag with the right or middle button (or Ctrl + left drag) to pan, and scroll (or pinch) to zoom. <code>H</code> resets the view and <code>Esc</code> switches off the active measuring tool. The toolbar offers:</p>
    <ul>
      <li><strong>Measure</strong>: distances between points on the surface.</li>
      <li><strong>Pick point</strong>: shows the coordinates of a point you click, with a Copy button.</li>
      <li><strong>Plane sections</strong>: cut the model along the X, Y or Z axis, move the plane with the slider and flip its direction.</li>
      <li><strong>Light</strong>: while it is active, dragging moves the light instead of the camera.</li>
      <li><strong>Appearance</strong>: change the background, or paint the whole model in one colour instead of its vertex colours and textures.</li>
      <li>${dl} <strong>Fullscreen</strong> enlarges the view. A mesh attached to a volume has a <strong>Back to volume</strong> button.</li>
    </ul>`;
}

function pointcloudViewer() {
  return `<p>Drag to rotate, scroll (or pinch) to zoom. The points load progressively, so the view sharpens as you get closer or wait a moment. Use the menu button at the top left of the view to show or hide Potree\u2019s side panel (on the right) for point size, colouring and measuring tools. <strong>Fullscreen</strong> enlarges the view.</p>`;
}

function uploading() {
  return `<p>Open <strong>Upload</strong> in the side menu and choose what you are adding:</p>
    <ul>
      <li><strong>TIFF stack (.zip or multiple files)</strong>: single-slice <code>.tif</code>/<code>.tiff</code> files, one per Z position. Slice order follows the filenames naturally (for example <code>slice_0001.tif</code>, <code>slice_0002.tif</code>), so use leading zeros. The server converts the stack to kiln sharded binary with out-of-core processing, then deletes the extracted TIFF files.</li>
      <li><strong>Mesh file</strong>: <code>.stl</code>, <code>.3mf</code>, <code>.ply</code>, <code>.obj</code>, <code>.glb</code> or <code>.gltf</code>. Added to a volume upload, a mesh becomes the volume\u2019s attached mesh.
        <br /><strong>Textures</strong>: a <code>.glb</code> or <code>.3mf</code> holds its texture inside, and an <code>.stl</code> has none. An <code>.obj</code>, a <code>.ply</code> or a <code>.gltf</code> points at image files that are separate, so a <em>Texture files</em> field appears when you choose one: pick the images (and for an OBJ its <code>.mtl</code>, for a glTF its <code>.bin</code>) at the same time. If a mesh has texture coordinates but you give only one image, that image is used as its texture; if no image is found the mesh is shown without a texture, and the conversion log says so. Several textures are packed into one. Textures larger than 8192 pixels are scaled down. The files you add are kept with the mesh, and <strong>Download</strong> then gives a zip of the mesh and them.</li>
      <li><strong>Point cloud file</strong>: <code>.laz</code>, <code>.las</code>, <code>.ply</code>, <code>.xyz</code>, <code>.ptx</code>, <code>.pts</code> or <code>.e57</code>.</li>
    </ul>
    <p>Give every item a <strong>slug</strong> (the short name used in URLs: lowercase letters, digits, <code>-</code> and <code>_</code>, 2\u201363 characters, starting with a letter or digit) and a title. A description and a <strong>thumbnail</strong> (PNG, JPEG or WebP, 5 MB by default) are optional. The title, description, tags and folder can be changed later with <strong>Edit</strong> in the gallery.</p>
    <p>Uploads are processed in the background: you can leave the page and watch the progress in the gallery.</p>`;
}

function organising(desktop) {
  return `<p>Every item has a title, a description and optional tags, and can be filed in a folder. Folders can contain other folders, up to 8 levels deep, and hold any kind of item.</p>
    <ul>
      <li><strong>Manage</strong> on a row (<em>Details</em> on its page) changes the <strong>title</strong>, <strong>description</strong>, <strong>tags</strong> and <strong>folder</strong>. The slug is the name of the item\u2019s folder on the server and cannot be changed.</li>
      <li><strong>New folder</strong> (top right of the gallery) creates a folder inside the one you are looking at. <strong>Edit</strong> on a folder renames it, moves it into another folder or deletes it. Deleting a folder never deletes items: they and its subfolders move up into the folder above.</li>
      <li>Drag a row onto a folder, or onto a folder in the path above the list, to move it there. Drag a folder the same way to nest it. Dropping on <em>Gallery</em> in the path moves it back to the top level.</li>
      <li>Tags are separated by commas and are not case sensitive (<em>Battery</em> and <em>battery</em> are the same tag).</li>
    </ul>
    ${desktop ? "" : "<p>Folders and tags are visible to everybody who can see the items in them: readers see a folder only if it holds something shared with them. Moving an item does not change who has access to it.</p>"}`;
}

function managing(role, desktop) {
  const pick = role === "admin"
    ? "Choose a reader and press <strong>Give access</strong> to share the item with them."
    : "Choosing new readers needs the user list, which only administrators can see: ask an administrator if the picker is empty.";
  return `<p>Press <strong>Manage</strong> on a row to:</p>
    <ul>
      <li>upload, replace or remove the item\u2019s <strong>thumbnail</strong>;</li>
      <li>for volumes, add, replace or remove the <strong>attached mesh</strong>;</li>
      <li>change the item\u2019s <strong>title, description, tags and folder</strong> (see <em>Organising the gallery</em>);</li>
      ${desktop ? "" : `      <li>see who has access and <strong>remove</strong> it (<em>Sharing</em>). ${pick} For meshes you can also allow a reader to download the file;</li>
      <li>create <strong>time-limited share links</strong> that give access without an account. A link can last 1 hour, 24 hours, 7 days, 30 days, 6 months or 1 year, or <strong>never expire</strong>. Any link can be revoked at any time, which is the only way to end a link that never expires;</li>`}
      <li><strong>delete</strong> the item. This removes its data and cannot be undone. A failed upload can be deleted here and uploaded again.</li>
    </ul>
    ${desktop ? "" : "<p>Editors and administrators always see every item. Readers see only the items shared with them.</p>"}`;
}

function userAdmin() {
  return `<p>Open <strong>Users</strong> in the side menu to:</p>
    <ul>
      <li><strong>Add user</strong>: enter a username and choose a role: <em>reader</em> (views what is shared with them), <em>editor</em> (uploads and manages items) or <em>admin</em> (also manages users). The account is created without a password and you get a one-time link to give to the person, who opens it and chooses their own password. Until then the user is shown as <em>waiting for password</em>; <strong>New setup link</strong> makes a fresh link if it expired or got lost;</li>
      <li>change a role from the drop-down in the user\u2019s row;</li>
      <li><strong>Disable</strong> an account (it can no longer sign in) or enable it again;</li>
      <li><strong>Reset password</strong>: makes a one-time link for someone who has forgotten their password. They open it and choose a new one, which signs them out everywhere else. Their old password keeps working until they do, and a link you made earlier stops working. Links expire after 72 hours (<code>VG_PASSWORD_LINK_HOURS</code>) and show only once;</li>
      <li><strong>Delete</strong> an account.</li>
    </ul>
    <p>You cannot change your own role or delete yourself. Change your own password on the Account page.</p>
    <p>Everything done here is written to the <strong>Audit log</strong> (side menu): who created, changed or deleted accounts, made password links, signed in or failed to, uploaded or deleted items, gave or removed access and made share links. It is kept until you delete rows by setting <code>VG_AUDIT_RETENTION_DAYS</code> (days; 0 keeps everything).</p>`;
}

function reports(role, desktop) {
  const edit = (role === "editor" || role === "admin")
    ? `<li><strong>Edit report</strong> opens an editor with a live preview. Write in markdown; the toolbar inserts headings, lists, links and formulas. Formulas are LaTeX between dollar signs (<code>$E = mc^2$</code>) or between <code>$$</code> lines. <strong>Image\u2026</strong> uploads a picture and inserts it (you can also drop or paste one into the text). Raw HTML is not shown. Layout shortcodes such as <code>[doc-tabs]</code>, <code>[doc-details]</code> and <code>[doc-badge]</code> are described in the usage guide (docs/report_shortcodes.md).</li>
      <li><strong>Attach files\u2026</strong> adds any files to the project (a PDF report, raw data, a calibration file). Edit changes a file\u2019s name or description, Delete removes it from the server. <strong>Download all as ZIP</strong> under the list takes every file in one archive; <strong>Export to PDF</strong> can fetch that ZIP as well (tick \u201cAlso download the attachments\u201d).</li>
      ${desktop ? "" : "<li>A share link shows the report too, but lets people take the attachments only if you tick <em>allow download of the attachments</em> when you create it (Manage).</li>"}`
    : "";
  return `<p>Every <strong>project</strong> has a single report and a list of its datasets (volumes, meshes, point clouds): open the project in the gallery, or use the Project button in a volume\u2019s viewer (it opens in a new tab). Somebody who was given only a dataset sees that dataset, not the project.</p>
    <ul>
      <li>The page shows the text its editors wrote and the files attached to the project. <strong>Download</strong> saves an attachment.</li>
      ${edit}
    </ul>`;
}
function processingHelp(role, desktop) {
  const editor = role === "editor" || role === "admin";
  const edit = editor
    ? " Editors and administrators see every task, and can delete a result early or stop a task that is running."
    : " You see the tasks of the volumes you can see.";
  const imports = !editor ? "" : `
      <li><strong>Imports</strong>, at the top, are the volumes, meshes and point clouds being uploaded and converted${desktop ? "" : " (editors and administrators see everybody\u2019s; the line says who uploaded it)"}. A file still being sent shows as <em>uploading</em> with how much has gone, in the browser that sends it only: keep the Upload page open until it is done, or the import shows as <em>interrupted</em>. Then the server takes over: <em>waiting</em>, <em>converting</em> (with the converter\u2019s latest step, and a progress bar when it counts bricks), and finally <em>ready</em> or <em>failed</em> with the reason. A ready import stays listed for a day with an <strong>Open</strong> link, a failed one for a week; the dataset itself stays in its project either way.</li>
      <li><strong>Tasks</strong> are listed below the imports.</li>`;
  return `<p><strong>Queue</strong> in the side menu lists work the server does in the background${editor ? ": <strong>imports</strong> of uploaded datasets, and tasks such as making a <strong>TIFF stack</strong>. The number next to it counts what is waiting, running or converting" : ", such as making a <strong>TIFF stack</strong>"}.</p>
    <ul>${imports}
      <li>Press <strong>Download TIFF stack</strong> next to the volume in its project\u2019s list of datasets (or, for a volume shared with you on its own, in the \u22ef menu of its row or card in the gallery) and pick the quality. Level 0 is the full resolution; each level after it halves every side of the volume, so the stack is about eight times smaller. The sizes are shown before you ask.</li>
      <li>The server decodes the volume into one TIFF file per slice, packs them into a ZIP and keeps it for a limited time (set by the administrator, a day unless changed). A big volume takes a while: leave the page, the task goes on, and the Queue page shows its progress.</li>
      <li>When the task is <strong>ready</strong>, press <strong>Download</strong>. After the retention time the result is deleted and the task shows as expired; ask for it again if you still need it. Asking for a stack that is already made or being made gives you that one.</li>
      <li>The ZIP also holds <code>metadata.json</code> with the dimensions, data type and voxel size. The voxel size is in the TIFF files too, when the volume\u2019s unit is a length.${edit}</li>
    </ul>`;
}
function account() {
  return `<ul>
      <li>Open <strong>Account</strong> in the side menu to change your password. You need the current one, and the new one must be at least 8 characters unless your administrator changed that limit. Your other sessions are signed out.</li>
      <li><strong>Help</strong> (this page) is in the side menu above Account. Inside a viewer, the <strong>Help</strong> button opens a small panel next to the view, so you can keep working while you read it.</li>
      <li><strong>Sign out</strong> is at the bottom of the side menu.</li>
      <li>The sun / monitor / moon switch above it selects the light, system or dark theme.</li>
    </ul>`;
}

function sideMenu() {
  return `<ul>
      <li><strong>Help</strong> (this page) is in the side menu. Inside a viewer, the <strong>Help</strong> button opens a small panel next to the view, so you can keep working while you read it.</li>
      <li>The sun / monitor / moon switch at the bottom of the side menu selects the light, system or dark theme.</li>
      <li>Closing the window ends the gallery, unless something is still being processed: then it keeps running in the background until the work is done. Open it again from the disk to come back.</li>
    </ul>`;
}

function requirements(desktop) {
  return `<ul>
      <li><strong>Volumes</strong> need a browser with <strong>WebGPU</strong>: current Chrome or Edge (113 or newer), Safari 26 or newer, or Firefox 141 or newer. ${desktop ? "The desktop edition opens in its own Edge or Chrome window, which has it." : "The page must be loaded over <strong>HTTPS</strong> (or from <code>localhost</code>); on a plain http:// address the volume viewer cannot start."}</li>
      <li>Meshes and point clouds use WebGL, which every current browser supports.</li>
      <li>If a volume is slow or fails to load, make sure hardware acceleration is on, close other GPU-heavy tabs, and lower <em>Render scale</em> or <em>VRAM allocation</em> under Advanced.</li>
      <li>Access to a volume\u2019s data is granted for a limited time. When it runs out, a \u201cSession expired\u201d dialog appears; press <strong>Reload page</strong> to continue.</li>
      <li>Items that are still <em>processing</em> cannot be opened yet. ${desktop ? "If the window shows a sign-in page, close it and open the gallery again from the disk: it signs you in by itself." : "If a share link asks you to sign in, sign in with an account that has access to the item."}</li>
    </ul>`;
}

function engines() {
  const items = ENGINES.map((e) => `
    <div class="help-engine">
      <h4>${esc(e.name)} <span class="used-for">\u2013 ${esc(e.usedFor)}</span></h4>
      <p>${esc(e.text)}</p>
      <ul class="help-refs">${e.refs.map(([url, label]) => `<li>${ext(url, label)}</li>`).join("")}</ul>
      ${e.papers.length ? `<p class="used-for">References</p><ul class="help-refs">${e.papers.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    </div>`).join("");
  return `<p>Everything is rendered in your browser by open-source engines. Please cite them when you use images or results from this gallery in publications.</p>${items}
    <p>Browser graphics APIs: ${ext("https://developer.mozilla.org/docs/Web/API/WebGPU_API", "WebGPU")}.</p>`;
}


function contactBody(branding, contactItems) {
  return `<p>Questions or problems? Get in touch with ${esc(branding.organization || branding.app_name)}:</p>
    <div class="help-contact">${contactItems.join("")}</div>`;
}

// ------------------------------------------------------------------------------------------ topics

const isEditor = (role) => role === "editor" || role === "admin";

// id = the anchor on the Help page (/help.html#id). `when` decides who sees the topic.
const TOPICS = [
  { id: "overview", title: "How the gallery works", body: (c) => overview(c.role, c.branding, c.desktop) },
  { id: "volume", title: "Viewing a CT volume", body: (c) => volumeViewer(c.desktop) },
  { id: "mesh", title: "Viewing a mesh", body: (c) => meshViewer(c.role) },
  { id: "pointcloud", title: "Viewing a point cloud", body: () => pointcloudViewer() },
  { id: "reports", title: "Reports and attachments", body: (c) => reports(c.role, c.desktop) },
  { id: "processing", title: "Queue: background work", body: (c) => processingHelp(c.role, c.desktop) },
  { id: "uploading", title: "Uploading items", when: isEditor, body: () => uploading() },
  { id: "organising", title: "Organising the gallery", when: isEditor, body: (c) => organising(c.desktop) },
  { id: "managing", title: "Managing items and access", when: (role, c) => isEditor(role) && !c.desktop, body: (c) => managing(c.role) },
  { id: "managing", title: "Managing items", when: (role, c) => isEditor(role) && c.desktop, body: (c) => managing(c.role, true) },
  { id: "users", title: "Managing users", when: (role, c) => role === "admin" && !c.desktop, body: () => userAdmin() },
  { id: "account", title: "Your account", when: (role, c) => !c.desktop, body: () => account() },
  { id: "account", title: "The side menu", when: (role, c) => c.desktop, body: () => sideMenu() },
  { id: "requirements", title: "Browser requirements and troubleshooting", body: (c) => requirements(c.desktop) },
  { id: "engines", title: "Rendering engines and references", body: () => engines() },
  { id: "contact", title: "Contact", when: (role, c) => c.contactItems.length > 0, body: (c) => contactBody(c.branding, c.contactItems) },
];

function topicsFor(ctx) {
  return TOPICS.filter((t) => !t.when || t.when(ctx.role, ctx));
}

function ctxOf({ role, branding, contactItems, desktop }) {
  return { role, branding: branding || {}, contactItems: contactItems || [], desktop: desktop === true };
}

export const helpUrl = (topic) => `/help.html${topic ? `#${topic}` : ""}`;

/** The whole Help page: a contents list, then every topic that applies to the user. */
export function helpPageHtml(opts) {
  const ctx = ctxOf(opts);
  const topics = topicsFor(ctx);
  const toc = topics.map((t) => `<a href="#${t.id}">${esc(t.title)}</a>`).join("");
  const sections = topics.map((t) => `
    <section class="help-topic" id="${t.id}">
      <h2>${esc(t.title)}</h2>
      <div class="help-body">${t.body(ctx)}</div>
    </section>`).join("");
  return `<nav class="help-toc" aria-label="Help contents">${toc}</nav>${sections}`;
}

/** Makes the Help page follow its #topic links: scrolls to the topic and marks it. */
export function wireHelpPage(root) {
  let current = null;
  const show = () => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    const el = id ? root.querySelector(`.help-topic[id="${CSS.escape(id)}"]`) : null;
    current?.classList.remove("is-target");
    current = el;
    if (!el) return;
    el.classList.add("is-target");
    el.scrollIntoView({ block: "start" });
  };
  window.addEventListener("hashchange", show);
  show();
  root.querySelector("[data-show-hints]")?.addEventListener("click", (e) => {
    showAllPageHints();
    e.target.textContent = "Page notes will be shown again";
    e.target.disabled = true;
  });
}

// ------------------------------------------------------------------------------- notes on the pages

// What each page says about itself, in a sentence or two, and which Help topic it links to.
const PAGE_HINTS = {
  gallery: {
    topic: "overview",
    text: (role, { desktop } = {}) => desktop && role === "reader"
      ? "Every project on this disk, with its report, attachments and datasets (volumes, meshes, point clouds). Search, sort and filter by tag; sort them into your own folders; click a title to open one; the arrow (or, in the squares, the button at the bottom of a card) shows a project\u2019s datasets."
      : desktop
      ? "Every project on this disk. A project holds a report, attachments and datasets (volumes, meshes, point clouds). Search, sort and filter by tag; organise them in folders; click a title to open one, Manage to rename it, change its description, tags or folder, or to set its thumbnail or delete it. Items still processing update by themselves."
      : role === "reader"
      ? "The projects shared with you, and datasets shared with you on their own. Search, sort or filter by tag; click a title or Open to view one; the arrow (or, in the squares, the button at the bottom of a card) shows a project\u2019s datasets. Drag an item onto a folder to put it into one of your own folders (only you see them)."
      : "Every project. A project holds a report, attachments and datasets (volumes, meshes, point clouds). Search, sort and filter by tag; organise them in your own folders (only you see them); click a title to open one, Manage to rename it, change its description, tags or folder, or to set its thumbnail, sharing and deletion. Items still processing update by themselves.",
  },
  upload: {
    topic: "uploading",
    text: () => "Choose the project (or start a new one), what you are adding (a TIFF stack, a mesh or a point cloud), give it a slug and a title, and upload. It is processed in the background, so you can leave the page and watch the progress in the gallery.",
  },
  manage: {
    topic: "managing",
    text: (role, { desktop } = {}) => desktop
      ? "Edit the item\u2019s details, replace the thumbnail or the attached mesh, or delete the item for good."
      : role === "admin"
      ? "Edit the item\u2019s details, replace the thumbnail or the attached mesh, share the item with readers (or revoke access), create share links, or delete the item for good."
      : "Edit the item\u2019s details, replace the thumbnail or the attached mesh, manage who can see the item, create share links, or delete it for good. Choosing new readers needs an administrator.",
  },
  admin: {
    topic: "users",
    text: () => "Create accounts and choose reader, editor or admin: you get a one-time link for the new user to set their password. You can also disable an account, make a reset link for a forgotten password or delete it.",
  },
  processing: {
    topic: "processing",
    text: () => "Uploads being sent and converted, and work the server does on volumes in the background, such as making a TIFF stack. A finished result can be downloaded until its retention time is over.",
  },
  report: {
    topic: "reports",
    text: (role, { desktop } = {}) => role === "reader"
      ? "The datasets of this project, what the editors wrote about it, and the files attached to it."
      : desktop
      ? "Edit report writes the text (markdown, images, LaTeX formulas); Manage, next to it, opens the project's details and thumbnail; Download TIFF stack beside a volume asks for its slices as TIFF files; Attach files adds any files to the project; Add dataset puts a volume, mesh or point cloud into it."
      : "Edit report writes the text (markdown, images, LaTeX formulas); Manage, next to it, opens the project's thumbnail, access and share links; Download TIFF stack beside a volume asks for its slices as TIFF files; Attach files adds any files to the project; Add dataset puts a volume, mesh or point cloud into it.",
  },
  account: {
    topic: "account",
    text: () => "Change your password here (your other sessions are signed out). The theme switch and Sign out are at the bottom of the side menu.",
  },
};

const HINT_PREFIX = "vg_hint_hidden_";
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: the note simply comes back */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* ditto */ } },
};

/** HTML of the short note for a page (empty if the user hid it). Put it near the top of <main>.
 *  `opts.desktop` picks the desktop edition's wording where it differs (no sharing there). */
export function pageHint(page, role, opts = {}) {
  const hint = PAGE_HINTS[page];
  if (!hint || store.get(HINT_PREFIX + page)) return "";
  return `<aside class="page-hint" data-hint="${page}">
    <p>${esc(hint.text(role, opts))} <a href="${helpUrl(hint.topic)}">More in Help</a></p>
    <button type="button" class="page-hint-close" aria-label="Hide this note" title="Hide this note">\u00d7</button>
  </aside>`;
}

function showAllPageHints() {
  for (const page of Object.keys(PAGE_HINTS)) store.del(HINT_PREFIX + page);
}

// One delegated handler serves every page that shows a note.
document.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".page-hint-close");
  if (!btn) return;
  const note = btn.closest(".page-hint");
  store.set(HINT_PREFIX + note.dataset.hint, "1");
  note.remove();
});

// --------------------------------------------------------------------------- the viewers' help panel

let panel = null;
let panelTopic = null;
let panelPos = null; // remembered between openings: { left, top, width, height }

/**
 * Shows or hides a floating help panel with one topic ("volume", "mesh" or "pointcloud"). It is not
 * modal: no backdrop, no focus trap, the viewer stays usable underneath. Drag the title to move it,
 * drag its lower-right corner to resize it; the link opens the complete Help page in a new tab so the
 * viewer keeps its state. Returns true when the panel is open afterwards.
 */
export function toggleHelpPanel({ topic, role, branding, desktop, onClose = () => {} }) {
  if (panel) {
    const same = panelTopic === topic;
    closeHelpPanel();
    if (same) return false;
  }
  const ctx = ctxOf({ role, branding, desktop });
  const t = topicsFor(ctx).find((x) => x.id === topic);
  if (!t) return false;
  panelTopic = topic;
  panel = document.createElement("aside");
  panel.className = "help-panel";
  panel.setAttribute("role", "complementary");
  panel.setAttribute("aria-label", `Help: ${t.title}`);
  panel.tabIndex = -1;
  panel.innerHTML = `
    <div class="help-panel-head" title="Drag to move">
      <h2>${esc(t.title)}</h2>
      <button type="button" class="help-close" aria-label="Close help">\u00d7</button>
    </div>
    <div class="help-panel-body help-body">${t.body(ctx)}</div>
    <div class="help-panel-foot">
      <a href="${helpUrl(topic)}" target="_blank" rel="noopener">Complete help</a>
      <a href="${helpUrl("requirements")}" target="_blank" rel="noopener">Troubleshooting</a>
    </div>`;
  document.body.appendChild(panel);
  if (panelPos) {
    Object.assign(panel.style, { left: `${panelPos.left}px`, top: `${panelPos.top}px`, right: "auto", width: `${panelPos.width}px`, height: `${panelPos.height}px` });
  }
  const closeAndNotify = () => { closeHelpPanel(); onClose(); };
  panel.querySelector(".help-close").addEventListener("click", closeAndNotify);
  panel.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeAndNotify(); } });
  dragByHead(panel);
  return true;
}

export function closeHelpPanel() {
  if (!panel) return;
  const r = panel.getBoundingClientRect();
  panelPos = { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  panel.remove();
  panel = null;
  panelTopic = null;
}

function dragByHead(el) {
  const head = el.querySelector(".help-panel-head");
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button") || e.button !== 0) return;
    const r = el.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const left = Math.min(Math.max(0, ev.clientX - dx), window.innerWidth - 80);
      const top = Math.min(Math.max(0, ev.clientY - dy), window.innerHeight - 40);
      Object.assign(el.style, { left: `${left}px`, top: `${top}px`, right: "auto" });
    };
    const up = () => { head.removeEventListener("pointermove", move); head.removeEventListener("pointerup", up); };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up);
  });
}
