"""Pure-math part of the plugin (no QGIS imports, so it can be unit tested).

Image pixel coordinates (px, py) have their origin at the top-left corner of the
image, px grows to the right and py grows downwards (GDAL convention).

Every observation is a click on a grid line:
  * axis "X": a vertical line / meridian; the user knows only its X (easting / longitude)
  * axis "Y": a horizontal line / parallel; the user knows only its Y (northing / latitude)

So each click gives ONE linear equation.  The result is a GDAL geotransform
    X = gt0 + gt1*px + gt2*py
    Y = gt3 + gt4*px + gt5*py
"""

import math
import re

import numpy as np

AXIS_X = "X"
AXIS_Y = "Y"

MODEL_AUTO = "auto"
MODEL_SIMILARITY = "similarity"
MODEL_AFFINE = "affine"


class TransformError(Exception):
    pass


# --------------------------------------------------------------------------- parsing
_DMS_HINT = re.compile(r"[°º'’′\"”″:dDmMsS]")


def parse_value(text):
    """Parse a number typed by the user.

    Accepts: 180000, 180,000, 180 000, 34.75, 34,75, 34°45'30", 34 45 30, 34:45:30, 31°N, 34°W
    Returns a float.  Raises ValueError.
    """
    if text is None:
        raise ValueError("empty")
    t = str(text).strip()
    if not t:
        raise ValueError("empty")
    t = t.replace("״", '"').replace("׳", "'").replace("−", "-")

    sign = 1.0
    upper = t.upper()
    if upper.endswith(("S", "W")) or upper.startswith(("S", "W")):
        sign = -1.0
    t = re.sub(r"^[NnSsEeWw]\s*|\s*[NnSsEeWw]$", "", t)

    # thousands separators: 180,000 / 180 000 / 1,234,567.5
    if re.fullmatch(r"[-+]?\d{1,3}([, ]\d{3})+(\.\d+)?", t):
        return sign * float(t.replace(",", "").replace(" ", ""))

    nums = re.findall(r"[-+]?\d+(?:[.,]\d+)?", t)
    if not nums:
        raise ValueError("no number in %r" % text)
    nums = [float(n.replace(",", ".")) for n in nums]

    if len(nums) == 1 and not _DMS_HINT.search(t):
        return sign * nums[0]
    if len(nums) > 3:
        raise ValueError("too many numbers in %r" % text)

    deg = nums[0]
    if deg < 0 or t.lstrip().startswith("-"):
        sign = -sign
        deg = abs(deg)
    minutes = nums[1] if len(nums) > 1 else 0.0
    seconds = nums[2] if len(nums) > 2 else 0.0
    if minutes >= 60 or seconds >= 60:
        raise ValueError("minutes/seconds must be < 60")
    return sign * (deg + minutes / 60.0 + seconds / 3600.0)


# --------------------------------------------------------------------------- solving
class Observation:
    __slots__ = ("axis", "value", "px", "py", "enabled")

    def __init__(self, axis, value, px, py, enabled=True):
        self.axis = axis
        self.value = float(value)
        self.px = float(px)
        self.py = float(py)
        self.enabled = enabled


class Solution:
    def __init__(self, gt, model, residuals, residuals_px):
        self.gt = tuple(float(v) for v in gt)
        self.model = model
        self.residuals = residuals  # map units, same order as the observations passed in (None if disabled)
        self.residuals_px = residuals_px  # pixels
        used = [r for r in residuals if r is not None]
        self.rms = math.sqrt(sum(r * r for r in used) / len(used)) if used else 0.0
        used_px = [r for r in residuals_px if r is not None]
        self.rms_px = math.sqrt(sum(r * r for r in used_px) / len(used_px)) if used_px else 0.0

    # forward transform
    def pixel_to_map(self, px, py):
        g = self.gt
        return g[0] + g[1] * px + g[2] * py, g[3] + g[4] * px + g[5] * py

    def predict(self, axis, px, py):
        x, y = self.pixel_to_map(px, py)
        return x if axis == AXIS_X else y

    def pixel_size(self):
        g = self.gt
        return math.hypot(g[1], g[4]), math.hypot(g[2], g[5])

    def rotation_deg(self):
        g = self.gt
        return math.degrees(math.atan2(g[4], g[1]))

    def line_in_image(self, axis, value, width, height):
        """End points (in pixels) of the line {axis == value} clipped to the image, or None."""
        g = self.gt
        if axis == AXIS_X:
            a, b, c = g[1], g[2], g[0] - value
        else:
            a, b, c = g[4], g[5], g[3] - value
        return clip_line(a, b, c, width, height)


def clip_line(a, b, c, width, height):
    """Intersect a*px + b*py + c = 0 with the rectangle [0,width]x[0,height]."""
    pts = []
    eps = 1e-9
    if abs(b) > eps:
        for px in (0.0, float(width)):
            py = -(a * px + c) / b
            if -eps <= py <= height + eps:
                pts.append((px, py))
    if abs(a) > eps:
        for py in (0.0, float(height)):
            px = -(b * py + c) / a
            if -eps <= px <= width + eps:
                pts.append((px, py))
    uniq = []
    for p in pts:
        if all(math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6 for q in uniq):
            uniq.append(p)
    if len(uniq) < 2:
        return None
    # farthest pair
    best = max(((p, q) for i, p in enumerate(uniq) for q in uniq[i + 1:]),
               key=lambda pq: math.hypot(pq[0][0] - pq[1][0], pq[0][1] - pq[1][1]))
    return best


def _normalise(obs):
    """Centre/scale coordinates for numerical stability (ITM values are ~10^5)."""
    pxs = np.array([o.px for o in obs])
    pys = np.array([o.py for o in obs])
    p0x, p0y = pxs.mean(), pys.mean()
    ps = max(np.abs(pxs - p0x).max(), np.abs(pys - p0y).max(), 1.0)
    xs = np.array([o.value for o in obs if o.axis == AXIS_X] or [0.0])
    ys = np.array([o.value for o in obs if o.axis == AXIS_Y] or [0.0])
    return p0x, p0y, ps, xs.mean(), ys.mean()


def _solve_similarity(obs, norm):
    p0x, p0y, ps, x0, y0 = norm
    rows, rhs = [], []
    for o in obs:
        u, v = (o.px - p0x) / ps, (o.py - p0y) / ps
        if o.axis == AXIS_X:  # X = a*u + b*v + c
            rows.append([u, v, 1.0, 0.0])
            rhs.append(o.value - x0)
        else:  # Y = b*u - a*v + d
            rows.append([-v, u, 0.0, 1.0])
            rhs.append(o.value - y0)
    A, r = np.array(rows), np.array(rhs)
    if np.linalg.matrix_rank(A, tol=1e-9) < 4:
        return None
    (a, b, c, d), *_ = np.linalg.lstsq(A, r, rcond=None)
    # back to pixel space
    A1, B1, C1 = a / ps, b / ps, c + x0 - (a * p0x + b * p0y) / ps
    A2, B2, C2 = b / ps, -a / ps, d + y0 - (b * p0x - a * p0y) / ps
    return (C1, A1, B1, C2, A2, B2)


def _solve_affine_axis(obs, axis, norm):
    p0x, p0y, ps, x0, y0 = norm
    m0 = x0 if axis == AXIS_X else y0
    sel = [o for o in obs if o.axis == axis]
    if len(sel) < 3:
        return None
    A = np.array([[(o.px - p0x) / ps, (o.py - p0y) / ps, 1.0] for o in sel])
    r = np.array([o.value - m0 for o in sel])
    if np.linalg.matrix_rank(A, tol=1e-9) < 3:
        return None
    (a, b, c), *_ = np.linalg.lstsq(A, r, rcond=None)
    return a / ps, b / ps, c + m0 - (a * p0x + b * p0y) / ps


def solve(observations, model=MODEL_AUTO):
    """Return a Solution, or raise TransformError with a Hebrew message."""
    active = [o for o in observations if o.enabled]
    nx = sum(1 for o in active if o.axis == AXIS_X)
    ny = sum(1 for o in active if o.axis == AXIS_Y)
    if nx < 1 or ny < 1 or nx + ny < 4:
        raise TransformError(
            "צריך לפחות 4 נקודות, כולל קווים בשני הכיוונים "
            "(למשל 2 קווים אנכיים + 2 קווים אופקיים). כרגע: X=%d, Y=%d" % (nx, ny))

    dx = len(set(round(o.value, 9) for o in active if o.axis == AXIS_X))
    dy = len(set(round(o.value, 9) for o in active if o.axis == AXIS_Y))
    if dx + dy < 3:
        raise TransformError(
            "צריך לפחות 3 קווים עם ערכים שונים (למשל 2 קווי X וקו Y אחד) – "
            "קו אחד בכל כיוון קובע מיקום וסיבוב, אבל לא קנה מידה.")

    norm = _normalise(active)
    gt = None
    used_model = None

    if model in (MODEL_AUTO, MODEL_AFFINE):
        rx = _solve_affine_axis(active, AXIS_X, norm)
        ry = _solve_affine_axis(active, AXIS_Y, norm)
        if rx and ry:
            gt = (rx[2], rx[0], rx[1], ry[2], ry[0], ry[1])
            used_model = MODEL_AFFINE
        elif model == MODEL_AFFINE:
            raise TransformError(
                "למודל אפיני צריך לכל כיוון לפחות 3 נקודות שאינן על ישר אחד "
                "(למשל 2 לחיצות על אותו קו אנכי – למעלה ולמטה – ועוד לחיצה על קו אנכי אחר).")

    if gt is None:
        gt = _solve_similarity(active, norm)
        used_model = MODEL_SIMILARITY
        if gt is None:
            raise TransformError("הנקודות אינן מספיקות לפתרון – הוסף לחיצות על קווים נוספים.")

    det = gt[1] * gt[5] - gt[2] * gt[4]
    if abs(det) < 1e-18:
        raise TransformError("הטרנספורמציה מנוונת – בדוק שהערכים נכונים ושסוג הקו (X/Y) נכון.")

    sol_tmp = Solution(gt, used_model, [], [])
    residuals, residuals_px = [], []
    for o in observations:
        if not o.enabled:
            residuals.append(None)
            residuals_px.append(None)
            continue
        res = sol_tmp.predict(o.axis, o.px, o.py) - o.value
        grad = math.hypot(gt[1], gt[2]) if o.axis == AXIS_X else math.hypot(gt[4], gt[5])
        residuals.append(res)
        residuals_px.append(res / grad if grad else 0.0)
    return Solution(gt, used_model, residuals, residuals_px)


def round_unit(values):
    """Largest power of ten that divides all typed values (e.g. 180500, 181000 -> 100)."""
    for k in range(6, -7, -1):
        u = 10.0 ** k
        if values and all(abs(v / u - round(v / u)) < 1e-6 for v in values):
            return u
    return None


def suggest_value(axis, px, py, solution, raw_values, to_raw):
    """Pre-fill for the value dialog: the predicted value, rounded like the values already typed.

    raw_values: raw (as typed) values already entered on this axis
    to_raw: function converting a map value to the raw value (undo multiplier/offset)
    """
    if solution is None:
        return None
    raw = to_raw(solution.predict(axis, px, py))
    unit = round_unit(raw_values)
    if unit:
        raw = round(raw / unit) * unit
    return raw


def digit_swap_candidates(raw):
    """Values made from the same digits in another order – typical of reading/typing a number
    right-to-left (e.g. 261700 typed as 700261). Returns a list of floats."""
    if raw is None or abs(raw - round(raw)) > 1e-9:
        return []
    s = str(int(round(abs(raw))))
    if len(s) < 4:
        return []
    sign = -1.0 if raw < 0 else 1.0
    n = len(s)
    # most likely first: halves swapped (700261 -> 261700), then other splits, then full reversal
    splits = sorted(range(1, n), key=lambda k: abs(k - n / 2.0))
    out = []
    for c in [s[k:] + s[:k] for k in splits] + [s[::-1]]:
        if c != s and not c.startswith("0") and c not in out:
            out.append(c)
    return [sign * float(c) for c in out]


def implausible_reason(value, axis, extent=None, solution=None, px=None, py=None, tol=None):
    """Why a typed map value looks wrong, or None.

    extent: (xmin, ymin, xmax, ymax) valid range of the CRS (with some margin)
    solution / px, py / tol: predicted value at the click and allowed deviation (map units)
    """
    if extent:
        lo, hi = (extent[0], extent[2]) if axis == AXIS_X else (extent[1], extent[3])
        if not lo <= value <= hi:
            return "range", None
    if solution is not None and tol:
        pred = solution.predict(axis, px, py)
        if abs(pred - value) > tol:
            return "far", pred
    return None


def best_correction(raw, to_map, axis, extent=None, solution=None, px=None, py=None, tol=None):
    """Among digit-swapped versions of raw, the one that is plausible (closest to the prediction)."""
    best, best_d = None, None
    for c in digit_swap_candidates(raw):
        v = to_map(c)
        if implausible_reason(v, axis, extent, solution, px, py, tol):
            continue
        d = abs(solution.predict(axis, px, py) - v) if solution is not None else 0.0
        if best is None or d < best_d - 1e-9:  # ties keep the more likely (earlier) candidate
            best, best_d = c, d
    return best
