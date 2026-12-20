#!/usr/bin/env python3
"""강아지 병원비·사료·최저가 — 앱 아이콘 생성 (PIL)

만드는 파일 (icons/):
  icon-192.png            PWA 아이콘 192×192 (둥근 모서리)
  icon-512.png            PWA 아이콘 512×512 (둥근 모서리)
  icon-maskable-512.png   안드로이드 적응형/PWA maskable 512×512 (전면 배경, 안전 영역 안에 강아지)
  icon-foreground-512.png 안드로이드 적응형 아이콘 앞면 512×512 (투명 배경 + 강아지)
  apple-touch-icon-180.png iOS 홈 화면 아이콘 180×180 (정사각 전면 배경)
  play-store-icon-512.png Google Play Console 앱 아이콘 512×512 (정사각 전면 배경)

사용법: python3 tools/make_icons.py
"""
import os
import sys

from PIL import Image, ImageDraw

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    sys.exit('Pillow 가 필요합니다: python3 -m pip install pillow')

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'icons')

# 512 기준 디자인 좌표를 4배(2048)로 그린 뒤 줄여서 가장자리를 매끄럽게 한다
R = 2048
K = 4.0

BG_TOP = (255, 184, 71)      # #FFB847
BG_BOTTOM = (255, 138, 30)   # #FF8A1E
EAR = (107, 66, 38)          # #6B4226 — 축 늘어진 갈색 귀
FACE = (255, 255, 255)       # 흰 강아지 얼굴
DARK = (46, 33, 24)          # #2E2118 — 눈·코·입
HILITE = (255, 255, 255)


def _bg(rounded: bool) -> Image.Image:
    """위→아래 주황 그라데이션 배경(둥근 모서리 옵션)."""
    grad = Image.new('RGB', (1, R))
    px = grad.load()
    for y in range(R):
        t = y / (R - 1)
        px[0, y] = tuple(round(BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t) for i in range(3))
    grad = grad.resize((R, R))
    bg = grad.convert('RGBA')
    if rounded:
        mask = Image.new('L', (R, R), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, R - 1, R - 1), radius=int(116 * K), fill=255)
        bg.putalpha(mask)
    return bg


def _rotated_ellipse(w: int, h: int, angle: float, fill) -> Image.Image:
    layer = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(layer).ellipse((0, 0, w - 1, h - 1), fill=fill)
    return layer.rotate(angle, expand=True, resample=Image.BICUBIC)


def _glyph() -> Image.Image:
    """투명 2048×2048 위에 강아지 얼굴만 그린다."""
    g = Image.new('RGBA', (R, R), (0, 0, 0, 0))
    d = ImageDraw.Draw(g)

    # 1) 축 늘어진 귀 두 개 (얼굴 뒤에 깔리게 먼저)
    ear_w, ear_h = int(86 * K), int(178 * K)
    left = _rotated_ellipse(ear_w, ear_h, -14, EAR + (255,))
    right = _rotated_ellipse(ear_w, ear_h, 14, EAR + (255,))
    g.alpha_composite(left, (int(137 * K - left.width / 2), int(262 * K - left.height / 2)))
    g.alpha_composite(right, (int(375 * K - right.width / 2), int(262 * K - right.height / 2)))

    # 2) 흰 얼굴
    d.ellipse((int(144 * K), int(150 * K), int(368 * K), int(372 * K)), fill=FACE + (255,))

    # 3) 눈 (까만 동그라미 + 작은 흰 반짝임)
    for cx in (213, 299):
        ex, ey, er = cx * K, 258 * K, 14 * K
        d.ellipse((ex - er, ey - er, ex + er, ey + er), fill=DARK + (255,))
        hx, hy, hr = ex - 4.5 * K, ey - 4.5 * K, 4 * K
        d.ellipse((hx - hr, hy - hr, hx + hr, hy + hr), fill=HILITE + (255,))

    # 4) 코
    d.ellipse((int(228 * K), int(284 * K), int(284 * K), int(318 * K)), fill=DARK + (255,))

    # 5) 입 (세로선 + 좌우 웃는 곡선)
    lw = int(7 * K)
    d.line([(256 * K, 316 * K), (256 * K, 332 * K)], fill=DARK + (255,), width=lw)
    d.arc((int(220 * K), int(304 * K), int(258 * K), int(344 * K)), start=15, end=165, fill=DARK + (255,), width=lw)
    d.arc((int(254 * K), int(304 * K), int(292 * K), int(344 * K)), start=15, end=165, fill=DARK + (255,), width=lw)
    return g


def render(size: int, glyph_scale: float, bg: Image.Image | None, rounded: bool = False) -> Image.Image:
    """배경(또는 투명) 위에 강아지 얼굴을 glyph_scale 로 가운데 놓고 size 로 줄인다."""
    glyph = _glyph()
    if glyph_scale != 1.0:
        n = int(round(R * glyph_scale))
        small = glyph.resize((n, n), Image.LANCZOS)
        layer = Image.new('RGBA', (R, R), (0, 0, 0, 0))
        off = (R - n) // 2
        layer.alpha_composite(small, (off, off))
        glyph = layer
    base = bg if bg is not None else Image.new('RGBA', (R, R), (0, 0, 0, 0))
    out = Image.alpha_composite(base, glyph)
    return out.resize((size, size), Image.LANCZOS)


def main() -> int:
    os.makedirs(OUT, exist_ok=True)
    bg_round = _bg(rounded=True)
    bg_full = _bg(rounded=False)

    targets = [
        ('icon-192.png', 192, render(192, 0.98, bg_round)),
        ('icon-512.png', 512, render(512, 0.98, bg_round)),
        ('icon-maskable-512.png', 512, render(512, 0.90, bg_full)),
        ('icon-foreground-512.png', 512, render(512, 0.84, None)),
        ('apple-touch-icon-180.png', 180, render(180, 0.98, bg_full)),
        ('play-store-icon-512.png', 512, render(512, 0.94, bg_full)),
    ]
    for name, size, img in targets:
        path = os.path.join(OUT, name)
        img.save(path, 'PNG', optimize=True)
        print('%-28s %dx%d  %.1f KB' % (name, size, size, os.path.getsize(path) / 1024))
    print('완료 —', OUT)
    return 0


if __name__ == '__main__':
    sys.exit(main())
