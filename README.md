# 강아지 병원비·사료·최저가 — 안드로이드 앱 · Cloudflare Worker · 독립 웹 패키지

`work/pet-care-hub/` 미니앱(Flask)과 **별도 프로젝트**로, 같은 화면(`index.html`)을
**안드로이드 앱(.aab/.apk)** 과 **독립 웹**으로 배포하기 위한 기반이다.

| 항목 | 값 |
|---|---|
| 앱 이름 | 강아지 병원비·사료·최저가 |
| 패키지 ID | `io.github.kuring_a.petcare` |
| 최저가 API (Cloudflare Worker) | `https://pet-care-api.auto-collage.workers.dev` (무료 티어 하루 10만 요청 0원) |
| 독립 웹 (GitHub Pages, 저장소 이름이 `pet-care-app` 일 때) | `https://kuring-a.github.io/pet-care-app/` |
| 앱 껍데기 | Capacitor 8 (targetSdk 36, JDK 21, Node 22) |
| 앱이 불러오는 화면 | `capacitor.config.json` 의 `server.url` = `https://kuring-a.github.io/pet-care-app/` (서버 모드 — 웹만 다시 배포하면 앱 재설치 없이 최신 화면) |

## 폴더 구조

```
index.html                 미니앱 화면 원본 복사본 (work/pet-care-hub/index.html 과 동일)
config.js                  API_BASE 설정 + 앱/독립 웹 브리지 (fetch·img 를 Worker 로 연결)
manifest.json, sw.js       PWA 매니페스트 · 오프라인 앱 셸 캐시
icons/                     앱 아이콘 (192/512/maskable/foreground/apple-touch/play-store 512)
worker/worker.js           Cloudflare Worker — 에누리 최저가 파싱 · 쿠팡 lptag · 이미지 프록시
worker/wrangler.toml       Worker 설정 (name = pet-care-api, 무료 티어)
tests/worker.test.mjs      Worker 단위 테스트 (Node 22 내장 test runner)
tests/config.test.mjs      config.js 분기(미니앱 vs 앱) 단위 테스트
tools/build_www.py         www/ 빌드 — index.html <head> 에 config.js 삽입 + apiBase 주입
tools/sync_from_hub.py     미니앱 index.html → 이 프로젝트 index.html 복사
tools/make_icons.py        icons/ 아이콘 PNG 생성 (PIL)
tools/make_android_icons.py 안드로이드 mipmap 아이콘 심기 (Capacitor android 생성 후)
.github/workflows/build-android-aab.yml   테스트 → 서명된 .aab/.apk 빌드
.github/workflows/deploy-web.yml          www/ → GitHub Pages 배포
```

## API_BASE 분기 (config.js / build_www.py)

| 환경 | index.html 위치 | API 주소 |
|---|---|---|
| 미니앱 (Flask) | `work/pet-care-hub/index.html` — `config.js` **없음** | 상대경로 `api/price`, `api/img` 그대로 |
| 앱 (Capacitor) / 독립 웹 | `www/index.html` — 빌드가 `<script src="config.js">` 삽입 | `www/config.js` 의 `apiBase` → `https://<Worker>/api/price`, `/api/img` |

`config.js` 는 `apiBase` 가 비어 있으면 아무것도 하지 않는다(상대경로 = 미니앱).
`apiBase` 가 있으면 ① `fetch('api/price?..')` 를 Worker 주소로 바꾸고
② `<img src="api/img?u=..">` 가 붙는 순간 Worker 주소로 바꾸며
③ 독립 웹(https, Capacitor 아님)에서만 `sw.js` 서비스 워커를 등록한다.

```bash
python3 tools/build_www.py                                   # config.js 에 적힌 apiBase 사용
python3 tools/build_www.py --api-base https://xxx.workers.dev # 주소 덮어쓰기
PETCARE_API_BASE=https://xxx.workers.dev python3 tools/build_www.py
python3 tools/build_www.py --api-base relative               # 상대경로 유지 (미니앱 사본 등)
python3 tools/build_www.py --require-api-base                # apiBase 비면 실패 (CI 용)
```

## 1. Cloudflare Worker 배포

무료 티어(하루 10만 요청, 0원)로 바로 배포된다. 캐시는 Cache API(5분, 실패 시 하루 안 옛 결과)라 KV·유료 기능이 없다.

### 방법 A — 대시보드에서 붙여넣기
1. Cloudflare 대시보드 → **Workers & Pages** → **Create** → **Create Worker**
2. 이름 `pet-care-api` → **Deploy**
3. **Edit code** 에 `worker/worker.js` 전체를 붙여넣기 → **Deploy**
4. 주소 확인: `https://pet-care-api.auto-collage.workers.dev` (계정 workers.dev 서브도메인 `auto-collage`)

### 방법 B — wrangler CLI
```bash
cd worker
npm install
export CLOUDFLARE_API_TOKEN=...        # Workers Scripts:Edit 권한
export CLOUDFLARE_ACCOUNT_ID=e62ca94c95324ab6a6dcb66e7dec8213
npx wrangler deploy
```

### (선택) 쿠팡 파트너스 Open API 키
키가 없어도 쿠팡 링크에는 `lptag=AF2801633` 이 붙는다. Open API 로 검색 결과 자체를 쿠팡에서 받고 싶을 때만:
```bash
cd worker
npx wrangler secret put COUPANG_ACCESS_KEY
npx wrangler secret put COUPANG_SECRET_KEY
```
키를 넣으면 에누리보다 먼저 쿠팡 Open API 를 조회하고, 실패하면 에누리로 넘어간다.

### 배포 확인
```bash
curl -s "https://pet-care-api.auto-collage.workers.dev/api/price?q=%EB%A1%9C%EC%96%84%EC%BA%90%EB%8B%8C%20%EB%AF%B8%EB%8B%88%20%EC%9D%B8%EB%8F%84%EC%96%B4" \
  -D - | head -20
# → HTTP 200, access-control-allow-origin: *, "ok":true, "source":"에누리 가격비교"
```
Worker 이름/서브도메인을 바꿔 배포했다면 `config.js` 의 `apiBase` 한 줄을 고치거나
GitHub 저장소 변수 `PETCARE_API_BASE`(또는 빌드 `--api-base`)로 덮어쓴다.

## 2. www/ 빌드 · 테스트

```bash
cd work/pet-care-app
python3 tools/build_www.py            # www/ 생성 (index.html 에 config.js 삽입)
node --test tests/*.test.mjs          # Worker 12 + config 4 = 16개 테스트
```

## 3. GitHub 저장소 만들기

```bash
cd work/pet-care-app
git init -b main
git add .
git commit -m "강아지 병원비·사료·최저가 앱 패키지 (Capacitor + Cloudflare Worker)"
gh repo create KURING-A/pet-care-app --private --source=. --remote=origin --push
```

저장소 Settings 에서 한 번 설정:
- **Variables** `PETCARE_API_BASE` = `https://pet-care-api.auto-collage.workers.dev`
- **Secrets** (auto-collage 에 넣은 업로드 키와 같은 값을 써도 되고, 새 업로드 키를 만들어도 된다)
  - `ANDROID_KEYSTORE_BASE64` — `base64 -w0 upload-keystore.jks`
  - `ANDROID_KEYSTORE_PASSWORD`
  - `ANDROID_KEY_ALIAS` (업로드 키 별칭, 예: `upload`)
  - `ANDROID_KEY_PASSWORD` (키 비밀번호, 없으면 키스토어 비밀번호 사용)
- 비밀 키가 없어도 빌드는 된다 → `testsigned` 로 표시되며 Play 업로드만 불가.

## 4. Android .aab / .apk 빌드

Actions → **build-android-aab** → **Run workflow** (`version_name` 예: `1.0.0`)
- 1단계 `test-worker`: `node --test tests/*.test.mjs` 통과 필수
- 2단계 `build-aab`: `build_www.py` → `npx cap add android` → 아이콘 → `bundleRelease` + `assembleRelease`
  → 서명 → Artifacts **pet-care-app-android-<run>**
  - `pet-care-app-<run>-signed.aab` — Play Console 업로드용
  - `pet-care-app-<run>-signed.apk` — 직접 설치용 (testsigned 가 붙으면 Play 업로드 불가)

`versionCode` 는 Actions run 번호, `versionName` 은 입력값(기본 1.0.0), `applicationId` 는 `io.github.kuring_a.petcare`, targetSdk 36.

## 5. Play Console 등록

1. **앱 만들기**: 앱 이름 `강아지 병원비·사료·최저가` · 기본 언어 한국어 · 앱 · 무료
2. **앱 아이콘**: `icons/play-store-icon-512.png` (512×512)
3. **내부 테스트 → 새 버전 만들기**: `pet-care-app-<run>-signed.aab` 업로드
4. **앱 콘텐츠 → 데이터 보안**: 검색어를 Cloudflare Worker 로 보내 에누리 가격비교에서 최저가를 조회하고,
   상품·쇼핑몰 링크는 외부 브라우저로 연다. 계정·개인정보 수집 없음.
5. 앱 내 광고 없음. (최저가 결과의 '쿠팡에서 찾기' 링크는 쿠팡 파트너스 추적 링크다.)

## 6. 독립 웹 (GitHub Pages)

- 저장소 Settings → **Pages** → Source: **GitHub Actions** (한 번만)
- `deploy-web` 워크플로가 `www/` 를 빌드해 `https://kuring-a.github.io/pet-care-app/` 에 올린다.
- Cloudflare Pages 로도 같은 `www/` 를 올릴 수 있다: `npx wrangler pages deploy www --project-name pet-care-app`

## 7. 앱이 서버(웹사이트)를 직접 불러오는 모드

`capacitor.config.json` 의 `server.url` 이 `https://kuring-a.github.io/pet-care-app/` 로 설정돼 있어, 앱은
번들된 `www/` 대신 **배포된 GitHub Pages 화면을 그대로 띄운다**. 웹사이트만 업데이트하면 앱을 다시 설치하지
않아도 다음 실행(새로 고침)에서 바로 최신 화면이 뜬다.

- **오프라인에서는 열리지 않는다** — 앱을 열 때 네트워크(GitHub Pages)가 필요하다. `sw.js` 는 페이지/HTML 요청을
  network-first(`cache: 'no-store'`)로 받고, 실패(오프라인) 시에만 마지막으로 받아 둔 앱 셸로 폴백한다.
- **외부 링크**(쿠팡·에누리·네이버쇼핑·다나와·카카오맵·네이버지도·지도 길찾기·블로그 후기 등)는 앱 안 WebView 가 아니라
  **시스템 브라우저**로 열린다 — Capacitor 기본 동작: 같은 출처(`https://kuring-a.github.io`)만 WebView 가 허용하고,
  나머지 출처는 `shouldOverrideUrlLoading` → `launchIntent` 가 `Intent.ACTION_VIEW` 로 외부 브라우저를 띄운다.
  `server.allowNavigation` 에 외부 도메인을 넣으면 앱 안으로 끌려 들어오므로 **넣지 않는다**.
- 외부 링크는 모두 `target="_blank" rel="noopener"` 이다. Capacitor Android 는 `setSupportMultipleWindows(false)`
  (기본값)라서 `_blank` 링크도 같은 WebView 의 최상위 이동으로 처리되고, 위 외부 브라우저 로직을 그대로 탄다.
- 최저가 API·이미지는 `config.js` 가 Cloudflare Worker(`https://pet-care-api.auto-collage.workers.dev`)로 보내며,
  다른 출처 fetch 라 서비스 워커가 가로채지 않는다.

## 8. 미니앱 화면을 고친 뒤

`work/pet-care-hub/index.html` 이 원본이다. 화면을 고쳤으면:

```bash
cd work/pet-care-app
python3 tools/sync_from_hub.py        # index.html 복사 (--check 로 같은지만 확인)
python3 tools/build_www.py            # www/ 다시 빌드
```

`config.js`·Worker 규칙 상 index.html 은 `api/price?...`(상대경로)와 `it.img = 'api/img?u=...'`
만 쓰면 되고, 주소를 직접 박지 않는다.
