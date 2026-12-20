#!/usr/bin/env python3
"""미니앱(work/pet-care-hub)의 index.html 을 이 앱 프로젝트의 index.html 로 복사한다.

미니앱 화면(index.html)이 원본이고, 앱·독립 웹은 그 화면을 그대로 담는다.
미니앱 쪽 화면을 고친 뒤에는 이 스크립트를 한 번 실행해 앱 원본을 맞춘다.
(CI·저장소에는 이 프로젝트 안의 index.html 이 들어가므로 빌드가 외부 경로에 기대지 않는다.)

사용법:
    python3 tools/sync_from_hub.py           # 복사
    python3 tools/sync_from_hub.py --check   # 같은지만 확인 (다르면 exit 1)
"""
import argparse
import hashlib
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DST = os.path.join(ROOT, 'index.html')
HUB = os.path.join(os.path.dirname(ROOT), 'pet-care-hub', 'index.html')


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 16), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true', help='복사하지 않고 같은 파일인지만 확인')
    ap.add_argument('--src', default=HUB, help='원본 index.html 경로')
    args = ap.parse_args()

    if not os.path.isfile(args.src):
        print('미니앱 원본을 찾지 못했습니다: ' + args.src, file=sys.stderr)
        return 1
    if not os.path.isfile(DST):
        if args.check:
            print('앱 index.html 이 없습니다: ' + DST, file=sys.stderr)
            return 1
    elif sha256(args.src) == sha256(DST):
        print('같음: index.html == 미니앱 원본 (sha256 %s…)' % sha256(DST)[:12])
        return 0

    if args.check:
        print('다름: 앱 index.html 을 미니앱 원본과 맞춰 주세요 (python3 tools/sync_from_hub.py)', file=sys.stderr)
        return 1

    shutil.copy2(args.src, DST)
    print('복사 완료: %s → %s (%d bytes, sha256 %s…)' % (
        os.path.relpath(args.src, os.path.dirname(ROOT)), os.path.relpath(DST, ROOT),
        os.path.getsize(DST), sha256(DST)[:12]))
    return 0


if __name__ == '__main__':
    sys.exit(main())
