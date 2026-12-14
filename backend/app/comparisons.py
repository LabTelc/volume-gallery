"""Dual dataset comparison (models.Comparison): the maths and checks the router needs.

How B lies relative to A is a similarity transform in physical units, p_B = s * Q * p_A + t, with Q a rotation and s a
uniform scale (s = 1: rigid). The browser computes it (landmark pairs fitted by least squares, js/compare/transform.js,
and/or a manual nudge) and applies it live when it shows the two volumes; this module only checks what is saved and
works out how well it fits the landmarks. Coordinates are micrometres in each volume's own frame: the corner of its first
voxel is the origin and a point at continuous voxel coordinates v is at v * voxelSpacing (converted from the volume's
unit). Physical coordinates do not depend on the level a view reads, so a saved alignment holds at every level.

Why live and not a resampled copy of B: nothing is written to disk (no budget, no waiting), and an alignment can be
changed at any time. A job that writes B again on A's grid can come later as a processing task of its own.
"""
import json
import math
from pathlib import Path
from typing import List, Optional, Sequence, Tuple

from sqlmodel import Session, select

from .models import Comparison

MAX_LANDMARKS = 64
MIN_FIT_LANDMARKS = 3
SCALE_RANGE = (1e-3, 1e3)
STATUSES = ("draft", "aligned")
MODES = ("rigid", "similarity")

# What volume.json's "unit" may say, in micrometres. An unknown or missing unit is taken to be micrometres, as the
# scale bars of the viewer do.
UNIT_UM = {
    "nm": 1e-3, "nanometer": 1e-3, "nanometre": 1e-3,
    "um": 1.0, "µm": 1.0, "μm": 1.0, "micrometer": 1.0, "micrometre": 1.0, "micron": 1.0,
    "mm": 1e3, "millimeter": 1e3, "millimetre": 1e3,
    "cm": 1e4, "centimeter": 1e4, "centimetre": 1e4,
    "m": 1e6, "meter": 1e6, "metre": 1e6,
}


class TransformError(ValueError):
    pass


def unit_factor(unit: Optional[str]) -> float:
    return UNIT_UM.get(str(unit or "").strip().lower(), 1.0)


def physical_extent(volume_dir: Path) -> Optional[List[float]]:
    """The size of the volume in micrometres along x, y, z (level 0), or None when its volume.json cannot be read."""
    try:
        meta = json.loads((volume_dir / "volume.json").read_text(encoding="utf-8"))
        dims = meta.get("originalDimensions") or meta["levels"][0]["dimensions"]
        spacing = meta.get("voxelSpacing") or [1.0, 1.0, 1.0]
        k = unit_factor(meta.get("unit"))
        return [float(dims[i]) * float(spacing[i] or 1.0) * k for i in range(3)]
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        return None


# ------------------------------------------------------------------------------------------- small linear algebra

def _matvec(m: Sequence[float], v: Sequence[float]) -> List[float]:
    return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]


def _det(m: Sequence[float]) -> float:
    return (m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]))


def scale_of(matrix: Sequence[float]) -> float:
    """s of a matrix s * Q (the cube root of its determinant)."""
    d = _det(matrix)
    return math.copysign(abs(d) ** (1.0 / 3.0), d)


def apply(transform: dict, p: Sequence[float]) -> List[float]:
    q = _matvec(transform["matrix"], p)
    t = transform["translation"]
    return [q[0] + t[0], q[1] + t[1], q[2] + t[2]]


def _finite_list(value, n: int, what: str) -> List[float]:
    if not isinstance(value, (list, tuple)) or len(value) != n:
        raise TransformError(f"{what} must be a list of {n} numbers")
    out = []
    for x in value:
        if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x):
            raise TransformError(f"{what} must hold finite numbers")
        out.append(float(x))
    return out


def clean_transform(raw: dict, extent_a: Optional[List[float]] = None, extent_b: Optional[List[float]] = None) -> dict:
    """Checks a transform from the browser and returns it in the stored form. Refused: a matrix that is not a rotation
    times a positive uniform scale (a shear, a mirror), a "rigid" one with a scale, a translation or landmark far
    outside the volumes, more than MAX_LANDMARKS pairs."""
    if not isinstance(raw, dict):
        raise TransformError("The transform must be an object")
    matrix = _finite_list(raw.get("matrix"), 9, "matrix")
    translation = _finite_list(raw.get("translation"), 3, "translation")
    mode = raw.get("mode", "similarity")
    if mode not in MODES:
        raise TransformError(f"mode must be one of {list(MODES)}")
    s = scale_of(matrix)
    if not (SCALE_RANGE[0] <= s <= SCALE_RANGE[1]):
        raise TransformError("The scale must be positive and between 0.001 and 1000 (a mirror image is not allowed)")
    q = [c / s for c in matrix]
    # Q^T Q must be the identity
    for i in range(3):
        for j in range(3):
            dot = q[i] * q[j] + q[3 + i] * q[3 + j] + q[6 + i] * q[6 + j]
            if abs(dot - (1.0 if i == j else 0.0)) > 1e-4:
                raise TransformError("The matrix must be a rotation times a uniform scale")
    if mode == "rigid" and abs(s - 1.0) > 1e-6:
        raise TransformError("A rigid transform has no scale (s = 1)")
    reach = 10.0 * max(max(extent_a or [0.0]), max(extent_b or [0.0]), 1.0)
    if any(abs(c) > reach for c in translation) and (extent_a or extent_b):
        raise TransformError("The translation puts B far outside A")
    landmarks_raw = raw.get("landmarks") or []
    if not isinstance(landmarks_raw, list):
        raise TransformError("landmarks must be a list")
    if len(landmarks_raw) > MAX_LANDMARKS:
        raise TransformError(f"At most {MAX_LANDMARKS} landmark pairs")
    landmarks = []
    for i, lm in enumerate(landmarks_raw):
        if not isinstance(lm, dict):
            raise TransformError("A landmark is an object {a, b}")
        a = _finite_list(lm.get("a"), 3, f"landmark {i + 1} a")
        b = _finite_list(lm.get("b"), 3, f"landmark {i + 1} b")
        for point, ext, name in ((a, extent_a, "A"), (b, extent_b, "B")):
            if ext and any(point[k] < -0.01 * ext[k] - 1e-6 or point[k] > 1.01 * ext[k] + 1e-6 for k in range(3)):
                raise TransformError(f"Landmark {i + 1} lies outside volume {name}")
        landmarks.append({"a": a, "b": b})
    return {"matrix": matrix, "translation": translation, "mode": mode, "landmarks": landmarks}


def residuals(transform: dict) -> Tuple[List[float], Optional[float]]:
    """How far each landmark of B is from where the transform puts its partner of A (micrometres), and their RMS
    (None without landmarks)."""
    out = []
    for lm in transform.get("landmarks") or []:
        p = apply(transform, lm["a"])
        out.append(math.dist(p, lm["b"]))
    rms = math.sqrt(sum(r * r for r in out) / len(out)) if out else None
    return out, rms


def parse(text: str) -> Optional[dict]:
    if not text:
        return None
    try:
        value = json.loads(text)
        return value if isinstance(value, dict) and "matrix" in value else None
    except ValueError:
        return None


# ------------------------------------------------------------------------------------------------- housekeeping

def forget_volume(session: Session, volume_id: int) -> int:
    """Deletes the comparisons a volume is part of (the volume is being deleted); the caller commits."""
    rows = session.exec(select(Comparison).where(
        (Comparison.volume_a_id == volume_id) | (Comparison.volume_b_id == volume_id))).all()
    for row in rows:
        session.delete(row)
    return len(rows)

