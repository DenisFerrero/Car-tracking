"""Draws the app icon and writes every size of it: Android launcher (also adaptive and monochrome, for the themed
icons), launch screen colour, web icons and favicon, badge of the browser notifications, logo of the access
screens, logo and favicon of the documentation site.

The drawing uses the "night road" palette of the app (lib/theme.dart): a light car seen from the front on deep
petrol, with amber headlights and two amber signal arcs above it. Run it from the repository root after changing the drawing:

    python app/tool/app_icon.py
"""
import math
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

PETROL = (0x0F, 0x3D, 0x3E)
AMBER = (0xFF, 0xB3, 0x00)
LIGHT = (0xE9, 0xEC, 0xE8)
WHITE = (0xFF, 0xFF, 0xFF)

# Drawing in 0..1 coordinates: everything fits the circle of radius 0.5 around the centre, so the full-bleed sizes
# (adaptive, maskable) can shrink it into their safe zone without cutting anything.
ROOF = [(0.31, 0.36), (0.69, 0.36), (0.77, 0.53), (0.23, 0.53)]
WINDSHIELD = [(0.345, 0.405), (0.655, 0.405), (0.705, 0.505), (0.295, 0.505)]
BODY = (0.17, 0.50, 0.83, 0.73)
WHEELS = [(0.21, 0.66, 0.35, 0.81), (0.65, 0.66, 0.79, 0.81)]
LIGHTS = [((0.285, 0.605), 0.045), ((0.715, 0.605), 0.045)]
GRILLE = (0.41, 0.585, 0.59, 0.64)
SIGNAL_CENTER = (0.50, 0.35)
SIGNAL_RADII = (0.105, 0.19)
SIGNAL_WIDTH = 0.042
SIGNAL_SPAN = 42  # degrees on each side of the vertical

SUPERSAMPLE = 4
ROOT = Path(__file__).resolve().parents[2]


def rounded_polygon(draw, points, radius, fill):
    """Polygon with rounded corners: the polygon shrunk by `radius`, then stroked with round joins."""
    cx = sum(x for x, _ in points) / len(points)
    cy = sum(y for _, y in points) / len(points)
    inner = []
    for x, y in points:
        d = math.dist((x, y), (cx, cy))
        inner.append((x - (x - cx) * radius / d, y - (y - cy) * radius / d))
    draw.polygon(inner, fill=fill)
    draw.line(inner + [inner[0]], fill=fill, width=round(radius * 2), joint='curve')
    for x, y in inner:
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=fill)


def masks(size, scale):
    """Masks (car, lights, signal) of a size×size image with the drawing shrunk by `scale`."""
    big = size * SUPERSAMPLE

    def at(point):
        x, y = point
        return ((0.5 + (x - 0.5) * scale) * big, (0.5 + (y - 0.5) * scale) * big)

    def box(rect):
        x0, y0, x1, y1 = rect
        return at((x0, y0)) + at((x1, y1))

    def length(value):
        return value * scale * big

    car = Image.new('L', (big, big), 0)
    draw = ImageDraw.Draw(car)
    for wheel in WHEELS:
        draw.rounded_rectangle(box(wheel), radius=length(0.03), fill=255)
    rounded_polygon(draw, [at(p) for p in ROOF], length(0.035), 255)
    draw.rounded_rectangle(box(BODY), radius=length(0.06), fill=255)
    rounded_polygon(draw, [at(p) for p in WINDSHIELD], length(0.018), 0)
    draw.rounded_rectangle(box(GRILLE), radius=length(0.02), fill=0)

    lights = Image.new('L', (big, big), 0)
    draw = ImageDraw.Draw(lights)
    for center, radius in LIGHTS:
        x, y = at(center)
        r = length(radius)
        draw.ellipse((x - r, y - r, x + r, y + r), fill=255)

    signal = Image.new('L', (big, big), 0)
    draw = ImageDraw.Draw(signal)
    x, y = at(SIGNAL_CENTER)
    width = length(SIGNAL_WIDTH)
    for radius in SIGNAL_RADII:
        r = length(radius)
        draw.arc((x - r, y - r, x + r, y + r), 270 - SIGNAL_SPAN, 270 + SIGNAL_SPAN, fill=255, width=round(width))
        for angle in (270 - SIGNAL_SPAN, 270 + SIGNAL_SPAN):
            # Round caps: the centre of the stroke is half a width inside the outer radius.
            mid = r - width / 2
            ex, ey = x + mid * math.cos(math.radians(angle)), y + mid * math.sin(math.radians(angle))
            draw.ellipse((ex - width / 2, ey - width / 2, ex + width / 2, ey + width / 2), fill=255)
    return car, lights, signal


def icon(size, scale, shape):
    """shape: 'full' (filled background), 'rounded' (rounded square), 'foreground' (drawing only, transparent
    background), 'mono' (white drawing on transparent)."""
    big = size * SUPERSAMPLE
    car, lights, signal = masks(size, scale)
    if shape == 'mono':
        # The headlights stay holes, so the car still reads as a car in a single colour.
        image = Image.new('RGBA', (big, big), WHITE + (0,))
        image.putalpha(ImageChops.lighter(ImageChops.subtract(car, lights), signal))
        return image.resize((size, size), Image.Resampling.LANCZOS)
    if shape == 'foreground':
        image = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    else:
        image = Image.new('RGBA', (big, big), PETROL + (255,))
        if shape == 'rounded':
            tile = Image.new('L', (big, big), 0)
            ImageDraw.Draw(tile).rounded_rectangle((0, 0, big - 1, big - 1), radius=round(big * 0.22), fill=255)
            image.putalpha(tile)
    alpha = image.getchannel('A') if shape != 'foreground' else None
    for mask, color in ((car, LIGHT), (lights, AMBER), (signal, AMBER)):
        layer = Image.new('RGBA', (big, big), color + (0,))
        layer.putalpha(ImageChops.multiply(mask, alpha) if alpha is not None else mask)
        image = Image.alpha_composite(image, layer)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def save(image, path):
    target = ROOT / path
    target.parent.mkdir(parents=True, exist_ok=True)
    image.save(target, optimize=True)
    print(path)


if __name__ == '__main__':
    res = 'app/android/app/src/main/res'
    # Classic launcher (up to Android 7) and layers of the adaptive icon (108 dp, safe zone of 66 dp).
    for density, factor in (('mdpi', 1), ('hdpi', 1.5), ('xhdpi', 2), ('xxhdpi', 3), ('xxxhdpi', 4)):
        save(icon(round(48 * factor), 0.86, 'rounded'), f'{res}/mipmap-{density}/ic_launcher.png')
        save(icon(round(108 * factor), 0.60, 'foreground'), f'{res}/mipmap-{density}/ic_launcher_foreground.png')
        save(icon(round(108 * factor), 0.60, 'mono'), f'{res}/mipmap-{density}/ic_launcher_monochrome.png')
    # Web: "any" icons with rounded corners, "maskable" full bleed (safe zone: circle of radius 0.4).
    for size in (192, 512):
        save(icon(size, 0.86, 'rounded'), f'app/web/icons/Icon-{size}.png')
        save(icon(size, 0.76, 'full'), f'app/web/icons/Icon-maskable-{size}.png')
    save(icon(64, 0.92, 'rounded'), 'app/web/favicon.png')
    save(icon(96, 1.0, 'mono'), 'app/web/icons/badge-96.png')
    # Access screens of the app.
    save(icon(288, 0.86, 'rounded'), 'app/assets/images/logo.png')
    # Documentation site.
    save(icon(256, 0.86, 'rounded'), 'docs/assets/images/logo.png')
    save(icon(64, 0.92, 'rounded'), 'docs/assets/images/favicon.png')
