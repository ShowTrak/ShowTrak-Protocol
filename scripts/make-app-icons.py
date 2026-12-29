#!/usr/bin/env python3
"""Makes the app icons of the ShowTrak desktop apps from their artwork.

    python3 scripts/make-app-icons.py <artwork folder> <folder with the app repositories> [Server Client ...]

Needs Pillow. The artwork is a full square of 1024 x 1024 for each app:
ShowTrak<App>-Filled.png for the full releases and ShowTrak<App>Beta.png for the
betas. Both sets are written, and the build takes the one that belongs to the
version (scripts/lib/beta-art.js).

Every icon is the artwork cut to a squircle, the superellipse |x|^5 + |y|^5 = 1,
with transparent corners:

  .ico and .png  the squircle fills the picture (Windows, Linux, and in the app)
  .icns          the squircle is 824 of 1024 pixels wide, as Apple's template has
                 it. Since macOS 26 the system rounds every icon itself and draws
                 this one as it draws a full square; on an older macOS, which
                 does not, it is what makes the icon round.

The fine grid of the beta artwork disappears in a small icon, and a beta would
look like a full release in the taskbar. So up to 48 pixels only the grid's large
squares are drawn, faintly, on whole pixels, behind the mark.
"""
import math
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

SIZE = 1024
MAC_BODY = 824
EXPONENT = 5.0
SUPERSAMPLING = 4
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
SMALL_ICO_SIZES = tuple(size for size in ICO_SIZES if size <= 48)
SMALL_MAC_SIZE = 32  # The only one that small in an .icns made by Pillow.
GRID_SQUARES = 4
GRID_OPACITY = 38  # Of 255.
APPS = ("Server", "Client", "Timers", "Flow")


def squircle_mask(width):
    big = width * SUPERSAMPLING
    half = big / 2
    points = []
    for i in range(4000):
        angle = 2 * math.pi * i / 4000
        c, s = math.cos(angle), math.sin(angle)
        x = math.copysign(abs(c) ** (2 / EXPONENT), c)
        y = math.copysign(abs(s) ** (2 / EXPONENT), s)
        points.append((half + x * half, half + y * half))
    mask = Image.new("L", (big, big), 0)
    ImageDraw.Draw(mask).polygon(points, fill=255)
    return mask.resize((width, width), Image.LANCZOS)


def squircle(art, width=SIZE):
    if art.width != width:
        art = art.resize((width, width), Image.LANCZOS)
    r, g, b, a = art.split()
    return Image.merge("RGBA", (r, g, b, ImageChops.multiply(a, squircle_mask(width))))


def small_beta(art, plain, width):
    """The beta artwork for a small icon. `plain` is that of the full release: the
    same picture without a grid, so what is white in it is the mark."""
    r, g, b, _ = plain.split()
    white = ImageChops.darker(ImageChops.darker(r, g), b)
    mark = white.point(lambda v: max(0, min(255, (v - 90) * 255 // 130))).resize((width, width), Image.LANCZOS)
    grid = Image.new("L", (width, width), 0)
    draw = ImageDraw.Draw(grid)
    line = 2 if width >= 48 else 1
    for i in range(1, GRID_SQUARES):
        at = round(width * i / GRID_SQUARES - line / 2)
        draw.rectangle((at, 0, at + line - 1, width), fill=GRID_OPACITY)
        draw.rectangle((0, at, width, at + line - 1), fill=GRID_OPACITY)
    grid = ImageChops.multiply(grid, ImageChops.invert(mark))
    white_tile = Image.new("RGBA", (width, width), (255, 255, 255, 255))
    return squircle(Image.composite(white_tile, art.resize((width, width), Image.LANCZOS), grid), width)


def write_icons(art, images, plain=None):
    """icon.png, icon.ico and icon.icns in the folder `images`. A beta also gives
    `plain`, the artwork of the full release, for its small sizes."""
    images.mkdir(parents=True, exist_ok=True)
    tile = squircle(art)
    tile.save(images / "icon.png", optimize=True)
    small = [small_beta(art, plain, s) for s in SMALL_ICO_SIZES] if plain else []
    # Pillow shrinks the last picture it is given for the sizes that none of them has.
    tile.save(images / "icon.ico", sizes=[(s, s) for s in ICO_SIZES], append_images=[*small, tile])
    written = Image.open(images / "icon.ico").ico.sizes()
    if written != {(s, s) for s in ICO_SIZES}:
        sys.exit(f"{images / 'icon.ico'} has the sizes {sorted(written)}")
    mac = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    margin = (SIZE - MAC_BODY) // 2
    mac.paste(squircle(art, MAC_BODY), (margin, margin))
    small = []
    if plain:
        body = round(SMALL_MAC_SIZE * MAC_BODY / SIZE)
        margin = (SMALL_MAC_SIZE - body) // 2
        small.append(Image.new("RGBA", (SMALL_MAC_SIZE, SMALL_MAC_SIZE), (0, 0, 0, 0)))
        small[0].paste(small_beta(art, plain, body), (margin, margin))
    mac.save(images / "icon.icns", append_images=small)
    return tile


def footer_mark(src):
    """The Client's mark without a background, cropped to the mark itself."""
    mark = Image.open(src / "images" / "ui-icon.png").convert("RGBA")
    return mark.crop((205, 143, 768, 932)).resize((136, 192), Image.LANCZOS)


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    artwork, repositories = Path(sys.argv[1]), Path(sys.argv[2])
    for app in sys.argv[3:] or APPS:
        src = repositories / f"ShowTrak{app}" / "src"
        plain = None
        for name, out in ((f"ShowTrak{app}-Filled.png", src), (f"ShowTrak{app}Beta.png", src / "beta")):
            art = Image.open(artwork / name).convert("RGBA")
            if art.size != (SIZE, SIZE):
                sys.exit(f"{name} is {art.width} x {art.height}, not {SIZE} x {SIZE}")
            beta = out != src
            tile = write_icons(art, out / "images", plain if beta else None)
            plain = art
            if app == "Client":
                # Its window has no About picture: the mark in the footer, beside
                # the name and version, is what changes in a beta.
                logo = tile.resize((192, 192), Image.LANCZOS) if beta else footer_mark(src)
                logo.save(out / "images" / "footer-logo.png", optimize=True)
                continue
            pictures = out / "UI" / "img"
            pictures.mkdir(parents=True, exist_ok=True)
            # The About window's, shown at 256 pixels, and the splash screen's at 200.
            about = tile.resize((512, 512), Image.LANCZOS)
            about.save(pictures / f"ShowTrak{app}-Filled.png", optimize=True)
            # The splash screen of a full release keeps the mark without a background.
            if beta:
                about.save(pictures / "icon.png", optimize=True)
        print(f"ShowTrak{app}: done")


if __name__ == "__main__":
    main()
