"""Regions from a label file (Tools > Regions > Import): each value other than 0 in a segmentation made elsewhere becomes a
region of the volume (kind "mask"), with its own mask file like a region grown through the volume.

    open_parts(path, filename, meta)  the file as Parts: label arrays with their place in a level of the volume
    read_labels(path, filename)     the file as label layers: [(array (z, y, x) of integers, {value: {name, color}})]
    match_level(meta, shape)        the level of the volume the labels have the size of (ValueError otherwise)
    split(layer, level, scale)      one Mask per value: [(value, Mask)]

Files read:

* TIFF (`.tif`, `.tiff`): a stack of slices, one page per slice (or one 3D page).
* A ZIP of 2D TIFF slices (`.zip`), one per Z position, in the natural order of their names (slice_2 before slice_10), as
  the region and volume TIFF exports make them; files other than TIFF in it are skipped (but the region's name and colour
  are taken from the metadata.json of a region export).
* A ZIP of OME-Zarr labels (`.zip`, Zarr v2), as Export all makes: one label image per region, so regions may overlap. Only
  the box of each image's voxels is held, one image at a time.
* NRRD (`.nrrd`, also 3D Slicer's `.seg.nrrd`): raw or gzip, attached data. A `.seg.nrrd` with several layers (a 4D file whose
  first axis is the layers) gives one layer each; Slicer's segment names and colours (SegmentN_Name, SegmentN_Color,
  SegmentN_LabelValue, SegmentN_Layer) name and colour the regions.
* NIfTI-1 (`.nii`, `.nii.gz`).

The voxels are taken in the order the file stores them (x fastest, then y, then z), without its orientation: the file must
have the size of the volume, or of one of its coarser levels (the labels then are that level's). An NRRD may also be a part
of a level, as a region's NRRD export is: it is placed by the export's own VolumeGallery_* fields or, without them, by its
`space origin` and `space directions` (the voxel size of a level, along the axes).
"""
import gzip
import io
import json
import re
import struct
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from .region_stats import level_dims
from .tiff_export import _levels, level_spacing

Layer = Tuple[np.ndarray, Dict[int, dict]]


@dataclass
class Part:
    """A label array in its place: its first voxel is `origin` (x, y, z) of `level`. `load` gives the array (z, y, x)."""
    level: int
    size: Tuple[int, int, int]                      # (x, y, z)
    load: Callable[[], np.ndarray]
    values: List[int]                               # the label values in it, but 0
    origin: Tuple[int, int, int] = (0, 0, 0)
    info: Dict[int, dict] = field(default_factory=dict)   # {value: {name, color}}

    @property
    def voxels(self) -> int:
        return self.size[0] * self.size[1] * self.size[2]


def _name_of(filename: str) -> str:
    base = Path(filename).name
    for ext in (".seg.nrrd", ".nii.gz", ".nrrd", ".nii", ".tiff", ".tif", ".zip"):
        if base.lower().endswith(ext):
            return base[: -len(ext)]
    return Path(base).stem


def kind_of(filename: str) -> str:
    low = filename.lower()
    if low.endswith((".tif", ".tiff")):
        return "tiff"
    if low.endswith(".zip"):
        return "tiff-zip"
    if low.endswith(".nrrd"):
        return "nrrd"
    if low.endswith((".nii", ".nii.gz")):
        return "nifti"
    if low.endswith(".vgobj"):
        return "object"                            # (shapes, not labels: helpers/region_object.py)
    raise ValueError("Regions are read from VG objects (.vgobj), and from labels in TIFF (.tif, or a .zip of TIFF slices), "
                     "NRRD (.nrrd, .seg.nrrd) or NIfTI (.nii, .nii.gz) files")


def _as_labels(arr: np.ndarray) -> np.ndarray:
    """Integers (floats rounded; negative values are 0)."""
    if arr.dtype == bool:
        return arr.astype(np.uint8)
    if np.issubdtype(arr.dtype, np.floating):
        arr = np.rint(np.nan_to_num(arr, nan=0.0))
        arr[arr < 0] = 0
        return arr.astype(np.uint32 if arr.max(initial=0) > 65535 else np.uint16)
    if not np.issubdtype(arr.dtype, np.integer):
        raise ValueError(f"Labels must be whole numbers, not {arr.dtype}")
    if np.issubdtype(arr.dtype, np.signedinteger):
        arr = np.where(arr < 0, 0, arr)
    return arr


def _three_d(arr: np.ndarray) -> np.ndarray:
    arr = np.squeeze(arr) if arr.ndim > 3 else arr
    if arr.ndim == 2:
        arr = arr[None]
    if arr.ndim != 3:
        raise ValueError(f"The labels have {arr.ndim} dimensions: a 3D stack is needed (one channel, one time point)")
    return arr


# ------------------------------------------------------------------------------------------------------ TIFF

def _read_tiff(path: Path) -> List[Layer]:
    import tifffile
    return [(_as_labels(_three_d(tifffile.imread(str(path)))), {})]


def _natural(name: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", name)]


def _read_tiff_zip(path: Path) -> List[Layer]:
    import tifffile
    info: Dict[int, dict] = {}
    with zipfile.ZipFile(path) as zf:
        names = sorted((n for n in zf.namelist() if n.lower().endswith((".tif", ".tiff")) and not n.endswith("/")
                        and not Path(n).name.startswith(".") and "__MACOSX" not in n), key=_natural)
        if not names:
            raise ValueError("The ZIP holds no TIFF slices and no OME-Zarr labels")
        about = names[0].rpartition("/")[0]
        about = f"{about}/metadata.json" if about else "metadata.json"
        if about in zf.namelist():                 # (a region's TIFF export: 255 inside)
            meta = _json(zf, about)
            if meta.get("region"):
                info[255] = _entry(meta["region"], meta.get("color"))
        first = tifffile.imread(io.BytesIO(zf.read(names[0])))
        if first.ndim != 2:
            raise ValueError("Each TIFF in the ZIP must be one 2D slice")
        out = np.empty((len(names),) + first.shape, dtype=first.dtype)
        out[0] = first
        for k, n in enumerate(names[1:], 1):
            page = tifffile.imread(io.BytesIO(zf.read(n)))
            if page.shape != first.shape:
                raise ValueError(f"The slices differ in size ({n}: {page.shape[1]} x {page.shape[0]}, "
                                 f"{names[0]}: {first.shape[1]} x {first.shape[0]})")
            out[k] = page
    return [(_as_labels(out), info)]


# ----------------------------------------------------------------------------------------- a ZIP of OME-Zarr labels

def _json(zf: zipfile.ZipFile, name: str) -> dict:
    if zf.getinfo(name).file_size > 4 * 1024 * 1024:
        raise ValueError(f"{name} in the ZIP is too large")
    try:
        got = json.loads(zf.read(name).decode("utf-8"))
    except ValueError:
        return {}
    return got if isinstance(got, dict) else {}


def _entry(name=None, color=None) -> dict:
    """{name, color} with what is given and usable."""
    out = {}
    if isinstance(name, str) and name.strip():
        out["name"] = name.strip()
    if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        out["color"] = color.lower()
    return out


def _label_images(zf: zipfile.ZipFile) -> List[str]:
    """The folders of the label images in the ZIP, in the order of the collection's own list."""
    names = set(zf.namelist())
    found = [n[: -len("/.zattrs")] for n in zf.namelist() if n.endswith("/.zattrs") and "image-label" in _json(zf, n)]
    order = {}
    for parent in {f.rpartition("/")[0] for f in found}:
        if f"{parent}/.zattrs" in names:
            for i, label in enumerate(_json(zf, f"{parent}/.zattrs").get("labels") or []):
                order[f"{parent}/{label}"] = i
    return sorted(found, key=lambda f: (f.rpartition("/")[0], order.get(f, len(order)), _natural(f)))


class _ZarrLabel:
    """The finest array of one label image in a ZIP (Zarr v2; chunks raw, zlib or gzip)."""

    def __init__(self, path: Path, zf: zipfile.ZipFile, folder: str):
        self.path, self.folder = path, folder
        attrs = _json(zf, f"{folder}/.zattrs")
        try:
            array = f"{folder}/{attrs['multiscales'][0]['datasets'][0]['path']}"
            head = _json(zf, f"{array}/.zarray")
            self.shape = tuple(int(v) for v in head["shape"])
            self.chunks = tuple(int(v) for v in head["chunks"])
            self.dtype = np.dtype(head["dtype"])
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise ValueError(f"The label image {folder} in the ZIP cannot be read (Zarr v2 is needed)") from exc
        self.codec = (head.get("compressor") or {}).get("id")
        if (len(self.shape) != 3 or len(self.chunks) != 3 or min(self.chunks + self.shape) < 1 or max(self.chunks) > 1024
                or self.dtype.kind not in "iu" or head.get("order", "C") != "C" or head.get("filters") or head.get("fill_value")
                or self.codec not in (None, "zlib", "gzip")):
            raise ValueError(f"The label image {folder} in the ZIP is not read: 3D whole numbers in raw, zlib or gzip chunks are")
        sep = re.escape(head.get("dimension_separator") or ".")
        chunk = re.compile(re.escape(array) + rf"/(\d+){sep}(\d+){sep}(\d+)")
        self.files = [(tuple(int(v) for v in m.groups()), n) for n in zf.namelist() if (m := chunk.fullmatch(n))]
        self.info: Dict[int, dict] = {}
        label = attrs.get("image-label") or {}
        names = {p.get("label-value"): p.get("name") for p in label.get("properties") or [] if isinstance(p, dict)}
        colors = {c.get("label-value"): c.get("rgba") for c in label.get("colors") or [] if isinstance(c, dict)}
        for value in set(names) | set(colors):
            if isinstance(value, int):
                rgba = colors.get(value)
                ok = isinstance(rgba, list) and len(rgba) >= 3 and all(isinstance(v, int) and 0 <= v <= 255 for v in rgba[:3])
                self.info[value] = _entry(names.get(value), "#%02x%02x%02x" % tuple(rgba[:3]) if ok else None)

    def _blocks(self, zf: zipfile.ZipFile):
        """((z, y, x) of the first voxel, the labels) of each chunk, cut at the array's edge."""
        want = int(np.prod(self.chunks, dtype=np.int64)) * self.dtype.itemsize
        for index, name in self.files:
            start = [i * c for i, c in zip(index, self.chunks)]
            if any(a >= n for a, n in zip(start, self.shape)):
                continue
            if zf.getinfo(name).file_size > want + 65536:
                raise ValueError(f"{name} in the ZIP is larger than its chunk")
            data = zf.read(name)
            if self.codec:
                data = zlib.decompressobj(47).decompress(data, want)       # (47: zlib or gzip, by its header)
            if len(data) != want:
                raise ValueError(f"{name} in the ZIP has not the size of its chunk")
            block = np.frombuffer(data, dtype=self.dtype).reshape(self.chunks)
            yield start, _as_labels(block[tuple(slice(0, n - a) for a, n in zip(start, self.shape))])

    def part(self, zf: zipfile.ZipFile, meta: dict) -> Optional[Part]:
        """Where its labels are and which (None when it has none). The chunks are read once here, once more by `load`."""
        level = match_level(meta, self.shape)
        lo, hi, values = list(self.shape), [0, 0, 0], set()
        for start, block in self._blocks(zf):
            inside = block > 0
            if not inside.any():
                continue
            values.update(int(v) for v in values_of(block))
            for k in range(3):
                at = np.nonzero(inside.any(axis=tuple(a for a in range(3) if a != k)))[0]
                lo[k], hi[k] = min(lo[k], start[k] + int(at[0])), max(hi[k], start[k] + int(at[-1]) + 1)
        if not values:
            return None

        def load() -> np.ndarray:
            out = np.zeros([b - a for a, b in zip(lo, hi)], dtype=self.dtype.newbyteorder("="))
            with zipfile.ZipFile(self.path) as again:
                for start, block in self._blocks(again):
                    a = [max(s, l) for s, l in zip(start, lo)]
                    b = [min(s + n, h) for s, n, h in zip(start, block.shape, hi)]
                    if all(q > p for p, q in zip(a, b)):
                        out[tuple(slice(p - l, q - l) for p, q, l in zip(a, b, lo))] = \
                            block[tuple(slice(p - s, q - s) for p, q, s in zip(a, b, start))]
            return out

        return Part(level, (hi[2] - lo[2], hi[1] - lo[1], hi[0] - lo[0]), load, sorted(values), (lo[2], lo[1], lo[0]), self.info)


def _zarr_parts(path: Path, meta: dict) -> Optional[List[Part]]:
    """The label images of a ZIP of OME-Zarr labels, None when it holds none (a ZIP of slices, then)."""
    with zipfile.ZipFile(path) as zf:
        folders = _label_images(zf)
        if not folders:
            return None
        return [p for p in (_ZarrLabel(path, zf, f).part(zf, meta) for f in folders) if p is not None]


# ------------------------------------------------------------------------------------------------------ NRRD

_NRRD_TYPES = {
    "uchar": "u1", "unsigned char": "u1", "uint8": "u1", "uint8_t": "u1",
    "signed char": "i1", "int8": "i1", "int8_t": "i1",
    "short": "i2", "short int": "i2", "signed short": "i2", "signed short int": "i2", "int16": "i2", "int16_t": "i2",
    "ushort": "u2", "unsigned short": "u2", "unsigned short int": "u2", "uint16": "u2", "uint16_t": "u2",
    "int": "i4", "signed int": "i4", "int32": "i4", "int32_t": "i4",
    "uint": "u4", "unsigned int": "u4", "uint32": "u4", "uint32_t": "u4",
    "longlong": "i8", "long long": "i8", "int64": "i8", "int64_t": "i8",
    "ulonglong": "u8", "unsigned long long": "u8", "uint64": "u8", "uint64_t": "u8",
    "float": "f4", "double": "f8",
}


def _read_nrrd(path: Path) -> List[Layer]:
    return _read_nrrd_file(path)[0]


def _read_nrrd_file(path: Path) -> Tuple[List[Layer], Dict[str, str], Dict[str, str]]:
    """(its layers, its header fields, its key/value pairs)."""
    raw = path.read_bytes()
    if not raw.startswith(b"NRRD"):
        raise ValueError("This is not an NRRD file")
    end = raw.find(b"\n\n")
    if end < 0:
        raise ValueError("The NRRD header does not end")
    fields: Dict[str, str] = {}
    keys: Dict[str, str] = {}
    for line in raw[:end].decode("latin-1").splitlines()[1:]:
        if not line or line.startswith("#"):
            continue
        if ":=" in line:
            k, v = line.split(":=", 1)
            keys[k.strip()] = v.strip()
        elif ":" in line:
            k, v = line.split(":", 1)
            fields[k.strip().lower()] = v.strip()
    if "data file" in fields or "datafile" in fields:
        raise ValueError("This NRRD keeps its data in another file (.nhdr): save it as a single .nrrd")
    t = _NRRD_TYPES.get(fields.get("type", "").lower())
    if t is None:
        raise ValueError(f"NRRD type {fields.get('type')!r} is not read")
    sizes = [int(v) for v in fields.get("sizes", "").split()]
    dim = int(fields.get("dimension", len(sizes)))
    if dim not in (3, 4) or len(sizes) != dim:
        raise ValueError(f"The NRRD has {dim} dimensions: a 3D one (or a .seg.nrrd with layers) is needed")
    endian = "<" if fields.get("endian", "little") == "little" else ">"
    enc = fields.get("encoding", "raw").lower()
    body = raw[end + 2:]
    if enc in ("gzip", "gz"):
        body = gzip.decompress(body)
    elif enc != "raw":
        raise ValueError(f"NRRD encoding {enc!r} is not read (raw or gzip)")
    count = int(np.prod(sizes))
    dt = np.dtype(endian + t)
    if len(body) < count * dt.itemsize:
        raise ValueError("The NRRD file is shorter than its header says")
    data = np.frombuffer(body, dtype=dt, count=count).reshape(sizes[::-1])   # (x fastest: the last axis is the first size)
    if dim == 4:
        if sizes[0] > 64:
            raise ValueError("A 4D NRRD is read as the layers of a segmentation (its first axis, at most 64 of them)")
        layers = [_as_labels(np.ascontiguousarray(data[..., k])) for k in range(sizes[0])]
    else:
        layers = [_as_labels(data)]
    # 3D Slicer's segments: names, colours, values and layers
    info: List[Dict[int, dict]] = [{} for _ in layers]
    for k, v in keys.items():
        m = re.fullmatch(r"Segment(\d+)_LabelValue", k)
        if not m:
            continue
        i = m.group(1)
        try:
            value = int(float(v))
            layer = int(keys.get(f"Segment{i}_Layer", "0"))
        except ValueError:
            continue
        if not 0 <= layer < len(layers):
            continue
        entry: dict = {}
        if keys.get(f"Segment{i}_Name"):
            entry["name"] = keys[f"Segment{i}_Name"]
        try:
            rgb = [float(c) for c in keys.get(f"Segment{i}_Color", "").split()]
            if len(rgb) == 3:
                entry["color"] = "#" + "".join(f"{max(0, min(255, round(c * 255))):02x}" for c in rgb)
        except ValueError:
            pass
        info[layer][value] = entry
    if "VolumeGallery_Origin" in keys:             # (a region's NRRD export: 1 inside)
        try:
            name = json.loads(keys.get("VolumeGallery_Name", "null"))
        except ValueError:
            name = None
        info[0][1] = _entry(name, keys.get("VolumeGallery_Color"))
    return list(zip(layers, info)), fields, keys


def _nrrd_place(fields: Dict[str, str], keys: Dict[str, str], shape, meta: dict) -> Optional[Tuple[int, Tuple[int, int, int]]]:
    """(level, first voxel (x, y, z)) of an NRRD that is a part of a level: from the export's own fields or, in the exports
    made before it wrote them, from the space directions and origin. None when neither places it inside the volume."""
    level = origin = None
    try:
        if "VolumeGallery_Origin" in keys:
            origin = tuple(int(v) for v in keys["VolumeGallery_Origin"].split())
            whole = [int(v) for v in keys["VolumeGallery_LevelSize"].split()]
            level = match_level(meta, whole[::-1]) if len(whole) == 3 else None
        elif "space directions" in fields and "space origin" in fields:
            rows = [[float(v) for v in r.split(",")] for r in re.findall(r"\(([^)]*)\)", fields["space directions"])]
            at = [float(v) for v in fields["space origin"].strip("() ").split(",")]
            if len(rows) == 3 and len(at) == 3 and all(len(r) == 3 for r in rows):
                step = [rows[k][k] for k in range(3)]
                off = max(abs(rows[i][j]) for i in range(3) for j in range(3) if i != j)
                for lv in _levels(meta):
                    size = level_spacing(meta, lv["lod"])
                    if off <= 1e-6 * min(size) and all(abs(a - b) <= 1e-4 * b for a, b in zip(step, size)):
                        first = [a / b - 0.5 for a, b in zip(at, size)]
                        if all(abs(v - round(v)) < 0.05 for v in first):
                            level, origin = int(lv["lod"]), tuple(round(v) for v in first)
                        break
    except KeyError:
        return None
    if level is None or origin is None or len(origin) != 3:
        return None
    dims = level_dims(meta, level)
    if any(o < 0 or o + n > d for o, n, d in zip(origin, shape[::-1], dims)):
        return None
    return level, origin


# ----------------------------------------------------------------------------------------------------- NIfTI

_NIFTI_TYPES = {2: "u1", 4: "i2", 8: "i4", 16: "f4", 64: "f8", 256: "i1", 512: "u2", 768: "u4", 1024: "i8", 1280: "u8"}


def _read_nifti(path: Path) -> List[Layer]:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if len(raw) < 352:
        raise ValueError("This is not a NIfTI file")
    endian = "<" if struct.unpack("<i", raw[:4])[0] == 348 else ">" if struct.unpack(">i", raw[:4])[0] == 348 else None
    if endian is None:
        if struct.unpack("<i", raw[:4])[0] == 540 or struct.unpack(">i", raw[:4])[0] == 540:
            raise ValueError("NIfTI-2 files are not read: save it as NIfTI-1")
        raise ValueError("This is not a NIfTI-1 file")
    dims = struct.unpack(endian + "8h", raw[40:56])
    datatype = struct.unpack(endian + "h", raw[70:72])[0]
    vox_offset = int(struct.unpack(endian + "f", raw[108:112])[0])
    n = dims[0]
    if n < 2 or n > 7 or any(d > 1 for d in dims[4:n + 1]):
        raise ValueError("The NIfTI file is not a single 3D volume (one channel, one time point)")
    t = _NIFTI_TYPES.get(datatype)
    if t is None:
        raise ValueError(f"NIfTI data type {datatype} is not read")
    x, y, z = dims[1], dims[2], dims[3] if n >= 3 else 1
    dt = np.dtype(endian + t)
    count = x * y * z
    if len(raw) < vox_offset + count * dt.itemsize:
        raise ValueError("The NIfTI file is shorter than its header says")
    data = np.frombuffer(raw, dtype=dt, count=count, offset=vox_offset).reshape(z, y, x)
    return [(_as_labels(data), {})]


def read_labels(path: Path, filename: str) -> List[Layer]:
    kind = kind_of(filename)
    reader = {"tiff": _read_tiff, "tiff-zip": _read_tiff_zip, "nrrd": _read_nrrd, "nifti": _read_nifti}[kind]
    try:
        return reader(Path(path))
    except _BROKEN as exc:
        raise ValueError(f"The file cannot be read: {exc}") from exc


_BROKEN = (OSError, EOFError, struct.error, zlib.error, zipfile.BadZipFile)


def open_parts(path: Path, filename: str, meta: dict) -> List[Part]:
    """The labels of the file with their places in the volume (ValueError when they have none)."""
    path = Path(path)
    kind = kind_of(filename)
    place = None
    try:
        if kind == "tiff-zip":
            parts = _zarr_parts(path, meta)
            if parts is not None:
                return parts
        if kind == "nrrd":
            layers, fields, keys = _read_nrrd_file(path)
            shape = layers[0][0].shape
            ours = "VolumeGallery_Origin" in keys or b"a region made in Volume Gallery" in path.open("rb").read(1024)
            whole = tuple(int(v) for v in shape[::-1]) in {tuple(level_dims(meta, lv["lod"])) for lv in _levels(meta)}
            if ours or not whole:                  # (another program's file of a level's size is that level, wherever it says it is)
                place = _nrrd_place(fields, keys, shape, meta)
                if place is None and ours:
                    raise ValueError("This region was exported from a volume of another size or voxel size: it has no place in this one")
        else:
            layers = read_labels(path, filename)
    except _BROKEN as exc:
        raise ValueError(f"The file cannot be read: {exc}") from exc
    level, origin = place or (match_level(meta, layers[0][0].shape), (0, 0, 0))
    return [Part(level, arr.shape[::-1], (lambda a=arr: a), [int(v) for v in values_of(arr)], origin, info) for arr, info in layers]


def match_level(meta: dict, shape) -> int:
    """The level whose size (x, y, z) is that of the labels (z, y, x)."""
    want = (int(shape[2]), int(shape[1]), int(shape[0]))
    sizes = []
    for lv in _levels(meta):
        dims = level_dims(meta, lv["lod"])
        if tuple(dims) == want:
            return int(lv["lod"])
        sizes.append(" \u00d7 ".join(str(v) for v in dims))
    raise ValueError(f"The labels are {' x '.join(str(v) for v in want)} voxels; the volume's levels are "
                     + ", ".join(sizes) + ". Labels must have the size of the volume (or of one of its levels).")


def values_of(arr: np.ndarray) -> np.ndarray:
    """The values other than 0, in order."""
    top = int(arr.max(initial=0))
    if top <= 0:
        return np.zeros(0, dtype=np.int64)
    if top <= 4_000_000:
        counts = np.bincount(arr.ravel(), minlength=top + 1) if arr.dtype.itemsize <= 4 else None
        if counts is not None:
            return np.nonzero(counts[1:])[0] + 1
    return np.unique(arr[arr > 0]).astype(np.int64)


def split(arr: np.ndarray, level: int, scale, values=None, origin=(0, 0, 0)):
    """One Mask per value of the layer, whose first voxel is `origin` (x, y, z) of the level: [(value, Mask)], smallest
    value first."""
    from scipy import ndimage
    from .region_grow import Mask
    values = values_of(arr) if values is None else values
    out = []
    ox, oy, oz = origin
    if not len(values):
        return out
    if int(values[-1]) <= 4_000_000:
        boxes = ndimage.find_objects(arr.astype(np.int32, copy=False) if arr.dtype.itemsize > 4 else arr)
        for v in values:
            sl = boxes[int(v) - 1]
            if sl is None:
                continue
            m = Mask.from_bool(arr[sl] == v, (ox + sl[2].start, oy + sl[1].start, oz + sl[0].start), level, scale)
            out.append((int(v), m))
    else:
        for v in values:
            zs, ys, xs = np.nonzero(arr == v)
            sl = (slice(zs.min(), zs.max() + 1), slice(ys.min(), ys.max() + 1), slice(xs.min(), xs.max() + 1))
            out.append((int(v), Mask.from_bool(arr[sl] == v, (ox + int(sl[2].start), oy + int(sl[1].start), oz + int(sl[0].start)), level, scale)))
    return out


__all__ = ["Part", "open_parts", "read_labels", "match_level", "split", "values_of", "kind_of", "_name_of"]
