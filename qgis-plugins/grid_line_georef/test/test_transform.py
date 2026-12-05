"""Run: python3 -m pytest test  (from the plugin folder) – needs only numpy."""
import math
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest  # noqa: E402

from transform import (  # noqa: E402
    AXIS_X, AXIS_Y, MODEL_AFFINE, MODEL_SIMILARITY, Observation, TransformError,
    parse_value, solve, suggest_value,
)

# a "true" rotated/scaled ITM transform: 0.5 m pixels, rotated 1.5 degrees
S, TH = 0.5, math.radians(1.5)
GT = (180000.0, S * math.cos(TH), S * math.sin(TH), 660000.0, S * math.sin(TH), -S * math.cos(TH))


def inv(x, y, gt=GT):
    a, b, d, e = gt[1], gt[2], gt[4], gt[5]
    det = a * e - b * d
    dx, dy = x - gt[0], y - gt[3]
    return (e * dx - b * dy) / det, (-d * dx + a * dy) / det


def click_on_x(xval, y, noise=0.0):
    px, py = inv(xval, y)
    return Observation(AXIS_X, xval, px + random.gauss(0, noise), py + random.gauss(0, noise))


def click_on_y(yval, x, noise=0.0):
    px, py = inv(x, yval)
    return Observation(AXIS_Y, yval, px + random.gauss(0, noise), py + random.gauss(0, noise))


def test_similarity_two_plus_two():
    obs = [click_on_x(180500, 659000), click_on_x(181500, 658500),
           click_on_y(659500, 180300), click_on_y(658000, 181800)]
    sol = solve(obs)
    assert sol.model == MODEL_SIMILARITY
    for a, b in zip(sol.gt, GT):
        assert a == pytest.approx(b, abs=1e-6)
    assert sol.rms < 1e-6


def test_affine_with_two_clicks_per_line():
    obs = [click_on_x(180500, 659900), click_on_x(180500, 657800), click_on_x(181500, 659000),
           click_on_y(659500, 180100), click_on_y(659500, 182000), click_on_y(658000, 181000)]
    sol = solve(obs)
    assert sol.model == MODEL_AFFINE
    for a, b in zip(sol.gt, GT):
        assert a == pytest.approx(b, abs=1e-6)


def test_noise_and_residual_flags():
    random.seed(1)
    obs = [click_on_x(x, y, 0.5) for x in (180500, 181000, 181500) for y in (659900, 657900)]
    obs += [click_on_y(y, x, 0.5) for y in (658000, 659000) for x in (180100, 182000)]
    obs.append(Observation(AXIS_X, 181000, *inv(181030, 659000)))  # wrong by 30 m
    sol = solve(obs)
    worst = max(range(len(obs)), key=lambda i: abs(sol.residuals[i]))
    assert worst == len(obs) - 1
    obs[-1].enabled = False
    sol2 = solve(obs)
    assert sol2.residuals[-1] is None and sol2.rms_px < 2


def test_not_enough():
    with pytest.raises(TransformError):
        solve([click_on_x(180500, 659000), click_on_x(181000, 659000), click_on_x(181500, 659000)])
    with pytest.raises(TransformError):
        solve([click_on_x(180500, 659000)] * 2 + [click_on_y(659000, 181000)] * 2, MODEL_AFFINE)


def test_line_clip_and_suggest():
    obs = [click_on_x(180500, 659000), click_on_x(181500, 658500),
           click_on_y(659500, 180300), click_on_y(658000, 181800)]
    sol = solve(obs)
    seg = sol.line_in_image(AXIS_X, 181000, 5000, 5000)
    assert seg is not None
    for px, py in seg:
        assert sol.predict(AXIS_X, px, py) == pytest.approx(181000)
    px, py = inv(181004, 659000)
    assert suggest_value(AXIS_X, px, py, sol, [180500, 181000], lambda v: v) == pytest.approx(181000)
    # skipped lines must not confuse the suggestion
    assert suggest_value(AXIS_X, px, py, sol, [1805, 1815], lambda v: v / 100) == pytest.approx(1810)


@pytest.mark.parametrize("text,val", [
    ("180000", 180000), ("180,000", 180000), ("180 000", 180000), ("34.75", 34.75), ("34,75", 34.75),
    ("34°45'", 34.75), ("34°45'36\"", 34.76), ("34 45 36", 34.76), ("31:30", 31.5), ("34°W", -34),
    ("-34.5", -34.5), ("632.5", 632.5), ("31°30'N", 31.5),
])
def test_parse(text, val):
    assert parse_value(text) == pytest.approx(val)


def test_parse_bad():
    for t in ("", "abc", "34 70"):
        with pytest.raises(ValueError):
            parse_value(t)


def test_one_line_each_way_is_not_enough():
    obs = [click_on_x(180500, 659900), click_on_x(180500, 657800),
           click_on_y(659500, 180100), click_on_y(659500, 182000)]
    with pytest.raises(TransformError):
        solve(obs)
    obs.append(click_on_x(181500, 659000))
    obs.append(click_on_x(181500, 658000))
    assert solve(obs).rms < 1e-6


def test_digit_swap_correction():
    from transform import best_correction, digit_swap_candidates, implausible_reason
    assert 261700.0 in digit_swap_candidates(700261)
    itm = (100000, 350000, 300000, 1350000)
    assert implausible_reason(700261, AXIS_X, itm)[0] == "range"
    assert implausible_reason(261700, AXIS_X, itm) is None
    assert best_correction(700261, lambda v: v, AXIS_X, itm) == 261700
    # with a solution: the swap closest to the prediction wins
    obs = [click_on_x(180500, 659000), click_on_x(181500, 658500),
           click_on_y(659500, 180300), click_on_y(658000, 181800)]
    sol = solve(obs)
    px, py = inv(181500, 659000)
    assert implausible_reason(500181, AXIS_X, None, sol, px, py, 2000)[0] == "far"
    assert best_correction(500181, lambda v: v, AXIS_X, itm, sol, px, py, 2000) == 181500
