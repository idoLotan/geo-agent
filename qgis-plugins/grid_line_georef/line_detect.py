"""Find the straight grid line (or tick) the user clicked on, in a small image window.

Pure numpy so it can be unit tested.  Works for any orientation (rotated plans whose
grid lines appear diagonal) and ignores nearby text: text strokes do not form long
straight continuous runs.
"""

import math

import numpy as np


def detect_line(gray, cx, cy, offset_tol=6.0, min_run=None, angle_step=1.0, ambiguity=0.8):
    """Detect the line through (or near) the click.

    gray: 2-D array (0 = black). cx, cy: click position in array coordinates
    (x = column, y = row, pixel centres at integer + 0).
    offset_tol: how far (pixels) from the click the line may pass.
    Returns dict(x1, y1, x2, y2, angle_deg, length, foot=(x, y)) or None.
    """
    g = np.asarray(gray, dtype=float)
    if g.ndim != 2 or g.size < 25:
        return None
    h, w = g.shape
    med = float(np.median(g))
    lo = float(np.percentile(g, 0.5))
    if med - lo < 35:  # no contrast -> nothing to snap to
        return None
    thr = (lo + med) / 2.0
    ys, xs = np.nonzero(g < thr)
    if xs.size < 6:
        return None
    dx_all = xs - cx
    dy_all = ys - cy
    r = int(math.ceil(math.hypot(max(cx, w - cx), max(cy, h - cy)))) + 2
    if min_run is None:
        min_run = max(6, int(0.18 * min(h, w)))

    nb = int(math.ceil(offset_tol)) + 2  # offset bins -nb..nb
    best = None  # (score, theta, offset)
    angle_score = {}
    for theta in np.arange(0.0, 180.0, angle_step):
        t = math.radians(theta)
        dxu, dyu = math.cos(t), math.sin(t)  # line direction
        nx, ny = -dyu, dxu  # normal
        dist = dx_all * nx + dy_all * ny
        along = dx_all * dxu + dy_all * dyu
        b = np.rint(dist).astype(int)
        keep = np.abs(b) <= nb
        if not keep.any():
            continue
        occ = np.zeros((2 * nb + 1, 2 * r + 1), dtype=bool)
        occ[b[keep] + nb, np.rint(along[keep]).astype(int) + r] = True
        # strip of 3 offset bins
        strip = occ[:-2] | occ[1:-1] | occ[2:]
        offs = np.arange(-nb + 1, nb)
        valid = np.abs(offs) <= offset_tol
        for k in np.nonzero(valid)[0]:
            run = _longest_run(strip[k])
            if run and run[0] > angle_score.get(theta, 0):
                angle_score[theta] = run[0]
            if run and (best is None or run[0] > best[0] or
                        (run[0] == best[0] and abs(offs[k]) < abs(best[2]))):
                best = (run[0], theta, float(offs[k]), run[1] - r, run[2] - r)
    if best is None or best[0] < min_run:
        return None
    # ambiguous: another clearly different direction is almost as strong (crossing lines,
    # dense hatching, text) -> better to return nothing than a wrong direction
    rivals = [sc for th, sc in angle_score.items()
              if min(abs(th - best[1]), 180 - abs(th - best[1])) >= 12]
    if rivals and max(rivals) >= ambiguity * best[0]:
        return None

    # refine with total least squares on the pixels of the winning run
    _, theta, off, a0, a1 = best
    t = math.radians(theta)
    dxu, dyu = math.cos(t), math.sin(t)
    nx, ny = -dyu, dxu
    dist = dx_all * nx + dy_all * ny
    along = dx_all * dxu + dy_all * dyu
    sel = (np.abs(dist - off) <= 1.6) & (along >= a0 - 0.5) & (along <= a1 + 0.5)
    if sel.sum() < 3:
        return None
    px, py = xs[sel].astype(float), ys[sel].astype(float)
    mx, my = px.mean(), py.mean()
    cov = np.cov(np.vstack([px - mx, py - my]))
    evals, evecs = np.linalg.eigh(cov)
    ux, uy = evecs[:, 1]
    if abs(math.degrees(math.atan2(uy, ux)) % 180 - theta) > 20 and \
            abs(abs(math.degrees(math.atan2(uy, ux)) % 180 - theta) - 180) > 20:
        ux, uy = dxu, dyu  # degenerate fit, keep the search angle
    proj = (px - mx) * ux + (py - my) * uy
    p0, p1 = proj.min(), proj.max()
    x1, y1 = mx + p0 * ux, my + p0 * uy
    x2, y2 = mx + p1 * ux, my + p1 * uy
    s = (cx - mx) * ux + (cy - my) * uy
    foot = (mx + s * ux, my + s * uy)
    return {
        "x1": x1, "y1": y1, "x2": x2, "y2": y2,
        "angle_deg": math.degrees(math.atan2(uy, ux)) % 180.0,
        "length": p1 - p0, "foot": foot,
    }


def _longest_run(row, max_gap=2):
    """Longest run of True values allowing gaps up to max_gap. Returns (length, start, end)."""
    idx = np.nonzero(row)[0]
    if idx.size == 0:
        return None
    breaks = np.nonzero(np.diff(idx) > max_gap + 1)[0]
    starts = np.concatenate([[idx[0]], idx[breaks + 1]])
    ends = np.concatenate([idx[breaks], [idx[-1]]])
    lens = ends - starts + 1
    k = int(np.argmax(lens))
    return int(lens[k]), int(starts[k]), int(ends[k])
