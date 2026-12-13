#!/usr/bin/env python3
"""Generate NSIS Modern UI 2 24-bit uncompressed Windows BMP assets for Closure.

Inputs (repository-owned official Closure artwork):
  - docs/assets/立绘_可露希尔_1.png  (full-body transparent illustration)
  - docs/assets/logo.png             (chibi framed avatar)

Outputs (apps/desktop/client/shell/build/):
  - installerSidebar.bmp    (164 x 314, 24-bit BI_RGB BMP)
  - uninstallerSidebar.bmp  (164 x 314, 24-bit BI_RGB BMP)
  - installerHeader.bmp     (150 x 57,  24-bit BI_RGB BMP)
"""

from __future__ import annotations

import struct
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SCALE = 4  # 4x supersampling before LANCZOS downsampling

SIDEBAR_SIZE = (164, 314)
HEADER_SIZE = (150, 57)

# Warm editorial paper palette matching Closure desktop UI
SIDEBAR_BG_TOP = (0xF6, 0xF4, 0xF0)       # #F6F4F0
SIDEBAR_BG_BOTTOM = (0xEA, 0xE7, 0xDF)    # #EAE7DF
SIDEBAR_GRID_RGBA = (0xB8, 0xB2, 0xA6, 18)
SIDEBAR_DIVIDER_RGB = (0xDC, 0xD9, 0xD0)  # #DCD9D0

BRAND_INK_RGB = (0x1A, 0x1C, 0x1B)        # #1A1C1B
BRAND_ACCENT_RGB = (0xB8, 0x3B, 0x3B)     # #B83B3B

HEADER_LEFT_RGB = (0xFF, 0xFF, 0xFF)      # #FFFFFF (matches NSIS MUI2 inner header bg)
HEADER_RIGHT_RGB = (0xF5, 0xF3, 0xEE)     # #F5F3EE


def resolve_paths() -> tuple[Path, Path, Path]:
    script_dir = Path(__file__).resolve().parent
    shell_dir = script_dir.parent
    repo_root = shell_dir.parents[3]
    assets_dir = repo_root / "docs" / "assets"
    build_dir = shell_dir / "build"
    return repo_root, assets_dir, build_dir


def load_brand_font(size_px: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "C:/Windows/Fonts/georgiab.ttf",
        "C:/Windows/Fonts/segoeuib.ttf",
        "C:/Windows/Fonts/calibrib.ttf",
        "/System/Library/Fonts/Supplemental/Georgia Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for path in candidates:
        p = Path(path)
        if p.is_file():
            return ImageFont.truetype(str(p), size_px)
    return ImageFont.load_default(size=size_px)


def crop_alpha_threshold(img: Image.Image, threshold: int = 8) -> Image.Image:
    rgba = img.convert("RGBA")
    alpha = rgba.getchannel("A")
    # Clean near-zero alpha noise so faint edge artifacts never leave halos or skew bbox
    cleaned_alpha = alpha.point(lambda a: 0 if a < 4 else a)
    rgba.putalpha(cleaned_alpha)
    mask = cleaned_alpha.point(lambda a: 255 if a >= threshold else 0)
    bbox = mask.getbbox()
    if bbox is None:
        raise RuntimeError("Source image appears completely transparent.")
    return rgba.crop(bbox)


def sharpen_rgba_preserve_alpha(rgba: Image.Image, radius: float = 0.7, percent: int = 38) -> Image.Image:
    r, g, b, a = rgba.split()
    rgb = Image.merge("RGB", (r, g, b)).filter(
        ImageFilter.UnsharpMask(radius=radius, percent=percent, threshold=2)
    )
    sr, sg, sb = rgb.split()
    return Image.merge("RGBA", (sr, sg, sb, a))


def lerp_channel(c0: int, c1: int, t: float) -> int:
    return int(round(c0 + (c1 - c0) * t))


def smoothstep(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def make_vertical_gradient(
    width: int,
    height: int,
    top_rgb: tuple[int, int, int],
    bottom_rgb: tuple[int, int, int],
) -> Image.Image:
    strip = Image.new("RGBA", (1, height))
    denom = max(1, height - 1)
    pixels = [
        (
            lerp_channel(top_rgb[0], bottom_rgb[0], y / denom),
            lerp_channel(top_rgb[1], bottom_rgb[1], y / denom),
            lerp_channel(top_rgb[2], bottom_rgb[2], y / denom),
            255,
        )
        for y in range(height)
    ]
    strip.putdata(pixels)
    return strip.resize((width, height), Image.Resampling.NEAREST)


def render_sidebar(full_art_src: Image.Image) -> Image.Image:
    w, h = SIDEBAR_SIZE
    sw, sh = w * SCALE, h * SCALE

    # 1. Warm paper vertical gradient (#F6F4F0 -> #EAE7DF)
    canvas = make_vertical_gradient(sw, sh, SIDEBAR_BG_TOP, SIDEBAR_BG_BOTTOM)

    # 2. Delicate geometric fine grid overlay
    grid_layer = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(grid_layer)
    step = 20 * SCALE
    line_w = max(1, SCALE // 2)
    for x in range(step, sw - SCALE, step):
        gdraw.line([(x, 0), (x, sh)], fill=SIDEBAR_GRID_RGBA, width=line_w)
    for y in range(step, sh, step):
        gdraw.line([(0, y), (sw - SCALE, y)], fill=SIDEBAR_GRID_RGBA, width=line_w)
    canvas = Image.alpha_composite(canvas, grid_layer)

    # 3. Brand header block: deep ink "Closure" + crimson accent bar (#B83B3B)
    brand_layer = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(brand_layer)
    font = load_brand_font(17 * SCALE)
    brand_x = 14 * SCALE
    brand_y = 14 * SCALE
    bdraw.text((brand_x, brand_y), "Closure", font=font, fill=(*BRAND_INK_RGB, 255))

    tb = bdraw.textbbox((brand_x, brand_y), "Closure", font=font)
    bar_y = tb[3] + 6 * SCALE
    bar_w = 24 * SCALE
    bar_h = 2 * SCALE
    bdraw.rounded_rectangle(
        [brand_x, bar_y, brand_x + bar_w, bar_y + bar_h],
        radius=bar_h // 2,
        fill=(*BRAND_ACCENT_RGB, 255),
    )
    canvas = Image.alpha_composite(canvas, brand_layer)

    # 4. Main Closure character + 3 drones cropped cleanly & positioned center-lower
    char_cropped = crop_alpha_threshold(full_art_src, threshold=8)
    cw, ch = char_cropped.size

    # Fit inside available region below brand bar without clipping head, drones, or boots
    avail_top = bar_y + bar_h + 6 * SCALE
    avail_bottom = sh - 7 * SCALE
    avail_h = avail_bottom - avail_top
    avail_w = sw - 9 * SCALE  # comfortable left/right margins + 1px right divider

    fit_scale = min(avail_w / cw, avail_h / ch)
    target_cw = int(round(cw * fit_scale))
    target_ch = int(round(ch * fit_scale))

    char_resized = sharpen_rgba_preserve_alpha(
        char_cropped.resize((target_cw, target_ch), Image.Resampling.LANCZOS),
        radius=0.8,
        percent=42,
    )

    paste_x = (sw - SCALE - target_cw) // 2
    paste_y = avail_top + int(round((avail_h - target_ch) * 0.65))

    char_layer = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    char_layer.paste(char_resized, (paste_x, paste_y), char_resized)
    canvas = Image.alpha_composite(canvas, char_layer)

    # Pre-downsample right border strip so LANCZOS neighbors match divider tone
    rdraw = ImageDraw.Draw(canvas)
    rdraw.rectangle([sw - SCALE, 0, sw - 1, sh - 1], fill=(*SIDEBAR_DIVIDER_RGB, 255))

    # 5. Downsample 4x -> 1x with LANCZOS and draw crisp 1px #DCD9D0 right divider
    out = canvas.convert("RGB").resize((w, h), Image.Resampling.LANCZOS)
    odraw = ImageDraw.Draw(out)
    odraw.line([(w - 1, 0), (w - 1, h - 1)], fill=SIDEBAR_DIVIDER_RGB, width=1)
    return out


def render_header(logo_src: Image.Image) -> Image.Image:
    w, h = HEADER_SIZE
    sw, sh = w * SCALE, h * SCALE

    # 1. Pure white (#FFFFFF) on left smoothly easing to warm light gray (#F5F3EE) on right
    # Leftmost 22% stays pure #FFFFFF so embedding in NSIS white header bar has zero seam
    strip = Image.new("RGBA", (sw, 1))
    left_pure_px = int(round(sw * 0.22))
    span = max(1, sw - 1 - left_pure_px)
    row_pixels = []
    for x in range(sw):
        if x <= left_pure_px:
            t = 0.0
        else:
            t = smoothstep((x - left_pure_px) / span)
        row_pixels.append(
            (
                lerp_channel(HEADER_LEFT_RGB[0], HEADER_RIGHT_RGB[0], t),
                lerp_channel(HEADER_LEFT_RGB[1], HEADER_RIGHT_RGB[1], t),
                lerp_channel(HEADER_LEFT_RGB[2], HEADER_RIGHT_RGB[2], t),
                255,
            )
        )
    strip.putdata(row_pixels)
    canvas = strip.resize((sw, sh), Image.Resampling.NEAREST)

    # 2. Chibi framed Closure avatar (~46x47 px in 1x) placed cleanly on the right
    logo_cropped = crop_alpha_threshold(logo_src, threshold=8)
    lw, lh = logo_cropped.size
    target_box = 47 * SCALE
    fit_scale = min(target_box / lw, target_box / lh)
    tw = int(round(lw * fit_scale))
    th = int(round(lh * fit_scale))
    logo_resized = sharpen_rgba_preserve_alpha(
        logo_cropped.resize((tw, th), Image.Resampling.LANCZOS),
        radius=0.8,
        percent=45,
    )

    right_margin = 10 * SCALE
    paste_x = sw - right_margin - tw
    paste_y = (sh - th) // 2

    logo_layer = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    logo_layer.paste(logo_resized, (paste_x, paste_y), logo_resized)
    canvas = Image.alpha_composite(canvas, logo_layer)

    out = canvas.convert("RGB").resize((w, h), Image.Resampling.LANCZOS)
    # Guarantee leftmost columns remain exact #FFFFFF (255, 255, 255) after resampling
    odraw = ImageDraw.Draw(out)
    odraw.rectangle([0, 0, 6, h - 1], fill=HEADER_LEFT_RGB)
    return out


def save_and_verify_24bit_bmp(img: Image.Image, out_path: Path, expected_size: tuple[int, int]) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    rgb = img.convert("RGB")
    if rgb.size != expected_size:
        raise ValueError(f"{out_path.name}: size mismatch {rgb.size} != {expected_size}")
    rgb.save(out_path, format="BMP")

    data = out_path.read_bytes()
    if len(data) < 54:
        raise RuntimeError(f"{out_path.name}: BMP file truncated ({len(data)} bytes)")

    (
        bf_type,
        bf_size,
        _bf_res1,
        _bf_res2,
        bf_off_bits,
        bi_size,
        bi_width,
        bi_height,
        bi_planes,
        bi_bit_count,
        bi_compression,
        _bi_size_image,
        _bi_xpels,
        _bi_ypels,
        _bi_clr_used,
        _bi_clr_important,
    ) = struct.unpack("<2sIHHIIiiHHIIIIII", data[:54])

    exp_w, exp_h = expected_size
    row_stride = ((exp_w * 3 + 3) // 4) * 4
    expected_bytes = 54 + row_stride * exp_h

    if bf_type != b"BM":
        raise RuntimeError(f"{out_path.name}: invalid magic {bf_type!r}")
    if bf_off_bits != 54 or bi_size != 40:
        raise RuntimeError(
            f"{out_path.name}: expected standard 54-byte BITMAPINFOHEADER, "
            f"got offBits={bf_off_bits}, biSize={bi_size}"
        )
    if (bi_width, abs(bi_height)) != (exp_w, exp_h):
        raise RuntimeError(f"{out_path.name}: header dims {(bi_width, bi_height)} != {expected_size}")
    if bi_planes != 1 or bi_bit_count != 24 or bi_compression != 0:
        raise RuntimeError(
            f"{out_path.name}: expected 24-bit BI_RGB(0), "
            f"got planes={bi_planes}, bpp={bi_bit_count}, compression={bi_compression}"
        )
    if bf_size != len(data) or len(data) != expected_bytes:
        raise RuntimeError(f"{out_path.name}: byte length {len(data)} != expected {expected_bytes}")

    print(
        f"[gen:installer] OK {out_path.name}: {bi_width}x{bi_height}, "
        f"{bi_bit_count}-bit BI_RGB(compression={bi_compression}), {len(data)} bytes"
    )


def main() -> int:
    _repo_root, assets_dir, build_dir = resolve_paths()
    full_art_path = assets_dir / "立绘_可露希尔_1.png"
    logo_path = assets_dir / "logo.png"

    for p in (full_art_path, logo_path):
        if not p.is_file():
            print(f"[gen:installer] ERROR: missing source asset: {p}", file=sys.stderr)
            return 1

    with Image.open(full_art_path) as full_art_im:
        sidebar_img = render_sidebar(full_art_im)

    with Image.open(logo_path) as logo_im:
        header_img = render_header(logo_im)

    save_and_verify_24bit_bmp(sidebar_img, build_dir / "installerSidebar.bmp", SIDEBAR_SIZE)
    save_and_verify_24bit_bmp(sidebar_img, build_dir / "uninstallerSidebar.bmp", SIDEBAR_SIZE)
    save_and_verify_24bit_bmp(header_img, build_dir / "installerHeader.bmp", HEADER_SIZE)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
