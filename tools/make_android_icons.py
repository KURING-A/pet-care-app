#!/usr/bin/env python3
"""안드로이드 런처 아이콘 만들기 — `npx cap add android` 가 만든 res 폴더에 앱 아이콘을 심는다.

사용:
    python3 tools/make_android_icons.py android/app/src/main/res

쓰는 원본(저장소 루트 기준):
    icons/icon-512.png            → 일반 런처 아이콘(ic_launcher, ic_launcher_round)
    icons/icon-foreground-512.png → 적응형 아이콘 앞면(ic_launcher_foreground, 투명 배경 + 강아지)
    배경색                       → #FFA133 (아이콘 주황 그라데이션의 중간색)
"""
import os
import sys

try:
    from PIL import Image
except ImportError:
    sys.exit('Pillow 가 필요합니다: python3 -m pip install pillow')

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICON = os.path.join(ROOT, 'icons', 'icon-512.png')
FOREGROUND = os.path.join(ROOT, 'icons', 'icon-foreground-512.png')
BG_COLOR = '#FFA133'

# 밀도별 (일반 아이콘 dp, 적응형 앞면 dp=108)
DENS = [('mdpi', 48, 108), ('hdpi', 72, 162), ('xhdpi', 96, 216),
        ('xxhdpi', 144, 324), ('xxxhdpi', 192, 432)]

RES = sys.argv[1] if len(sys.argv) > 1 else 'android/app/src/main/res'
if not os.path.isdir(RES):
    sys.exit(f'res 폴더가 없습니다: {RES} (먼저 npx cap add android 를 실행하세요)')
if not os.path.isfile(ICON) or not os.path.isfile(FOREGROUND):
    sys.exit('icons/icon-512.png · icons/icon-foreground-512.png 가 필요합니다. '
             'python3 tools/make_icons.py 를 먼저 실행하세요.')

base = Image.open(ICON).convert('RGBA')
fg_img = Image.open(FOREGROUND).convert('RGBA')

for dens, size, fg in DENS:
    d = os.path.join(RES, 'mipmap-' + dens)
    os.makedirs(d, exist_ok=True)
    base.resize((size, size), Image.LANCZOS).save(os.path.join(d, 'ic_launcher.png'))
    base.resize((size, size), Image.LANCZOS).save(os.path.join(d, 'ic_launcher_round.png'))
    # 적응형 앞면: 108dp 캔버스에 강아지(투명 배경) — 그림은 이미 가운데 58% 안에 있어 안전 영역 안에 든다
    fg_img.resize((fg, fg), Image.LANCZOS).save(os.path.join(d, 'ic_launcher_foreground.png'))
    print(f'{dens}: {size}px / 적응형 {fg}px')

bgx = os.path.join(RES, 'values', 'ic_launcher_background.xml')
if os.path.isdir(os.path.dirname(bgx)):
    with open(bgx, 'w', encoding='utf-8') as f:
        f.write('<?xml version="1.0" encoding="utf-8"?>\n'
                '<resources>\n'
                f'    <color name="ic_launcher_background">{BG_COLOR}</color>\n'
                '</resources>\n')
    print('적응형 배경색 ' + BG_COLOR + ' →', bgx)

print('완료 —', RES)
