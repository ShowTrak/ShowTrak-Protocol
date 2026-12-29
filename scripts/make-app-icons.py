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


def write_icons(art, images):
    """icon.png, icon.ico and icon.icns in the folder `images`."""
    images.mkdir(parents=True, exist_ok=True)
    tile = squircle(art)
    tile.save(images / "icon.png", optimize=True)
    tile.save(images / "icon.ico", sizes=[(s, s) for s in ICO_SIZES])
    mac = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    margin = (SIZE - MAC_BODY) // 2
    mac.paste(squircle(art, MAC_BODY), (margin, margin))
    mac.save(images / "icon.icns")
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
        for name, out in ((f"ShowTrak{app}-Filled.png", src), (f"ShowTrak{app}Beta.png", src / "beta")):
            art = Image.open(artwork / name).convert("RGBA")
            if art.size != (SIZE, SIZE):
                sys.exit(f"{name} is {art.width} x {art.height}, not {SIZE} x {SIZE}")
            tile = write_icons(art, out / "images")
            beta = out != src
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
