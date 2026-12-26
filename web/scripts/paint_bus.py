"""Repaint the downloaded bus: remove the original operator's marks, add our livery.

    uv run --with pillow --with numpy python web/scripts/paint_bus.py <textures dir> <out dir>

Run by hand, with convert_vehicles.mjs. Coordinates are on a 1600 px copy of the texture.
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

SIZE = 1600
# Short of full white, so sunlight on the roof still leaves shading to see.
WHITE = np.array([206, 210, 215])
BLUE = np.array([11, 78, 162])
GREEN = np.array([63, 165, 53])

# Fleet numbers, plates, badges and stickers, each covered with the paint beside it.
MARKS = [
    (578, 470, 630, 585), (640, 592, 676, 626), (925, 552, 1010, 576), (760, 755, 878, 788),
    (1090, 616, 1150, 650), (1534, 614, 1584, 652), (1272, 778, 1396, 812),
    (776, 1061, 826, 1096), (1440, 1058, 1466, 1080), (1488, 1066, 1554, 1142),
    (820, 1444, 870, 1480), (1240, 1446, 1268, 1470), (1390, 1440, 1474, 1462),
    (784, 1444, 812, 1482), (970, 1444, 1000, 1482), (1206, 1444, 1232, 1488),
    (318, 1444, 350, 1482),
]  # fmt: skip
# Exit signs in Russian, over the doors.
DOOR_SIGNS = [
    (240, 1248, 272, 1270), (664, 1248, 698, 1270), (1086, 1250, 1118, 1272),
    (1516, 1250, 1548, 1272),
]  # fmt: skip
# Left side, right side, rear: x from, x to, top of the blue stripe.
STRIPES = [(20, 1600, 1084), (20, 1600, 1468), (578, 1064, 590)]


def main(source: Path, out: Path) -> None:
    def read(name: str, mode: str) -> Image.Image:
        return Image.open(source / name).convert(mode)

    body = read("RoAZ_5236_TEXTURE.png", "RGB").resize((SIZE, SIZE), Image.LANCZOS)
    draw = ImageDraw.Draw(body)
    before = np.asarray(body).astype(float)
    for x0, y0, x1, y1 in MARKS:
        # The usual paint colour in a margin around the mark.
        around = before[max(0, y0 - 14) : y1 + 14, max(0, x0 - 14) : x1 + 14].reshape(-1, 3)
        near = around[(around.mean(axis=1) > 150) & (np.ptp(around, axis=1) < 60)]
        draw.rectangle((x0, y0, x1, y1), fill=tuple(np.median(near, axis=0).astype(int)))
    for box in DOOR_SIGNS:
        draw.rectangle(box, fill=(16, 20, 30))

    pixels = np.asarray(body).astype(float)
    light = pixels.mean(axis=2)
    spread = pixels.max(axis=2) - pixels.min(axis=2)
    # Cream paint is bright and nearly grey. Lamps are neither.
    paint = (light > 105) & (spread < 75)
    # Weathered detail is kept as shading, so panel lines and vents still show.
    shade = np.clip(light / 214, 0, 1.04) ** 0.75
    pixels[paint] = (WHITE * shade[..., None])[paint]
    for x0, x1, top in STRIPES:
        for color, y0, y1 in ((BLUE, top, top + 24), (GREEN, top + 28, top + 38)):
            area = np.zeros_like(paint)
            area[y0:y1, x0:x1] = True
            pixels[area & paint] = (color * shade[..., None])[area & paint]
    painted = Image.fromarray(np.clip(pixels, 0, 255).astype("uint8"))

    # The mask is clear where there is glass. Leave the glass dark but see-through.
    mask = read("RoAZ_5236_MASK.png", "RGBA").getchannel("A")
    alpha = mask.point(lambda a: 150 if a < 128 else 255)
    painted = painted.resize((1024, 1024), Image.LANCZOS)
    painted.putalpha(alpha)
    out.mkdir(parents=True, exist_ok=True)
    painted.save(out / "bus.webp", quality=88)

    smooth = read("RoAZ_5236_SMOOTH.png", "L").resize((512, 512))
    rough = smooth.point(lambda s: 150 - round(s * 0.5)).filter(ImageFilter.GaussianBlur(1))
    rough.convert("RGB").save(out / "bus_rough.webp", quality=80)
    read("Interior_Day.png", "RGB").save(out / "bus_interior.webp", quality=80)
    read("BusWheel.png", "RGB").resize((256, 256)).save(out / "bus_wheel.webp", quality=82)


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
