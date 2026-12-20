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
 *   GET /api/load                         헬스 체크 { ok: true }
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
    if (url.pathname === '/api/load') return jsonResponse({ ok: true });
    if (url.pathname === '/' || url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'pet-care-api', endpoints: ['/api/price?q=...', '/api/img?u=...'] });
    }
    return jsonResponse({ ok: false, error: 'Not Found' }, 404);
  }
};
