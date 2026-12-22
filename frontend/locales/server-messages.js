// Texts the server sends (backend/app, always in English) that the pages translate with tm() (js/i18n.js). A
// {placeholder} stands for the part that varies. One that is missing here is shown in English.
export const SERVER_MESSAGES = [
  // roles and states
  "reader", "editor", "admin", "guest", "processing", "ready", "failed", "uploaded", "uploading", "interrupted", "waiting", "converting",
  // units of the filters' settings (js/slice/filter-chain.js, which the server shares)
  "\u00d7 noise", "texels", "voxels", "slices", "radial samples", "% of window", "% of p99",
  // names of the slab projections (js/slice/slab.js, which a worker uses)
  "Off", "Mean", "Median", "Maximum",
  // what goes wrong while a slice loads (js/slice/plane-client.js and plane-assembler.js, which a worker uses)
  "The block stream ended early", "The image is incomplete: {n} blocks missing", "Unsupported data type {dtype}",
  "The server could not read block ({x}, {y}, {z})", "The slice worker failed",
  // signing in, accounts
  "Invalid credentials", "Not authenticated", "This account is disabled.", "Current password is incorrect",
  "The new password must differ from the current one", "Too many failed sign-in attempts. Try again in a few minutes.",
  "This link has already been used. Ask an administrator for a new one if you need it.",
  "This link has expired. Ask an administrator for a new one.", "This link is not valid. Ask an administrator for a new one.",
  "Username already exists", "User not found", "Admins cannot delete themselves", "Admins cannot demote themselves",
  "Admins cannot disable themselves", "Change your own password on the Account page", "Enable the account first",
  // folders, projects, items
  "A folder needs a name", "A folder with this name already exists here", "A folder name cannot contain / or \\",
  "A folder cannot be moved into itself or one of its subfolders", "A folder name can have at most {n} characters",
  "Folders can be nested at most {n} levels deep", "A tag can have at most {n} characters", "An item can have at most {n} tags",
  "A project with this slug already exists", "A volume with this slug already exists", "A mesh with this slug already exists",
  "A point cloud with this slug already exists", "The title cannot be empty", "The title can have at most {n} characters",
  "The description can have at most {n} characters", "Item not found", "Folder not found", "Project not found", "Volume not found",
  "Mesh not found", "Point cloud not found", "Attachment not found", "Mesh is still processing", "Point cloud is still processing",
  "The volume is not ready yet", "This edition of the gallery is read-only", "This server is read-only",
  "This project has no attachments", "This kind of file cannot be previewed", "This volume has no mesh",
  "Thumbnail must be a PNG, JPEG or WebP image", "Thumbnail is larger than {n} MB", "Only PNG, JPEG, GIF and WebP images can be added",
  "The image is too large", "The image is larger than {n} MB", "The file is empty",
  "Unknown or expired upload \u2014 please upload the file again", "You don't have permission to download this mesh",
  // share links, saved views and paths
  "Share link has expired", "Share link not found", "Share link revoked or invalid", "This share code is already in use",
  "This share link does not allow downloads", "Share code length must be between {min} and {max} characters",
  "Share code may only contain letters, digits, '-' and '_', starting with a letter or digit", "A bookmark needs a name",
  "A saved path needs a name", "Bookmark not found", "Saved path not found",
  "You can have at most {n} bookmarks of a volume: delete one first", "You can have at most {n} saved paths of a volume: delete one first",
  // processing, comparisons, regions
  "The job queue is unavailable \u2014 try again shortly", "Task not found", "This result has been deleted; request it again",
  "This result is not ready", "Only 8 and 16 bit volumes can be filtered",
  "The chain changes nothing: switch a filter on, or raise its strength.",
  "You may not make filtered copies in this project. Ask an editor to allow it.",
  "You may not make meshes in this project. Ask an editor to allow it.", "Choose two different volumes", "Both volumes must be ready",
  "Comparison not found", "Align B to A roughly first (matching points or by hand): the registration starts from there",
  "A region needs a name", "Region not found", "A volume can have at most {n} regions: delete one first",
  "Only the person who made this region (or an editor) can change it", "The region covers no voxel at this level",
  "The region has not been grown yet", "This volume has no regions",
  // pore analyses
  "Pore analysis not found",
  "The pores have not been found yet",
  "The region covers no voxel at this level (it is smaller than a voxel, or outside the volume)",
  "A pore network needs the pores split", "This analysis has no pore network", "The distance between pore centres is {low} to {high} voxels",
  "Splitting, networks, local thickness and spatial statistics need PoreSpy, which this server does not have",
  "Splitting, networks, local thickness and spatial statistics need voxels of equal width, height and depth",
  "A void is some {n} voxels wide at this level: splitting and local thickness work up to {max}. Choose a coarser level, or leave out the voids at the edge",
  "The range breaks into more than {n} pieces: it is mostly noise. Smooth the data more, lower the threshold, or choose a coarser level",
  "The region the pores were to be found in was changed: start the analysis again",
  "The region the pores were to be found in was deleted",
  // why a copy or a mesh may not be made now (backend/app/filter_budget.py, routers/processing.py)
  "This copy would take about {size}; one copy may take at most {max}. Choose a coarser level.",
  "Your filtered copies may take {max} in all and you have {left} left, but this one would take about {size}. Delete a copy you made, or choose a coarser level.",
  "Filtered copies may take {max} in this project and {left} of it is left, but this one would take about {size}. Delete a copy that is no longer needed.",
  "There is not enough free disk space for this copy right now (it needs about {size} including working space, and the server keeps {reserve} free). Try a coarser level, or ask an administrator.",
  "There is not enough free disk space for this copy right now (it needs about {size}, and the server keeps {reserve} free). Try a coarser level, or ask an administrator.",
  "There is not enough free working space on the server for this copy right now. Try a coarser level, wait for other copies to finish, or ask an administrator.",
  "The server is making as many filtered copies as it may at once. Try again when one has finished.",
  "The surface would have about {n} triangles, more than the {max} this server makes at once. Choose a coarser level, smooth, or make the mesh of a part of the volume.",
  "It would take about {time}; one mesh may take at most {max}.", "It would take about {time}; one copy may take at most {max}.",
  "Over the limit of {n} GB for one TIFF stack",
];
