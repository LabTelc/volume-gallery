"""Regions as files: a mask per region (NRRD or TIFF), all regions of a volume as an OME-Zarr label collection (a ZIP), and
the OME-Zarr label image of one region that the 3D view reads chunk by chunk (served by routers/regions.py, made here on
the fly from region_voxels: nothing is stored).

Coordinates: the voxels of a level of the volume; physical positions put the centre of voxel i at (i + 0.5) times the
level's voxel size, as the meshes made from the volume do, so a mask, the volume and its meshes line up in other programs.

* NRRD (`.nrrd`, gzip): the region's bounding box at the level, values 0 / 1, with `space origin` (the centre of its first
  voxel) and `space directions` (the voxel size): 3D Slicer and ITK place it where the volume is. The key/value pairs
  VolumeGallery_* (its first voxel, the size of the whole level, the name and colour) are for region_import.
  The pores of an analysis (helpers/pores.py) are written with their numbers instead (uint32).
* TIFF slices (`.zip`): the whole extent of the level, one 2D TIFF per Z position (values 0 / 255, the voxel size in the
  resolution tags) and a metadata.json, laid out as the volume's own TIFF stack export, so the two stack together.
* OME-Zarr labels (Zarr v2, `labels/<name>/`): uint8, 64^3 chunks, value 1 inside, the region's colour in `image-label`.
  Chunks with no voxel of the region are not written (readers take them as 0).
"""
import gzip
import json
import math
import re
import time
import zipfile
import zlib
from pathlib import Path
from typing import Iterator, List, Optional, Sequence, Tuple

import numpy as np

from .region_stats import level_dims
from .region_voxels import RegionVoxels, slabs
from .tiff_export import _UNIT_CM, _levels, _tiff_bytes, level_spacing

CHUNK = 64


def _unit(meta: dict) -> Optional[str]:
    return str(meta["unit"]) if meta.get("unit") else None


def export_voxels(rv: RegionVoxels, level: int, whole: bool) -> int:
    """How many voxels a file of the region at `level` holds (its box, or the whole level)."""
    if whole:
        w, h, d = level_dims(rv.meta, level)
        return w * h * d
    x0, x1, y0, y1, z0, z1 = rv.box(level)
    return max(0, x1 - x0) * max(0, y1 - y0) * max(0, z1 - z0)


def _layers(rv: RegionVoxels, level: int, box) -> Iterator[Tuple[int, np.ndarray]]:
    """(z, slices of the box inside the region as uint8 0/1) for the slices of the box, a few at a time."""
    x0, x1, y0, y1, z0, z1 = box
    for a, b in slabs(z0, z1, (x1 - x0) * (y1 - y0)):
        yield a, rv.layers(level, a, b, (x0, x1, y0, y1)).astype(np.uint8)


def _numbers(rv: RegionVoxels, level: int, box) -> Iterator[Tuple[int, np.ndarray]]:
    """_layers of the pores of an analysis: each voxel the number of its pore (little-endian uint32)."""
    x0, x1, y0, y1, z0, z1 = box
    for a, b in slabs(z0, z1, (x1 - x0) * (y1 - y0)):
        yield a, rv.numbers(level, a, b, (x0, x1, y0, y1)).astype("<u4", copy=False)


# ------------------------------------------------------------------------------------------------------ NRRD

def nrrd_header(meta: dict, level: int, box, name: str, color: str = "", numbered: bool = False) -> bytes:
    x0, x1, y0, y1, z0, z1 = box
    sx, sy, sz = level_spacing(meta, level)
    unit = _unit(meta)
    clean = re.sub(r"[\r\n]", " ", name)
    lines = [
        "NRRD0004",
        f"# {clean}: " + ("pores found in Volume Gallery (the number of the pore, 0 outside)" if numbered
                          else "a region made in Volume Gallery (1 inside, 0 outside)"),
        *(["type: uint32", "endian: little"] if numbered else ["type: uint8"]),
        "dimension: 3",
        "space dimension: 3",
        f"sizes: {x1 - x0} {y1 - y0} {z1 - z0}",
        f"space directions: ({sx:.9g},0,0) (0,{sy:.9g},0) (0,0,{sz:.9g})",
        f"space origin: ({(x0 + 0.5) * sx:.9g},{(y0 + 0.5) * sy:.9g},{(z0 + 0.5) * sz:.9g})",
        "kinds: domain domain domain",
        "encoding: gzip",
    ]
    if unit:
        lines.append(f'space units: "{unit}" "{unit}" "{unit}"')
    lines += [
        f"VolumeGallery_Origin:={x0} {y0} {z0}",
        "VolumeGallery_LevelSize:=" + " ".join(str(v) for v in level_dims(meta, level)),
        f"VolumeGallery_Name:={json.dumps(name)}",          # (JSON: the header is ASCII, a name need not be)
        f"VolumeGallery_Color:={color}",
    ]
    return ("\n".join(lines) + "\n\n").encode("ascii", "replace")


def nrrd_stream(rv: RegionVoxels, level: int, name: str, color: str = "") -> Iterator[bytes]:
    """The NRRD file of the region's box at `level`, piece by piece (its data gzip-compressed as it is made)."""
    box = rv.box(level)
    numbered = hasattr(rv, "numbers")
    yield nrrd_header(rv.meta, level, box, name, color, numbered)
    comp = zlib.compressobj(6, zlib.DEFLATED, 31)          # (wbits 31: a gzip stream)
    for _z, layers in (_numbers if numbered else _layers)(rv, level, box):
        data = comp.compress(layers.tobytes())
        if data:
            yield data
    yield comp.flush()


# ------------------------------------------------------------------------------------------------------ TIFF

def write_tiff_zip(rv: RegionVoxels, level: int, out: Path, name: str, title: str = "", region: str = "", color: str = "") -> None:
    """The whole extent of `level` as one 2D TIFF per Z position (0 / 255) in a ZIP, laid out as the volume's own TIFF stack
    export (helpers/tiff_export.py): `<name>/slice_0000.tif ...` with the voxel size in the resolution tags, and
    `<name>/metadata.json`. The slices are deflated (a mask is mostly zeros); the empty slice is encoded once."""
    w, h, d = level_dims(rv.meta, level)
    spacing = level_spacing(rv.meta, level)
    unit = _unit(rv.meta) or ""
    cm = _UNIT_CM.get(unit.lower())
    resolution = (1.0 / (spacing[0] * cm), 1.0 / (spacing[1] * cm)) if cm and spacing[0] > 0 and spacing[1] > 0 else None
    digits = max(4, len(str(d - 1)))
    stamp = time.gmtime()[:6]
    x0, x1, y0, y1, z0, z1 = rv.box(level)
    some = x1 > x0 and y1 > y0 and z1 > z0
    info = {
        "title": title, "region": region, "color": color or None, "level": level, "dimensions": [w, h, d], "dataType": "uint8",
        "voxelSize": spacing, "unit": unit or None, "sliceAxis": "z", "slices": d,
        "values": {"0": "outside the region", "255": "inside the region"},
        "note": "Slices are 2D TIFF files, one per Z position, in order, with the size of the volume's level "
                f"{level}: they stack with the volume's own TIFF export of that level.",
    }
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
        def add(filename: str, data: bytes) -> None:
            entry = zipfile.ZipInfo(f"{name}/{filename}", date_time=stamp)
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o644 << 16
            zf.writestr(entry, data, compresslevel=6)

        add("metadata.json", (json.dumps(info, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
        empty = np.zeros((h, w), dtype=np.uint8)
        empty_tif = _tiff_bytes(empty, resolution)
        layers = _layers(rv, level, (x0, x1, y0, y1, z0, z1)) if some else iter(())
        start, cur = 0, None   # (one slab of the box in memory at a time)
        for z in range(d):
            if some and z0 <= z < z1:
                if cur is None or z >= start + cur.shape[0]:
                    start, cur = next(layers)
                page = empty.copy()
                page[y0:y1, x0:x1] = cur[z - start] * 255
                add(f"slice_{z:0{digits}d}.tif", _tiff_bytes(page, resolution))
            else:
                add(f"slice_{z:0{digits}d}.tif", empty_tif)


# --------------------------------------------------------------------------------------------- OME-Zarr labels

def _hex_rgba(color: str) -> List[int]:
    c = (color or "#ffb020").lstrip("#")
    try:
        return [int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), 255]
    except (ValueError, IndexError):
        return [255, 176, 32, 255]


def zarr_levels(meta: dict, levels: Optional[Sequence[int]] = None) -> List[int]:
    return [lv["lod"] for lv in _levels(meta) if levels is None or lv["lod"] in levels]


def label_attrs(meta: dict, name: str, color: str, levels: Sequence[int]) -> dict:
    """`.zattrs` of a region's label image: multiscales over `levels` (dataset path = the level's number) and image-label."""
    unit = _unit(meta)
    unit = {"um": "micrometer", "µm": "micrometer", "μm": "micrometer", "nm": "nanometer", "mm": "millimeter",
            "cm": "centimeter", "m": "meter"}.get(unit, unit)
    axes = [{"name": a, "type": "space", **({"unit": unit} if unit else {})} for a in ("z", "y", "x")]
    datasets = []
    for lv in levels:
        sx, sy, sz = level_spacing(meta, lv)
        datasets.append({"path": str(lv), "coordinateTransformations": [{"type": "scale", "scale": [sz, sy, sx]}]})
    return {
        "multiscales": [{"version": "0.4", "name": name, "axes": axes, "datasets": datasets}],
        "image-label": {"version": "0.4", "colors": [{"label-value": 1, "rgba": _hex_rgba(color)}],
                        "properties": [{"label-value": 1, "name": name}]},
    }


def label_array(meta: dict, level: int) -> dict:
    w, h, d = level_dims(meta, level)
    return {"zarr_format": 2, "shape": [d, h, w], "chunks": [CHUNK, CHUNK, CHUNK], "dtype": "|u1", "compressor": None,
            "fill_value": 0, "order": "C", "filters": None, "dimension_separator": "/"}


def label_chunk(rv: RegionVoxels, level: int, cz: int, cy: int, cx: int) -> Optional[bytes]:
    """The chunk (64^3 uint8, C order, padded with 0 past the level's edge) or None when no voxel of it is inside."""
    w, h, d = level_dims(rv.meta, level)
    x0, x1, y0, y1, z0, z1 = rv.box(level)
    a0, a1 = max(x0, cx * CHUNK), min(x1, (cx + 1) * CHUNK, w)
    b0, b1 = max(y0, cy * CHUNK), min(y1, (cy + 1) * CHUNK, h)
    c0, c1 = max(z0, cz * CHUNK), min(z1, (cz + 1) * CHUNK, d)
    if a1 <= a0 or b1 <= b0 or c1 <= c0:
        return None
    inside = rv.layers(level, c0, c1, (a0, a1, b0, b1))
    if not inside.any():
        return None
    out = np.zeros((CHUNK, CHUNK, CHUNK), dtype=np.uint8)
    out[c0 - cz * CHUNK: c1 - cz * CHUNK, b0 - cy * CHUNK: b1 - cy * CHUNK, a0 - cx * CHUNK: a1 - cx * CHUNK] = inside
    return out.tobytes()


def chunks_of(rv: RegionVoxels, level: int) -> Iterator[Tuple[int, int, int]]:
    x0, x1, y0, y1, z0, z1 = rv.box(level)
    if x1 <= x0 or y1 <= y0 or z1 <= z0:
        return
    for cz in range(z0 // CHUNK, (z1 - 1) // CHUNK + 1):
        for cy in range(y0 // CHUNK, (y1 - 1) // CHUNK + 1):
            for cx in range(x0 // CHUNK, (x1 - 1) // CHUNK + 1):
                yield cz, cy, cx


def safe_name(name: str, taken: set) -> str:
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._") or "region"
    out, n = base, 2
    while out.lower() in taken:
        out = f"{base}_{n}"
        n += 1
    taken.add(out.lower())
    return out


def write_labels_zip(regions: Sequence[Tuple[str, str, RegionVoxels]], level: int, out: Path, title: str) -> List[str]:
    """All regions (name, colour, voxels) as an OME-Zarr label collection at `level`, in a ZIP:
    `<title>.zarr/labels/<name>/` per region, plus `regions.csv` (folder, name, colour). Returns the folder names."""
    root = re.sub(r"[^A-Za-z0-9._-]+", "_", title).strip("._") or "volume"
    root = f"{root}_regions.zarr"
    taken: set = set()
    names = []
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        z.writestr(f"{root}/.zgroup", json.dumps({"zarr_format": 2}))
        z.writestr(f"{root}/labels/.zgroup", json.dumps({"zarr_format": 2}))
        rows = ["folder,name,color"]
        for name, color, rv in regions:
            folder = safe_name(name, taken)
            names.append(folder)
            base = f"{root}/labels/{folder}"
            z.writestr(f"{base}/.zgroup", json.dumps({"zarr_format": 2}))
            z.writestr(f"{base}/.zattrs", json.dumps(label_attrs(rv.meta, name, color, [level]), ensure_ascii=False))
            arr = label_array(rv.meta, level)
            z.writestr(f"{base}/{level}/.zarray", json.dumps(arr))
            for cz, cy, cx in chunks_of(rv, level):
                data = label_chunk(rv, level, cz, cy, cx)
                if data is not None:
                    z.writestr(f"{base}/{level}/{cz}/{cy}/{cx}", data)
            rows.append(",".join([folder, '"' + name.replace('"', '""') + '"', color]))
        z.writestr(f"{root}/labels/.zattrs", json.dumps({"labels": names}))
        z.writestr("regions.csv", "\n".join(rows) + "\n")
    return names


def gzip_bytes(data: bytes) -> bytes:
    return gzip.compress(data, compresslevel=1)


_EMPTY_CHUNK_GZ: Optional[bytes] = None


def empty_chunk_gz() -> bytes:
    """A chunk with no voxel of the region (64^3 zeros), gzipped: a few hundred bytes, made once. Served instead of a 404
    (which Zarr readers take as the same thing), so a browser's network panel and the server log show no errors."""
    global _EMPTY_CHUNK_GZ
    if _EMPTY_CHUNK_GZ is None:
        _EMPTY_CHUNK_GZ = gzip.compress(bytes(CHUNK ** 3), compresslevel=9)
    return _EMPTY_CHUNK_GZ
