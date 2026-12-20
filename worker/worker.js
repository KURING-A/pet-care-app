import { HOSPITALS, HOSP_DATA_DATE, HOSP_DATA_SOURCE } from './hospitals-data.js';

/**
 * 강아지 병원비·사료·최저가 — Cloudflare Worker 실시간 최저가 백엔드
 *
 * work/pet-care-hub/app.py(Flask)의 에누리 가격비교 실시간 검색 파싱과
 * 쿠팡 파트너스 lptag 링크 로직을 JavaScript 로 포팅한 것이다.
 * Cloudflare Workers 무료 티어(하루 10만 요청, 0원)에서 그대로 돈다.
 *
 * 라우트 (모두 GET, CORS Access-Control-Allow-Origin: *)
 *   GET /api/price?q=<검색어>[&fresh=1]   에누리 실시간 최저가 (쿠팡 Open API 키가 있으면 쿠팡 먼저)
 *   GET /api/img?u=<이미지 URL>          상품 썸네일 프록시 (허용 호스트만)
 *   GET /api/hospitals?q=<동네>&wkg=5|10|20[&fresh=1]  주변 동물병원 목록 + 시·군·구 공시 진료비
 *       또는 ?lat=<위도>&lon=<경도>       (내 위치)
 *   GET /api/load                         헬스 체크 { ok: true }
 *
 * 주변 동물병원 (/api/hospitals)
 *   - 병원 목록: 행정안전부 동물_동물병원 인허가 정보(공공데이터포털, 이용허락범위 제한 없음)를
 *     줄여 담은 hospitals-data.js 스냅샷(2026-12-14, 5,270곳). 위치·이름·주소·전화를 가까운 순으로
 *     돌려준다.
 *   - 진료비: animalclinicfee.or.kr (농림축산식품부 공개) 의 시·군·구(없으면 시·도) 공시 평균
 *     — app.py 와 같은 엔드포인트·규칙(FEE_ITEMS 19종).
 *   - 위치 풀이: OpenStreetMap Nominatim 지오코딩(검색·역지오코딩). 실패하면 병원 주소에서
 *     같은 동네 병원들의 중심을 찾는다.
 *   - 앱(Capacitor)·독립 웹은 카카오/구글 검색 API 키가 없어 평점·후기 원문은 제공하지 못한다.
 *     대신 카카오맵·네이버지도·구글맵 링크로 후기를 바로 볼 수 있게 연결한다.
 *     (미니앱 Flask 백엔드는 기존처럼 maps CLI 로 평점·후기까지 붙인다.)
 *
 * 쿠팡 파트너스
 *   - 파트너스 ID 기본값 AF2801633 (env COUPANG_AF_ID 로 변경 가능).
 *   - 링크에는 lptag=<파트너스 ID> 추적 파라미터가 붙는다.
 *   - (선택) 쿠팡 파트너스 Open API: env COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY 를
 *     `wrangler secret put` 으로 넣으면 searchLive() 가 에누리보다 먼저 쿠팡을 조회한다.
 *     키가 없으면 에누리만 쓴다. 키는 코드에 적지 않는다.
 *
 * 캐시
 *   - Cache API(caches.default)에 검색 결과를 5분(같은 검색어) 저장, 실패하면 하루 안의
 *     옛 결과를 stale 로 대신 돌려준다. (app.py 의 파일 캐시와 같은 규칙)
 */

const ENURI_SEARCH = 'https://price.enuri.com/search';
const ENURI_BASE = 'https://price.enuri.com';

const CACHE_TTL = 300;          // 검색 결과 캐시 5분
const STALE_TTL = 24 * 3600;    // 검색이 실패하면 하루 안의 옛 결과를 대신 보여준다
const FETCH_TIMEOUT = 5000;     // 에누리 응답 제한(ms)
const MAX_RESULTS = 15;
const MAX_QUERY_LEN = 80;
const MAX_IMAGE_BYTES = 400000;

const DEFAULT_COUPANG_AF_ID = 'AF2801633';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const SEARCH_HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9'
};

/* 상품 썸네일이 올 수 있는 호스트 (이 밖의 주소는 프록시가 거부한다) */
const IMAGE_HOSTS = [
  'img.danuri.io',
  'photo3.enuri.info',
  'ep-cdn.011st.com',
  'contents.lotteon.com',
  'gdimg.gmarket.co.kr',
  'sep-item.ssgcdn.com',
  'image.auction.co.kr',
  'shop-phinf.pstatic.net',
  'coupangcdn.com'
];

/* 에누리 검색 페이지(Next.js)의 self.__next_f.push([1,"..."]) 조각 */
const NEXT_CHUNK = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/gs;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Access-Control-Max-Age': '86400'
};

/* ------------------------------------------------------------------ */
/* 공통 유틸                                                            */
/* ------------------------------------------------------------------ */

/** Python urllib.parse.quote(s, safe='') 와 같은 인코딩 (= encodeURIComponent + !'()*) */
function rfc3986(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function formatNumber(n) {
  return String(Math.trunc(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** KST 'YYYY-MM-DD HH:MM:SS' — app.py 의 fetched_at 과 같은 형식 */
function kstNow(ms) {
  const d = new Date((ms === undefined ? Date.now() : ms) + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate())
    + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}

function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms);
    }
  } catch (e) { /* 무시 */ }
  return undefined;
}

function jsonResponse(body, status, extra) {
  const headers = new Headers(Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, CORS_HEADERS));
  if (extra) {
    for (const k of Object.keys(extra)) headers.set(k, extra[k]);
  }
  return new Response(JSON.stringify(body), { status: status || 200, headers });
}

function emptyResponse(status) {
  return new Response(null, { status: status || 404, headers: Object.assign({}, CORS_HEADERS) });
}

/* ------------------------------------------------------------------ */
/* 설정 · 쿠팡 파트너스 링크                                            */
/* ------------------------------------------------------------------ */

export function configFromEnv(env) {
  const pick = (name) => String((env && env[name]) || '').trim();
  return {
    coupang_af_id: pick('COUPANG_AF_ID') || DEFAULT_COUPANG_AF_ID,
    coupang_access_key: pick('COUPANG_ACCESS_KEY'),
    coupang_secret_key: pick('COUPANG_SECRET_KEY')
  };
}

/** 쿠팡 검색 URL. 파트너스 ID 가 있으면 lptag=<ID> 를 붙인다. */
export function coupangSearchUrl(query, afId, sortPrice) {
  const parts = [];
  if (sortPrice) parts.push('sorter=salePriceAsc');
  parts.push('q=' + rfc3986(query));
  if (afId) parts.push('lptag=' + rfc3986(afId));
  return 'https://www.coupang.com/np/search?' + parts.join('&');
}

/* ------------------------------------------------------------------ */
/* 상품 항목 만들기 · 에누리 실시간 검색                                 */
/* ------------------------------------------------------------------ */

export function makeItem(name, price, seller, mallCount, delivery, link, image, kind) {
  return {
    name: name,
    price: price,
    seller: seller,
    mall_count: mallCount,
    delivery: delivery,
    link: link,
    image: image,
    img: image ? ('api/img?u=' + rfc3986(image)) : '',
    kind: kind
  };
}

/**
 * JSONDecoder.raw_decode 같이 text[pos] 부터 JSON 값 하나를 읽는다([·{ 평형 맞춤).
 * 실패하면 null.
 */
function rawDecode(text, pos) {
  let i = pos;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return null;
  const ch = text[i];
  if (ch === '[' || ch === '{') {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '[' || c === '{') { depth++; continue; }
      if (c === ']' || c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.slice(i, j + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }
  const m = /^(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/
    .exec(text.slice(i));
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (e) { return null; }
}

/** 에누리 검색 페이지(Next.js) 안에 실린 상품 목록(initProductList.items)을 꺼낸다. */
export function parseEnuriItems(html) {
  let payload = '';
  for (const m of String(html || '').matchAll(NEXT_CHUNK)) {
    try { payload += JSON.parse(m[1]); } catch (e) { /* 조각 하나가 깨져도 나머지로 이어간다 */ }
  }
  const i = payload.indexOf('"initProductList"');
  if (i < 0) return [];
  const j = payload.indexOf('"items":[', i);
  if (j < 0) return [];
  const items = rawDecode(payload, j + '"items":'.length);
  return Array.isArray(items) ? items : [];
}

/** 에누리 원본 항목 배열을 화면에서 쓸 항목으로 추리고 정렬한다(app.py enuri_search 포팅). */
export function mapEnuriItems(raw) {
  const out = [];
  const seen = new Set();
  for (const it of Array.isArray(raw) ? raw : []) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const kind = it.type;
    if (kind !== 'model' && kind !== 'normal') continue;
    if (it.isSoldOut) continue;
    const pi = it.priceInfo || {};
    const price = parseInt(pi.price, 10);
    if (!Number.isFinite(price) || price <= 0) continue;
    const name = String(it.name || '').replace(/\s+/g, ' ').trim();
    let link = String(it.link || '');
    if (link.startsWith('/')) link = ENURI_BASE + link;
    if (!name || price <= 0 || !link.startsWith('http') || seen.has(link)) continue;
    seen.add(link);

    let seller;
    let mallCount;
    if (kind === 'model') {
      const n = parseInt(it.mallCount, 10) || 0;
      seller = n > 0 ? (n + '곳 비교') : '가격비교';
      mallCount = n;
    } else {
      seller = String(pi.mallName || '판매처').trim() || '판매처';
      mallCount = 1;
    }
    const delivery = String(it.deliveryInfo || '').trim();
    let image = String(((it.thumbnail || {}).imageUrl) || '').trim();
    if (!image.startsWith('https://')) image = '';
    out.push(makeItem(name, price, seller, mallCount, delivery, link, image, kind));
  }
  out.sort((a, b) => (a.price - b.price) || (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
  return out.slice(0, MAX_RESULTS);
}

export async function enuriSearch(q, opts) {
  const f = (opts && opts.fetchImpl) || fetch;
  const u = new URL(ENURI_SEARCH);
  u.searchParams.set('keyword', q);
  const r = await f(u.toString(), { headers: SEARCH_HEADERS, signal: timeoutSignal(FETCH_TIMEOUT) });
  if (r.status < 200 || r.status >= 300) throw new Error('enuri HTTP ' + r.status);
  const html = await r.text();
  return mapEnuriItems(parseEnuriItems(html));
}

/* ------------------------------------------------------------------ */
/* (선택) 쿠팡 파트너스 Open API                                         */
/* ------------------------------------------------------------------ */

export async function coupangApiSearch(keyword, cfg, opts) {
  const access = cfg.coupang_access_key;
  const secret = cfg.coupang_secret_key;
  if (!access || !secret) return null;

  const method = 'GET';
  const path = '/v2/providers/affiliate_open_api/apis/openapi/v1/products/search';
  const query = 'keyword=' + rfc3986(keyword) + '&limit=' + MAX_RESULTS;
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const signedDate = String(now.getUTCFullYear()).slice(-2) + p2(now.getUTCMonth() + 1) + p2(now.getUTCDate())
    + 'T' + p2(now.getUTCHours()) + p2(now.getUTCMinutes()) + p2(now.getUTCSeconds()) + 'Z';
  const message = signedDate + method + path + '?' + query;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  const signature = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  const authorization = 'CEA algorithm=HmacSHA256, access-key=' + access
    + ', signed-date=' + signedDate + ', signature=' + signature;

  const f = (opts && opts.fetchImpl) || fetch;
  const r = await f('https://api-gateway.coupang.com' + path + '?' + query, {
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json;charset=UTF-8'
    },
    signal: timeoutSignal(4000)
  });
  if (r.status < 200 || r.status >= 300) throw new Error('coupang HTTP ' + r.status);
  const body = await r.json();
  const products = (((body || {}).data || {}).productData) || [];
  const items = [];
  for (const p of products) {
    const price = parseInt(p && p.productPrice, 10) || 0;
    if (price <= 0) continue;
    const name = String((p && p.productName) || '').replace(/\s+/g, ' ').trim();
    const link = String((p && p.productUrl) || '');
    if (!name || !link) continue;
    let image = String((p && p.productImage) || '');
    if (!image.startsWith('https://')) image = '';
    items.push(makeItem(name, price, '쿠팡', 1, '', link, image, 'normal'));
  }
  items.sort((a, b) => a.price - b.price);
  return items.slice(0, MAX_RESULTS).length ? items.slice(0, MAX_RESULTS) : null;
}

/** 실시간 최저가 검색. 쿠팡 Open API 키가 있으면 쿠팡, 없으면 에누리. */
export async function searchLive(q, cfg, opts) {
  if (cfg.coupang_access_key && cfg.coupang_secret_key) {
    try {
      const items = await coupangApiSearch(q, cfg, opts);
      if (items) return { items: items, source: '쿠팡' };
    } catch (e) { /* 쿠팡 API 가 실패하면 에누리로 이어간다 */ }
  }
  const items = await enuriSearch(q, opts);
  return { items: items, source: '에누리 가격비교' };
}

/* ------------------------------------------------------------------ */
/* 응답 본문                                                            */
/* ------------------------------------------------------------------ */

export function buildPayload(q, items, source, cfg, nowMs) {
  const af = (cfg && cfg.coupang_af_id) || '';
  const out = (items || []).slice(0, MAX_RESULTS).map((it, idx) => Object.assign({}, it, {
    rank: idx + 1,
    price_text: formatNumber(it.price) + '원',
    coupang_url: coupangSearchUrl(it.name, af)
  }));
  let sourceUrl;
  if (source === '쿠팡') sourceUrl = coupangSearchUrl(q, af, true);
  else sourceUrl = ENURI_SEARCH + '?keyword=' + rfc3986(q);
  return {
    ok: true,
    q: q,
    source: source,
    source_url: sourceUrl,
    count: out.length,
    fetched_at: kstNow(nowMs),
    partner: !!af,
    links: {
      naver: 'https://search.shopping.naver.com/search/all?sort=price_asc&query=' + rfc3986(q),
      coupang: coupangSearchUrl(q, af, true),
      danawa: 'https://search.danawa.com/dsearch.php?sort=price_asc&query=' + rfc3986(q)
    },
    items: out
  };
}

/* ------------------------------------------------------------------ */
/* 캐시 (Cache API)                                                     */
/* ------------------------------------------------------------------ */

function cacheStore(opts) {
  if (opts && opts.cache) return opts.cache;
  try {
    if (typeof caches !== 'undefined' && caches && caches.default) return caches.default;
  } catch (e) { /* Cache API 없는 환경 */ }
  return null;
}

function cacheKeyFor(requestUrl, q) {
  const u = new URL(requestUrl);
  u.pathname = '/__price_cache__';
  u.search = '?q=' + encodeURIComponent(q.toLowerCase());
  u.hash = '';
  return new Request(u.toString(), { method: 'GET' });
}

/* ------------------------------------------------------------------ */
/* 주변 동물병원 (/api/hospitals)                                       */
/* ------------------------------------------------------------------ */

const HOSP_CACHE_TTL = 1800;          // 병원 검색 결과 캐시 30분
const HOSP_STALE_TTL = 24 * 3600;     // 실패 시 24시간 안의 옛 결과
const FEE_CACHE_TTL = 24 * 3600;      // 시·군·구 공시 진료비 캐시 하루
const GEO_CACHE_TTL = 7 * 24 * 3600;  // 지오코딩 결과 캐시 7일 (Nominatim 정책: 결과를 오래 보관)
const HOSP_LIMIT = 10;                // 가까운 순으로 보여줄 병원 수 (앱.py 의 카카오 5 + 구글 5 와 같음)
const HOSP_RADII = [2000, 4000, 6000, 10000];
const ACF_BASE = 'https://animalclinicfee.or.kr';
const ACF_HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json',
  'Accept-Language': 'ko-KR,ko;q=0.9',
  'Referer': ACF_BASE + '/info/payInfo.do',
  'X-Requested-With': 'XMLHttpRequest'
};
const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';
const NOMINATIM_UA = 'pet-care-hub/1.0 (dog hospital lookup; https://github.com/KURING-A/pet-care-app)';

/* app.py 와 같은 시·도 코드 (농림축산식품부 공시 진료비·지역 표기) */
const SIDO_LIST = [
  ['11', '서울특별시', '서울'], ['26', '부산광역시', '부산'], ['27', '대구광역시', '대구'],
  ['28', '인천광역시', '인천'], ['29', '광주광역시', '광주'], ['30', '대전광역시', '대전'],
  ['31', '울산광역시', '울산'], ['36', '세종특별자치시', '세종'], ['41', '경기도', '경기'],
  ['42', '강원특별자치도', '강원'], ['43', '충청북도', '충북'], ['44', '충청남도', '충남'],
  ['45', '전북특별자치도', '전북'], ['46', '전라남도', '전남'], ['47', '경상북도', '경북'],
  ['48', '경상남도', '경남'], ['50', '제주특별자치도', '제주']
];

/* animalclinicfee.or.kr/info/payInfo.do 의 공시 진료 항목 19종과 개 체중 구간 (app.py FEE_ITEMS 와 동일) */
const FEE_ITEMS = [
  { id: 'first', name: '초진 진찰료', medi: 'MEDIT00001', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'revisit', name: '재진 진찰료', medi: 'MEDIT00002', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'consult', name: '진찰 상담료', medi: 'MEDIT00003', animal: { 5: '', 10: '', 20: '' } },
  { id: 'stay', name: '입원 1일', medi: 'MEDIT00004', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'dhppl', name: '종합백신 (DHPPL)', medi: 'MEDIT00005', animal: { 5: 'ANITY00001', 10: 'ANITY00001', 20: 'ANITY00001' } },
  { id: 'rabies', name: '광견병 백신', medi: 'MEDIT00007', animal: { 5: '', 10: '', 20: '' } },
  { id: 'kennel', name: '켄넬코프 백신', medi: 'MEDIT00008', animal: { 5: '', 10: '', 20: '' } },
  { id: 'corona', name: '코로나바이러스 백신', medi: 'MEDIT00012', animal: { 5: '', 10: '', 20: '' } },
  { id: 'flu', name: '인플루엔자 백신', medi: 'MEDIT00009', animal: { 5: '', 10: '', 20: '' } },
  { id: 'cbc', name: '전혈구 검사 (CBC)', medi: 'MEDIT00010', animal: { 5: '', 10: '', 20: '' } },
  { id: 'chem', name: '혈액화학 검사', medi: 'MEDIT00013', animal: { 5: '', 10: '', 20: '' } },
  { id: 'lyte', name: '전해질 검사', medi: 'MEDIT00014', animal: { 5: '', 10: '', 20: '' } },
  { id: 'xray', name: '엑스레이 (X-ray)', medi: 'MEDIT00011', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'us', name: '초음파', medi: 'MEDIT00015', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'ct', name: 'CT', medi: 'MEDIT00016', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'mri', name: 'MRI', medi: 'MEDIT00017', animal: { 5: 'ANITY00006', 10: 'ANITY00007', 20: 'ANITY00008' } },
  { id: 'heartworm', name: '심장사상충 예방', medi: 'MEDIT00018', animal: { 5: '', 10: '', 20: '' } },
  { id: 'parasite', name: '외부기생충 예방', medi: 'MEDIT00019', animal: { 5: '', 10: '', 20: '' } },
  { id: 'deworm', name: '광범위 구충', medi: 'MEDIT00020', animal: { 5: '', 10: '', 20: '' } }
];

export function haversineM(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * Math.PI / 180;
  const p2 = lat2 * Math.PI / 180;
  const dp = p2 - p1;
  const dl = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function fmtDist(d) {
  if (d === null || d === undefined) return '';
  if (d < 1000) return Math.round(d) + 'm';
  return (d / 1000).toFixed(1) + 'km';
}

/** 주소·검색어에서 시도 코드와 시·군·구 이름을 뽑는다 (app.py _parse_region 포팅).
 *  '경기도 수원시 권선구 …'(큰→작은 순)과 Nominatim 의 '곡반정동, 권선구, 수원시, 경기도'(작은→큰 순)
 *  둘 다 받는다. */
export function parseRegion(text) {
  const t = String(text || '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return { code: '', name: '', sigungu: '' };
  const tokens = t.split(' ');
  let code = '', name = '', sidx = -1;
  for (let i = 0; i < tokens.length && !code; i++) {
    const tok = tokens[i];
    for (const s of SIDO_LIST) {
      if (tok === s[1] || tok === s[2]
        || (tok.startsWith(s[2]) && (tok.endsWith('특별시') || tok.endsWith('광역시') || tok.endsWith('도')))) {
        code = s[0]; name = s[1]; sidx = i; break;
      }
    }
  }
  if (!code) {
    for (const s of SIDO_LIST) {
      if (t.includes(s[1])) { code = s[0]; name = s[1]; break; }
    }
  }
  let sigungu = '';
  if (code === '36') sigungu = '세종특별자치시';
  else if (code && sidx >= 0) {
    const isDistrict = (tok) => /^[가-힣]{1,6}(시|군|구)$/.test(tok);
    for (let i = sidx + 1; i < tokens.length; i++) { if (isDistrict(tokens[i])) { sigungu = tokens[i]; break; } }
    if (!sigungu) {
      for (let i = sidx - 1; i >= 0; i--) { if (isDistrict(tokens[i])) { sigungu = tokens[i]; break; } }
    }
  }
  return { code, name, sigungu };
}

/* Nominatim display_name(작은→큰 순)에서 행정 구역만 추려 '경기도 수원시 권선구 곡반정동' 꼴로 만든다 */
function adminAddressFromDisplay(display) {
  const parts = String(display || '').split(',').map((s) => s.trim()).filter(Boolean);
  const admin = parts.filter((p) => /(특별시|광역시|특별자치시|특별자치도|도)$/.test(p)
    || /(시|군|구)$/.test(p) || /(동|읍|면|가|리)$/.test(p));
  if (!admin.length) return '';
  return admin.reverse().join(' ');
}

/* 주소·검색어에 들어 있는 말과 병원 주소가 겹치는 곳들의 중심 좌표 (지오코딩이 실패했을 때) */
function datasetCentroid(q) {
  const tokens = String(q || '').replace(/,/g, ' ').split(/\s+/)
    .map((s) => s.trim()).filter((s) => s.length >= 2 && !/병원/.test(s));
  if (!tokens.length) return null;
  let best = 0, sumLat = 0, sumLon = 0, n = 0;
  for (const h of HOSPITALS) {
    let m = 0;
    for (const tok of tokens) if (h[3].includes(tok)) m++;
    if (m > best) { best = m; sumLat = h[1]; sumLon = h[2]; n = 1; }
    else if (m === best && m > 0) { sumLat += h[1]; sumLon += h[2]; n++; }
  }
  if (!best || !n) return null;
  return { lat: sumLat / n, lon: sumLon / n };
}

/** 중심 좌표에서 가까운 병원을 거리순으로 고른다. 2km 안에 5곳이 안 되면 반경을 넓힌다. */
export function findNearbyHospitals(lat, lon, limit) {
  const lim = limit || HOSP_LIMIT;
  const all = [];
  for (let i = 0; i < HOSPITALS.length; i++) {
    const h = HOSPITALS[i];
    all.push([haversineM(lat, lon, h[1], h[2]), h]);
  }
  all.sort((a, b) => a[0] - b[0]);
  let picked = [];
  for (const radius of HOSP_RADII) {
    picked = all.filter((x) => x[0] <= radius).slice(0, lim);
    if (picked.length >= Math.min(5, lim)) break;
  }
  if (!picked.length) picked = all.filter((x) => x[0] <= HOSP_RADII[HOSP_RADII.length - 1]).slice(0, lim);
  return picked;
}

function buildHospItem(entry, dist, idx) {
  const h = entry;
  const name = h[0], lat = h[1], lon = h[2], addr = h[3], tel = h[4], h24 = h[5] === '1';
  const phone = String(tel || '').trim();
  const phoneLink = phone ? ('tel:' + phone.replace(/[^0-9+]/g, '')) : '';
  const kakaoQ = encodeURIComponent(name + ' ' + addr);
  const gQuery = encodeURIComponent(name + ' ' + addr);
  return {
    id: 'adm:' + idx + ':' + lat + ',' + lon,
    name: name,
    distance_m: Math.round(dist),
    distance_text: fmtDist(dist),
    address: addr,
    phone: phone,
    phone_link: phoneLink,
    rating: null,
    rating_count: null,
    open: { state: 'unknown', label: '영업 여부 확인 필요', detail: '' },
    today_hours: '',
    website: '',
    kakao_url: 'https://map.kakao.com/?q=' + kakaoQ,
    kakao_dir_url: 'https://map.kakao.com/link/to/' + encodeURIComponent(name) + ',' + lat + ',' + lon,
    google_url: 'https://www.google.com/maps/search/?api=1&query=' + gQuery,
    google_dir_url: 'https://www.google.com/maps/dir/?api=1&destination=' + lat + ',' + lon,
    reviews: [],
    blog_review_count: 0,
    sources: [HOSP_DATA_SOURCE],
    h24: h24,
    lat: lat,
    lon: lon
  };
}

/* ---------- 캐시 보조 (Cache API) ---------- */

function namespacedKey(requestUrl, pathname, search) {
  const u = new URL(requestUrl);
  u.pathname = pathname;
  u.search = search;
  u.hash = '';
  return new Request(u.toString(), { method: 'GET' });
}

async function cacheGet(cache, key) {
  if (!cache || !key) return null;
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const t = parseInt(hit.headers.get('X-Stored-At') || '0', 10) || 0;
    const body = await hit.json();
    if (body && typeof body === 'object') return { t: t, payload: body };
  } catch (e) { /* 캐시 무시 */ }
  return null;
}

async function cachePut(cache, key, payload, nowSec, maxAge) {
  if (!cache || !key) return;
  try {
    await cache.put(key, new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=' + (maxAge || HOSP_STALE_TTL),
        'X-Stored-At': String(nowSec)
      }
    }));
  } catch (e) { /* 캐시 실패는 응답에 영향 없음 */ }
}

/* ---------- Nominatim 지오코딩 ---------- */

async function nominatimJson(path, params, f) {
  const u = new URL(NOMINATIM_BASE + path);
  for (const k of Object.keys(params)) u.searchParams.set(k, params[k]);
  const r = await f(u.toString(), {
    headers: { 'User-Agent': NOMINATIM_UA, 'Accept': 'application/json', 'Accept-Language': 'ko-KR,ko;q=0.9' },
    signal: timeoutSignal(6000)
  });
  if (r.status !== 200) return null;
  try { return await r.json(); } catch (e) { return null; }
}

async function geocodeQuery(q, ctx) {
  const key = namespacedKey(ctx.url, '/__geo_cache__', '?q=' + encodeURIComponent(q.toLowerCase()));
  const cached = await cacheGet(ctx.cache, key);
  const now = Math.floor(Date.now() / 1000);
  if (cached && now - cached.t < GEO_CACHE_TTL) return cached.payload;
  let payload = null;
  try {
    const arr = await nominatimJson('/search', {
      q: q, format: 'jsonv2', countrycodes: 'kr', limit: '1', 'accept-language': 'ko', addressdetails: '1'
    }, ctx.f);
    if (Array.isArray(arr) && arr.length && arr[0] && arr[0].lat && arr[0].lon) {
      payload = { lat: parseFloat(arr[0].lat), lon: parseFloat(arr[0].lon), display_name: String(arr[0].display_name || '') };
    }
  } catch (e) { payload = null; }
  if (payload) await cachePut(ctx.cache, key, payload, now, GEO_CACHE_TTL);
  else if (cached) return cached.payload;
  return payload;
}

async function reverseGeocode(lat, lon, ctx) {
  const key = namespacedKey(ctx.url, '/__rev_cache__', '?lat=' + lat.toFixed(4) + '&lon=' + lon.toFixed(4));
  const cached = await cacheGet(ctx.cache, key);
  const now = Math.floor(Date.now() / 1000);
  if (cached && now - cached.t < GEO_CACHE_TTL) return cached.payload;
  let payload = null;
  try {
    const d = await nominatimJson('/reverse', {
      lat: String(lat), lon: String(lon), format: 'jsonv2', 'accept-language': 'ko', zoom: '16', addressdetails: '1'
    }, ctx.f);
    if (d && typeof d === 'object' && d.display_name) {
      payload = { display_name: String(d.display_name || ''), address: d.address || {} };
    }
  } catch (e) { payload = null; }
  if (payload) await cachePut(ctx.cache, key, payload, now, GEO_CACHE_TTL);
  else if (cached) return cached.payload;
  return payload;
}

/* ---------- 농림축산식품부 공시 진료비 (animalclinicfee.or.kr) ---------- */

async function acfGet(path, params, f) {
  const u = new URL(ACF_BASE + path);
  for (const k of Object.keys(params)) u.searchParams.set(k, params[k]);
  const r = await f(u.toString(), { headers: ACF_HEADERS, signal: timeoutSignal(5000) });
  if (r.status !== 200) return null;
  try { return await r.json(); } catch (e) { return null; }
}

function feeRow(item, row, basis, gugun) {
  return {
    id: item.id, name: item.name, avg: parseInt(row.AVG_PRICE, 10) || 0,
    mid: parseInt(row.MID_PRICE, 10) || 0, min: parseInt(row.MIN_PRICE, 10) || 0,
    max: parseInt(row.MAX_PRICE, 10) || 0, basis: basis, gugun: gugun
  };
}

async function feeLookupItem(sidoCode, sidoName, sigungu, wkg, item, f) {
  const animal = item.animal[wkg] || '';
  const rows = await acfGet('/info/searchPrice.json', { sidoCd: sidoCode, mediTypeCd: item.medi, animalTypeCd: animal }, f);
  if (Array.isArray(rows) && sigungu) {
    for (const row of rows) {
      if (row && row.ADDR2_NM === sigungu && (parseInt(row.AVG_PRICE, 10) || 0) > 0) {
        return feeRow(item, row, 'sigungu', sigungu);
      }
    }
  }
  const total = await acfGet('/info/searchTotalPrice.json', { mediTypeCd: item.medi, animalTypeCd: animal }, f);
  if (Array.isArray(total)) {
    for (const row of total) {
      if (row && String(row.SIDO_CD) === String(sidoCode) && (parseInt(row.AVG_PRICE, 10) || 0) > 0) {
        return feeRow(item, row, 'sido', sidoName);
      }
    }
  }
  return null;
}

async function feeSummary(sidoCode, sidoName, sigungu, wkg, ctx) {
  const key = namespacedKey(ctx.url, '/__fee_cache__', '?sido=' + sidoCode + '&sg=' + encodeURIComponent(sigungu || '') + '&w=' + wkg);
  const cached = await cacheGet(ctx.cache, key);
  const now = Math.floor(Date.now() / 1000);
  if (cached && now - cached.t < FEE_CACHE_TTL) return cached.payload;
  let rows = [];
  try {
    rows = await Promise.all(FEE_ITEMS.map((it) => feeLookupItem(sidoCode, sidoName, sigungu, wkg, it, ctx.f)));
  } catch (e) { rows = []; }
  const items = rows.filter(Boolean);
  if (!items.length) return cached ? cached.payload : null;
  const sigOk = items.filter((r) => r.basis === 'sigungu').length;
  const useSig = !!sigungu && sigOk >= Math.max(1, Math.floor(items.length / 2));
  const payload = {
    scope: useSig ? '시·군·구 공시 평균' : '시·도 공시 평균',
    region: useSig ? (sidoName === sigungu ? sidoName : (sidoName + ' ' + sigungu).trim()) : sidoName,
    sido: sidoName,
    sigungu: useSig ? sigungu : '',
    sido_code: sidoCode,
    weight_kg: parseInt(wkg, 10),
    source: 'animalclinicfee.or.kr',
    source_name: '농림축산식품부 동물병원 진료비용 현황 조사 공개',
    items: items
  };
  await cachePut(ctx.cache, key, payload, now, FEE_CACHE_TTL);
  return payload;
}

/* ---------- /api/hospitals ---------- */

export async function handleHospitals(url, env, opts) {
  const f = (opts && opts.fetchImpl) || fetch;
  const cache = cacheStore(opts);
  const q = (url.searchParams.get('q') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  let lat = parseFloat(url.searchParams.get('lat') || '');
  let lon = parseFloat(url.searchParams.get('lon') || '');
  const hasGeo = Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  if (!hasGeo) { lat = null; lon = null; }
  if (!q && !hasGeo) {
    return jsonResponse({ ok: false, error: '동네 이름을 입력하거나 ‘내 위치로 찾기’를 눌러 주세요.' }, 400);
  }
  let wkg = url.searchParams.get('wkg') || '5';
  if (wkg !== '5' && wkg !== '10' && wkg !== '20') wkg = '5';
  const fresh = url.searchParams.get('fresh') === '1';
  const now = Math.floor(Date.now() / 1000);

  const keySrc = hasGeo ? (lat.toFixed(4) + ',' + lon.toFixed(4)) : q.toLowerCase();
  const key = namespacedKey(url.toString(), '/__hosp_cache__', '?k=' + encodeURIComponent(keySrc) + '&w=' + wkg);
  const cached = await cacheGet(cache, key);
  if (cached && !fresh && now - cached.t < HOSP_CACHE_TTL) {
    return jsonResponse(Object.assign({}, cached.payload, { cached: true }));
  }

  const ctx = { url: url.toString(), cache: cache, f: f };
  let center = null;
  let addr = '';
  let displayQ = q;

  if (hasGeo) {
    center = { lat: lat, lon: lon };
    const rev = await reverseGeocode(lat, lon, ctx);
    if (rev && rev.display_name) {
      const adm = adminAddressFromDisplay(rev.display_name);
      if (adm) addr = adm;
      else {
        const r2 = parseRegion(rev.display_name);
        if (r2.name) addr = (r2.name === r2.sigungu ? r2.name : (r2.name + ' ' + r2.sigungu).trim());
      }
    }
    if (!addr) {
      const near0 = findNearbyHospitals(lat, lon, 1);
      if (near0.length) addr = near0[0][1][3];
    }
    displayQ = addr || '내 위치';
  } else {
    const geo = await geocodeQuery(q, ctx);
    if (geo && Number.isFinite(geo.lat) && Number.isFinite(geo.lon)) {
      center = { lat: geo.lat, lon: geo.lon };
      addr = adminAddressFromDisplay(geo.display_name) || geo.display_name || q;
    } else {
      const c = datasetCentroid(q);
      if (c) { center = { lat: c.lat, lon: c.lon }; addr = q; }
    }
    displayQ = q;
  }

  if (!center) {
    if (cached && now - cached.t < HOSP_STALE_TTL) {
      return jsonResponse(Object.assign({}, cached.payload, { cached: true, stale: true }));
    }
    return jsonResponse({ ok: false, error: '지금은 주변 동물병원을 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요.' }, 502);
  }

  const rg = parseRegion(addr + ' ' + displayQ);
  let fee = null;
  if (rg.code) {
    try { fee = await feeSummary(rg.code, rg.name, rg.sigungu, wkg, ctx); } catch (e) { fee = null; }
  }

  const nearby = findNearbyHospitals(center.lat, center.lon, HOSP_LIMIT);
  const hospitals = nearby.map((x, i) => buildHospItem(x[1], x[0], i));
  const label = (rg.name === rg.sigungu ? rg.name : (rg.name + ' ' + rg.sigungu)).trim() || displayQ;
  const payload = {
    ok: true,
    query: displayQ,
    resolved: {
      address: addr,
      label: label,
      sido: rg.name || '',
      sido_code: rg.code || '',
      sigungu: rg.name ? rg.sigungu : '',
      lat: center.lat,
      lon: center.lon
    },
    count: hospitals.length,
    source: HOSP_DATA_SOURCE + ' (' + HOSP_DATA_DATE + ' 기준) · 진료비 animalclinicfee.or.kr',
    fetched_at: kstNow().slice(0, 16),
    fees: fee,
    hospitals: hospitals
  };
  await cachePut(cache, key, payload, now, HOSP_STALE_TTL);
  return jsonResponse(Object.assign({}, payload, { cached: false }));
}

/* ------------------------------------------------------------------ */
/* 라우트                                                              */
/* ------------------------------------------------------------------ */

export async function handlePrice(url, env, opts) {
  const q = (url.searchParams.get('q') || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LEN);
  if (!q) return jsonResponse({ ok: false, error: '검색어를 입력해 주세요.' }, 400);

  const cfg = configFromEnv(env);
  const fresh = url.searchParams.get('fresh') === '1';
  const cache = cacheStore(opts);
  const now = Math.floor(Date.now() / 1000);

  let key = null;
  let cached = null;
  if (cache) {
    try {
      key = cacheKeyFor(url.toString(), q);
      const hit = await cache.match(key);
      if (hit) {
        const t = parseInt(hit.headers.get('X-Stored-At') || '0', 10) || 0;
        const body = await hit.json();
        if (body && typeof body === 'object') cached = { t: t, payload: body };
      }
    } catch (e) { cached = null; }
  }

  if (cached && !fresh && now - cached.t < CACHE_TTL) {
    return jsonResponse(Object.assign({}, cached.payload, { cached: true }));
  }

  let items;
  let source;
  try {
    const r = await searchLive(q, cfg, opts);
    items = r.items;
    source = r.source;
  } catch (e) {
    if (cached && now - cached.t < STALE_TTL) {
      return jsonResponse(Object.assign({}, cached.payload, { cached: true, stale: true }));
    }
    return jsonResponse({ ok: false, error: '지금은 최저가를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요.' }, 502);
  }

  const payload = buildPayload(q, items, source, cfg);
  if (cache && key) {
    try {
      const stored = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=' + STALE_TTL,
          'X-Stored-At': String(now)
        }
      });
      await cache.put(key, stored);
    } catch (e) { /* 캐시 실패는 응답에 영향 없음 */ }
  }
  return jsonResponse(Object.assign({}, payload, { cached: false }));
}

export async function handleImg(url, opts) {
  const u = (url.searchParams.get('u') || '').trim();
  if (!u.startsWith('https://') || u.length > 600) return emptyResponse(404);
  let host = '';
  try { host = new URL(u).hostname.toLowerCase(); } catch (e) { return emptyResponse(404); }
  if (!IMAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return emptyResponse(404);

  const f = (opts && opts.fetchImpl) || fetch;
  const headers = {
    'User-Agent': UA,
    'Accept': 'image/*,*/*;q=0.8',
    'Referer': 'https://price.enuri.com/'
  };
  let ctype = '';
  let data = null;
  for (let attempt = 0; attempt < 2; attempt++) { // CDN 이 가끔 451(일시 제한)을 내서 한 번 더 시도한다
    data = null;
    try {
      const r = await f(u, { headers: headers, signal: timeoutSignal(4000) });
      ctype = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (r.status === 200 && ctype.startsWith('image/')) {
        const len = parseInt(r.headers.get('content-length') || '0', 10) || 0;
        if (len && len > MAX_IMAGE_BYTES) continue;
        const buf = await r.arrayBuffer();
        if (buf.byteLength > 0 && buf.byteLength <= MAX_IMAGE_BYTES) {
          data = buf;
          break;
        }
      }
    } catch (e) { data = null; }
  }
  if (!data) return emptyResponse(404);
  return new Response(data, {
    status: 200,
    headers: {
      'Content-Type': ctype,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ ok: false, error: 'GET 요청만 지원해요.' }, 405);
    }
    if (url.pathname === '/api/price' || url.pathname === '/api/price/') return handlePrice(url, env || {});
    if (url.pathname === '/api/img' || url.pathname === '/api/img/') return handleImg(url);
    if (url.pathname === '/api/hospitals' || url.pathname === '/api/hospitals/') return handleHospitals(url, env || {});
    if (url.pathname === '/api/load') return jsonResponse({ ok: true });
    if (url.pathname === '/' || url.pathname === '/health') {
      return jsonResponse({
        ok: true,
        service: 'pet-care-api',
        endpoints: ['/api/price?q=...', '/api/img?u=...', '/api/hospitals?q=... or ?lat=..&lon=..&wkg=5']
      });
    }
    return jsonResponse({ ok: false, error: 'Not Found' }, 404);
  }
};
