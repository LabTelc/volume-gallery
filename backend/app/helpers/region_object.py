"""Regions as VG objects (`.vgobj`, JSON): the shape itself, by its position and size, not its voxels. It imports into any
volume, whatever its size, voxel size or levels, and is an editable shape there again.

    {"format": "volume-gallery-object", "version": 1, "unit": "µm" | null, "voxelSize": [x, y, z], "objects": [
        {"kind": "box" | "ellipsoid" | "cylinder", "name", "color", "description",
         "position": [x, y, z],            its centre
         "size": [x, y, z],                its full lengths along its own axes
         "axis": "z",                      cylinders
         "rotation": [w, x, y, z]},        when turned
        {"kind": "rectangle" | "ellipse" | "polygon", ..., "plane": "xy" | "xz" | "yz",
         "position": p, "thickness": t,    along the plane's normal: its middle and its thickness
         "points": [[u, v], ...]}]}        in the plane

Lengths are physical, in `unit`, from the volume's corner (the lower side of voxel 0). In a volume with a length unit they
are converted to it; when neither volume has one the numbers are taken as they are. When only one of the two has a unit
there is no common length: the shape then keeps its position and size in voxels (`voxelSize` is the source volume's).

Nothing is checked against the volume: an object may lie partly or wholly outside it.
"""
import json
import math
import re
from typing import List, Optional, Tuple

from .region_stats import (AXES, MAX_POLYGON_POINTS, MAX_THICKNESS, PLANES, SHAPE_KINDS, SLICE_KINDS, clean_rotation)
from .tiff_export import _UNIT_CM, level_spacing

FORMAT = "volume-gallery-object"
VERSION = 1
MAX_BYTES = 16 * 1024 * 1024
_LARGEST = 1e9          # (of a coordinate or size in voxels: what is stored stays a sane number)


def has_shape(kind: str) -> bool:
    """Whether the region is a shape (a grown or an imported one is a set of voxels)."""
    return kind in SHAPE_KINDS or kind in SLICE_KINDS


def _num(v: float) -> float:
    return float(f"{v:.9g}")


def to_object(meta: dict, kind: str, spec: dict, name: str, color: str, description: str = "") -> dict:
    if not has_shape(kind):
        raise ValueError("A grown or imported region is a set of voxels, not a shape: export it as NRRD or TIFF")
    sp = level_spacing(meta, 0)
    out = {"kind": kind, "name": name, "color": color, "description": description}
    if kind in SHAPE_KINDS:
        out["position"] = [_num(c * s) for c, s in zip(spec["center"], sp)]
        out["size"] = [_num(2 * h * s) for h, s in zip(spec["half"], sp)]
        if kind == "cylinder":
            out["axis"] = spec.get("axis") or "z"
        if spec.get("rotation"):
            out["rotation"] = spec["rotation"]
        return out
    iu, iv, n = PLANES[spec["plane"]]
    t = int(spec["thickness"])
    first = int(spec["index"]) - (t - 1) // 2
    out.update(plane=spec["plane"], position=_num((first + t / 2) * sp[n]), thickness=_num(t * sp[n]),
               points=[[_num(u * sp[iu]), _num(v * sp[iv])] for u, v in spec["points"]])
    return out


def to_file(meta: dict, objects: List[dict]) -> bytes:
    doc = {"format": FORMAT, "version": VERSION, "unit": str(meta["unit"]) if meta.get("unit") else None,
           "voxelSize": level_spacing(meta, 0), "objects": objects}
    return (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _numbers(v, count: int, what: str, positive: bool = False) -> List[float]:
    ok = isinstance(v, list) and len(v) == count and all(isinstance(a, (int, float)) and not isinstance(a, bool) for a in v)
    if not ok or not all(math.isfinite(a) and (a > 0 or not positive) for a in v):
        raise ValueError(f"{what} must be {count} number{'s' if count > 1 else ''}{' above 0' if positive else ''}")
    return [float(a) for a in v]


def _text(v, limit: int) -> str:
    return v.strip()[:limit] if isinstance(v, str) else ""


def _factors(doc: dict, meta: dict) -> Tuple[List[float], bool]:
    """(what a length of the file along x, y, z is multiplied by to be in level-0 voxels of the volume, whether the
    voxels were matched because there is no common length)."""
    here = level_spacing(meta, 0)
    there = _numbers(doc.get("voxelSize"), 3, "The file's voxelSize", positive=True)
    a, b = (_UNIT_CM.get(str(u or "").lower()) for u in (doc.get("unit"), meta.get("unit")))
    if bool(a) != bool(b):
        return [1.0 / s for s in there], True
    ratio = a / b if a and b else 1.0
    return [ratio / s if s > 0 else 1.0 for s in here], False


def _spec(obj: dict, k: List[float]) -> Tuple[dict, bool]:
    """(the shape as stored, whether its thickness was cut to the most a slice region may have)."""
    kind = obj["kind"]
    if kind in SHAPE_KINDS:
        at = _numbers(obj.get("position"), 3, "Its position")
        size = _numbers(obj.get("size"), 3, "Its size", positive=True)
        spec = {"center": [round(v * f, 3) for v, f in zip(at, k)], "half": [max(0.001, round(v * f / 2, 3)) for v, f in zip(size, k)]}
        if max(map(abs, spec["center"] + spec["half"])) > _LARGEST:
            raise ValueError("Its position or size is too large")
        rotation = clean_rotation(obj.get("rotation"))
        if rotation:
            spec["rotation"] = rotation
        if kind == "cylinder":
            spec["axis"] = obj.get("axis") or "z"
            if spec["axis"] not in AXES:
                raise ValueError("The axis of a cylinder is x, y or z")
        return spec, False
    plane = obj.get("plane")
    if not isinstance(plane, str) or plane not in PLANES:
        raise ValueError("Its plane must be xy, xz or yz")
    iu, iv, n = PLANES[plane]
    points = obj.get("points")
    fewest, most = (3, MAX_POLYGON_POINTS) if kind == "polygon" else (2, 2)
    if not isinstance(points, list) or not fewest <= len(points) <= most:
        raise ValueError(f"Its points must be {fewest}" + (f" to {most}" if most > fewest else ""))
    pts = [_numbers(p, 2, "Each of its points") for p in points]
    pts = [[round(u * k[iu], 2), round(v * k[iv], 2)] for u, v in pts]
    middle = _numbers([obj.get("position")], 1, "Its position")[0] * k[n]
    thick = _numbers([obj.get("thickness")], 1, "Its thickness", positive=True)[0] * k[n]
    if max([abs(middle), thick] + [abs(c) for p in pts for c in p]) > _LARGEST:
        raise ValueError("Its position or size is too large")
    for a in (0, 1):                               # (much coarser voxels: an extent never rounds to nothing)
        if max(p[a] for p in pts) - min(p[a] for p in pts) < 0.01:
            top = max(range(len(pts)), key=lambda i: points[i][a])
            pts[top][a] = round(pts[top][a] + 0.01, 2)
    want = max(1, round(thick))
    t = min(MAX_THICKNESS, want)
    first = math.floor(middle - t / 2 + 0.5 + 1e-6)          # (whole slices: the nearest)
    return {"plane": plane, "index": first + (t - 1) // 2, "thickness": t, "points": pts}, want > t


def read_objects(data: bytes, meta: dict) -> Tuple[List[dict], List[str]]:
    """([{kind, spec, name, color, description}], notes for the task's log): the objects of a file as regions of the volume
    `meta` describes. ValueError when it is not such a file."""
    try:
        doc = json.loads(data.decode("utf-8-sig"))
    except (ValueError, RecursionError):
        raise ValueError("The file is not a VG object")
    if not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(doc.get("objects"), list):
        raise ValueError("The file is not a VG object")
    if not isinstance(doc.get("version"), int) or doc["version"] > VERSION:
        raise ValueError("This VG object was made by a newer version of the gallery")
    if not doc["objects"]:
        raise ValueError("The file holds no object")
    k, by_voxels = _factors(doc, meta)
    notes: List[str] = []
    if by_voxels:
        notes.append("Only one of the two volumes has a length unit: position and size were kept in voxels")
    out = []
    for i, obj in enumerate(doc["objects"], 1):
        if not isinstance(obj, dict) or not isinstance(obj.get("kind"), str) or not has_shape(obj["kind"]):
            raise ValueError(f"Object {i} of the file is of an unknown kind")
        name = " ".join(_text(obj.get("name"), 120).split()) or f"Object {i}"
        try:
            spec, cut = _spec(obj, k)
        except ValueError as exc:
            raise ValueError(f"Object {i} ({name}): {exc}")
        if cut:
            notes.append(f"{name}: its thickness was cut to {MAX_THICKNESS} slices, the most a slice region may have")
        color: Optional[str] = obj.get("color")
        out.append({"kind": obj["kind"], "spec": spec, "name": name, "description": _text(obj.get("description"), 4000),
                    "color": color.lower() if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color) else None})
    return out, notes
