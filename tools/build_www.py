#!/usr/bin/env python3
"""강아지 병원비·사료·최저가 — Capacitor 앱/독립 웹이 담을 www/ 를 만든다.

index.html(미니앱 화면 원본 복사본)은 상대경로 `api/price` · `api/img` 를 쓴다.
앱(Capacitor WebView)·독립 웹(GitHub Pages)에서는 그 상대경로가 서버에 닿지 않으므로,
빌드할 때 www/index.html <head> 에 config.js 를 끼워 넣고,
www/config.js 의 apiBase 에 Cloudflare Worker 주소를 적는다.
  · config.js 가 fetch('api/price?..') 와 <img src="api/img?.."> 를 <API_BASE>/api/... 로 이어 준다.
  · 미니앱(Flask, work/pet-care-hub)은 이 빌드를 쓰지 않고 상대경로를 그대로 쓴다.

사용법
  python3 tools/build_www.py                                  # config.js 에 적힌 apiBase 그대로
  python3 tools/build_www.py --api-base https://xxxx.workers.dev
  PETCARE_API_BASE=https://xxxx.workers.dev python3 tools/build_www.py
  python3 tools/build_www.py --api-base relative              # 상대경로 유지(미니앱 사본 등)
  python3 tools/build_www.py --require-api-base               # apiBase 가 비어 있으면 실패
"""
import argparse
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WWW = os.path.join(ROOT, 'www')
HUB_INDEX = os.path.join(os.path.dirname(ROOT), 'pet-care-hub', 'index.html')

# 루트에서 그대로 복사할 파일 — 여기 없는 파일은 앱에 들어가지 않는다
FILES = ['index.html', 'config.js', 'manifest.json', 'sw.js', '.nojekyll', 'privacy.html',
         'robots.txt', 'sitemap.xml']
DIRS = ['icons', 'guide']

# 앱이 실제로 부르는 것 — 빠지면 빌드를 실패시킨다
REQUIRED = [
    'index.html', 'config.js', 'manifest.json', 'sw.js',
    'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
    'icons/icon-foreground-512.png', 'icons/apple-touch-icon-180.png',
    'privacy.html', 'robots.txt', 'sitemap.xml',
    'guide/dog-hospital-cost.html', 'guide/dog-food-ingredients.html',
    'guide/dog-tear-allergy-food.html', 'guide/dog-food-lowest-price.html',
]

API_BASE_RE = re.compile(r"(apiBase\s*:\s*)(['\"])([^'\"]*)\2")
HEAD_TAGS = (
    '\n<script src="config.js"></script>\n'
    '<link rel="manifest" href="manifest.json">\n'
    '<meta name="theme-color" content="#ff9500">\n'
    '<link rel="apple-touch-icon" href="icons/apple-touch-icon-180.png">\n'
)


def normalize_base(value):
    v = (value or '').strip()
    if v.lower() in ('relative', 'same-origin', 'mini', ''):
        return ''
    v = v.rstrip('/')
    if not re.match(r'^https?://', v, re.I):
        raise SystemExit('apiBase 는 http(s):// 로 시작해야 합니다: ' + value)
    return v


def inject_head(html):
    """<head> 의 <meta charset> 바로 뒤에 config.js·manifest·아이콘 태그를 끼워 넣는다."""
    if 'src="config.js"' in html:
        return html, False
    m = re.search(r'<meta[^>]+charset[^>]*>', html, re.I)
    if m:
        pos = m.end()
    else:
        m = re.search(r'<head[^>]*>', html, re.I)
        if not m:
            raise SystemExit('index.html 에서 <head> 를 찾지 못했습니다.')
        pos = m.end()
    return html[:pos] + HEAD_TAGS + html[pos:], True


def main():
    ap = argparse.ArgumentParser(description='www/ 빌드 (앱·독립 웹)')
    ap.add_argument('--api-base', default=None,
                    help='Cloudflare Worker 주소 (비우거나 relative 면 config.js 값/상대경로)')
    ap.add_argument('--require-api-base', action='store_true',
                    help='apiBase 가 비어 있으면 실패 (앱 빌드용)')
    args = ap.parse_args()

    if os.path.isdir(WWW):
        shutil.rmtree(WWW)
    os.makedirs(WWW)

    # index.html 원본이 프로젝트 안에 없으면 미니앱 원본에서 바로 가져온다
    src_index = os.path.join(ROOT, 'index.html')
    if not os.path.isfile(src_index) and os.path.isfile(HUB_INDEX):
        shutil.copy2(HUB_INDEX, src_index)
        print('index.html 이 없어 미니앱 원본에서 가져옴:', HUB_INDEX)

    missing = []
    for name in FILES:
        src = os.path.join(ROOT, name)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(WWW, name))
        else:
            missing.append(name)
    for name in DIRS:
        src = os.path.join(ROOT, name)
        if os.path.isdir(src):
            shutil.copytree(src, os.path.join(WWW, name))
        else:
            missing.append(name + '/')

    # index.html <head> 에 config.js(앱/독립 웹 브리지) 끼워 넣기
    idx = os.path.join(WWW, 'index.html')
    if os.path.isfile(idx):
        with open(idx, encoding='utf-8') as f:
            html = f.read()
        new_html, injected = inject_head(html)
        if injected:
            with open(idx, 'w', encoding='utf-8') as f:
                f.write(new_html)
            print('index.html <head> 에 config.js · manifest · 아이콘 태그 삽입')
        if "'api/price" not in html and '"api/price' not in html:
            print('주의: index.html 에서 상대경로 api/price 호출을 찾지 못했습니다. '
                  'config.js 의 API_PATH 규칙(api/...)을 확인하세요.')

    # config.js 의 apiBase 결정: --api-base > PETCARE_API_BASE > config.js 원래 값
    cfg_path = os.path.join(WWW, 'config.js')
    api_base = ''
    if os.path.isfile(cfg_path):
        with open(cfg_path, encoding='utf-8') as f:
            cfg_src = f.read()
        m = API_BASE_RE.search(cfg_src)
        if not m:
            print('config.js 에서 apiBase 항목을 찾지 못했습니다.', file=sys.stderr)
            return 1
        file_base = normalize_base(m.group(3))
        override = args.api_base if args.api_base is not None else os.environ.get('PETCARE_API_BASE')
        api_base = file_base if override is None or override.strip() == '' else normalize_base(override)
        cfg_new = API_BASE_RE.sub(lambda mm: mm.group(1) + "'" + api_base + "'", cfg_src, count=1)
        with open(cfg_path, 'w', encoding='utf-8') as f:
            f.write(cfg_new)
        print('config.js apiBase = ' + (api_base or '(비어 있음 → 상대경로 그대로, 미니앱 모드)'))

    if args.require_api_base and not api_base:
        print('apiBase 가 비어 있습니다. --api-base <Worker 주소> 또는 PETCARE_API_BASE 를 넣어 주세요.',
              file=sys.stderr)
        return 1

    bad = [p for p in REQUIRED if not os.path.isfile(os.path.join(WWW, p))]
    total = 0
    count = 0
    for base, _dirs, files in os.walk(WWW):
        for name in files:
            count += 1
            total += os.path.getsize(os.path.join(base, name))

    print('www/ 구성 파일 %d개 · %.1f KB' % (count, total / 1024))
    if missing:
        print('건너뜀(없음): ' + ', '.join(missing))
    if bad:
        print('필수 파일 누락: ' + ', '.join(bad), file=sys.stderr)
        return 1
    print('필수 파일 확인 OK: ' + ', '.join(REQUIRED))
    return 0


if __name__ == '__main__':
    sys.exit(main())
