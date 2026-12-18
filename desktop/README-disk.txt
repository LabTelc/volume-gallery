Volume Gallery - desktop edition
================================

Edition: <edition>

Start:   double-click VolumeGallery.exe
         The gallery opens in its own Microsoft Edge (or Chrome) window. Closing that window stops the program
         (if a conversion is still running, it finishes first). The tray icon (near the clock) has Open and Quit.

Data:    everything is kept in the "data" folder next to the program. Keep the program, VolumeGallery_files
         and data together. "processing" is scratch space for imports and exports and can be emptied when the
         program is not running.

Needs:   Windows 10 or 11 (64-bit) and a graphics card with WebGPU support in Edge/Chrome.
         Nothing has to be installed.

Disk:    use "Safely Remove Hardware" before unplugging the disk, and never unplug it while the program runs.

Problems: the log is data\.desktop\desktop.log. If the program says it is already running but no window
          appears, end "VolumeGallery.exe" in Task Manager and start it again.

License: GNU GPL v3 or later (LICENSE.txt). The source code is at
         https://github.com/<owner>/volume-gallery  (the exact version: the release this disk was made from).
         Bundled third-party software keeps its own license: kiln-render (Apache-2.0), Nexus and VCGlib
         (GPL-3.0), PotreeConverter and Potree (BSD-2-Clause), 3DHOP (GPL-3.0), MeshLab/pymeshlab (GPL-3.0),
         Qt (LGPL-3.0), DejaVu fonts (free license, fonts\LICENSE-DejaVu.txt).
