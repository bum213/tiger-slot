"""Render the 은진랜드 (Eunjinland) PWA icons from the official mascot PNG.

Design: full-bleed navy gradient (#12264e → #1a3570 → #1c3d7a, the dashboard
header palette) with the circular mascot portrait in a gold (#ffd678) ring.

usage: python3 icons/render_icons.py
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
MASCOT = HERE.parent / "assets" / "eunjin-mascot.png"

GOLD = (255, 214, 120, 255)
NAVY = (18, 38, 78)
NAVY_MID = (26, 53, 112)
NAVY_END = (28, 61, 122)
GLOW = (52, 104, 196)

# (output file, size px, outer portrait diameter / canvas, ring width / outer diameter)
JOBS = [
    ("apple-touch-icon.png", 180, 0.80, 0.032),
    ("icon-192.png", 192, 0.80, 0.030),
    ("icon-512.png", 512, 0.80, 0.030),
    ("icon-maskable-512.png", 512, 0.64, 0.030),
    ("favicon-32.png", 32, 0.86, 0.038),
]

SS = 4  # supersampling factor before the final LANCZOS downscale


def make_background(size: int) -> Image.Image:
    """Diagonal navy gradient with a soft center glow (opaque, full-bleed)."""
    y, x = np.mgrid[0:size, 0:size].astype(np.float32)
    t = np.clip((x + y) / (2.0 * (size - 1)), 0.0, 1.0)[..., None]
    c0 = np.array(NAVY, dtype=np.float32)
    c1 = np.array(NAVY_MID, dtype=np.float32)
    c2 = np.array(NAVY_END, dtype=np.float32)
    lo = c0 + (c1 - c0) * (t / 0.55)
    hi = c1 + (c2 - c1) * ((t - 0.55) / 0.45)
    rgb = np.where(t <= 0.55, lo, hi)

    # Soft radial glow behind the mascot so the portrait pops off the navy.
    cx, cy = (size - 1) / 2.0, size * 0.44
    r = np.sqrt(((x - cx) / size) ** 2 + ((y - cy) / size) ** 2)
    glow = np.clip(1.0 - r / 0.46, 0.0, 1.0) ** 2 * 0.32
    rgb = rgb + (np.array(GLOW, dtype=np.float32) - rgb) * glow[..., None]
    arr = np.clip(rgb, 0, 255).astype(np.uint8)
    return Image.fromarray(arr, "RGB").convert("RGBA")


def make_portrait(outer: int, ring: int, mascot: Image.Image) -> Image.Image:
    """Circular mascot portrait with a gold ring and a soft drop shadow."""
    layer = Image.new("RGBA", (outer, outer), (0, 0, 0, 0))

    # Soft shadow underneath the badge.
    shadow = Image.new("RGBA", (outer, outer), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.ellipse((0, 0, outer - 1, outer - 1), fill=(5, 12, 28, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(max(1.0, outer * 0.03)))
    layer.alpha_composite(shadow, (0, max(1, int(outer * 0.025))))
    layer.alpha_composite(shadow, (0, max(1, int(outer * 0.015))))

    # Gold ring (outer disc) + white portrait interior.
    d = ImageDraw.Draw(layer)
    d.ellipse((0, 0, outer - 1, outer - 1), fill=GOLD)
    inner = outer - 2 * ring
    inner_img = mascot.resize((inner, inner), Image.LANCZOS).convert("RGBA")
    mask = Image.new("L", (inner, inner), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, inner - 1, inner - 1), fill=255)
    inner_img.putalpha(mask)
    layer.alpha_composite(inner_img, (ring, ring))
    return layer


def render(mascot: Image.Image, size: int, ratio: float, ring_ratio: float) -> Image.Image:
    m = size * SS
    canvas = make_background(m)
    outer = int(round(m * ratio))
    ring = max(2, int(round(outer * ring_ratio)))
    portrait = make_portrait(outer, ring, mascot)
    off = (m - outer) // 2
    canvas.alpha_composite(portrait, (off, off))
    out = canvas.convert("RGB").resize((size, size), Image.LANCZOS)
    return out


def main():
    mascot = Image.open(MASCOT).convert("RGB")
    for name, size, ratio, ring_ratio in JOBS:
        img = render(mascot, size, ratio, ring_ratio)
        img.save(HERE / name, "PNG", optimize=True)
        print("rendered", name, size)


if __name__ == "__main__":
    main()
