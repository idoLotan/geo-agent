import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np  # noqa: E402
from PIL import Image, ImageDraw, ImageFont  # noqa: E402
import pytest  # noqa: E402

from line_detect import detect_line  # noqa: E402


def make(angle, length=70, size=120, frame=True, text=True, width=2):
    im = Image.new("L", (size, size), 255)
    d = ImageDraw.Draw(im)
    c = size / 2
    t = math.radians(angle)
    dx, dy = math.cos(t) * length / 2, math.sin(t) * length / 2
    d.line([(c - dx, c - dy), (c + dx, c + dy)], fill=0, width=width)
    if frame:
        d.line([(8, 0), (8, size)], fill=0, width=1)
    if text:
        txt = Image.new("L", (60, 20), 255)
        ImageDraw.Draw(txt).text((2, 2), "259600", fill=0, font=ImageFont.load_default())
        txt = txt.rotate(-angle + 90, expand=True, fillcolor=255)
        im.paste(txt, (int(c + 8), int(c - 40)), Image.eval(txt, lambda v: 255 - v))
    return np.array(im, dtype=float)


@pytest.mark.parametrize("angle", [0, 12, 45, 90, 135, 170])
def test_detect_rotated_tick(angle):
    g = make(angle)
    t = math.radians(angle)
    # click 3 px off the line
    cx, cy = 60 - 3 * math.sin(t), 60 + 3 * math.cos(t)
    r = detect_line(g, cx, cy)
    assert r is not None
    diff = abs((r["angle_deg"] - angle + 90) % 180 - 90)
    assert diff < 2.5
    fx, fy = r["foot"]
    # foot lies on the true line through the centre
    assert abs((fx - 60) * -math.sin(t) + (fy - 60) * math.cos(t)) < 1.2
    assert r["length"] > 50


def test_blank_returns_none():
    assert detect_line(np.full((80, 80), 250.0), 40, 40) is None


def test_far_from_line_returns_none():
    g = make(45, frame=False, text=False)
    assert detect_line(g, 60 + 20, 60 - 20) is None


def test_crossing_lines_are_ambiguous():
    im = Image.new("L", (120, 120), 255)
    d = ImageDraw.Draw(im)
    d.line([(20, 20), (100, 100)], fill=0, width=2)
    d.line([(20, 100), (100, 20)], fill=0, width=2)
    assert detect_line(np.array(im, dtype=float), 60, 60) is None
