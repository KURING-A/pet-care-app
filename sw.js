/* 강아지 병원비·사료·최저가 서비스 워커 — 페이지(HTML)는 network-first, 정적 자산은 캐시 폴백.
   · 페이지/HTML 요청은 항상 네트워크를 먼저 확인한다(cache: 'no-store').
     새 배포가 있으면 서비스 워커가 구버전 HTML 을 붙잡지 않고 즉시 최신 화면을 보여준다.
     네트워크가 안 될 때(오프라인)만 마지막으로 받아 둔 앱 셸(index)로 폴백한다.
   · 아이콘·config.js·manifest.json 같은 정적 자산은 캐시를 먼저 주고 뒤에서 새 버전으로 갱신한다(stale-while-revalidate).
   · 최저가 검색 결과는 캐시하지 않는다: API 는 다른 출처(Cloudflare Worker)라 이 핸들러가 가로채지 않는다.
   · 외부 출처 요청은 건드리지 않는다.
   · 캐시 버전은 VERSION 하나로 관리하고 활성화할 때 이전 pc-shell-* 캐시를 지운다. */
const VERSION = 'pc-shell-v1.3.0';
const SHELL = [
  './', './index.html', './config.js', './manifest.json',
  './icons/icon-192.png', './icons/icon-512.png',
  './icons/icon-maskable-512.png', './icons/apple-touch-icon-180.png'
];
const SHELL_SET = new Set(SHELL.map(u => new URL(u, self.location.href).href));
const INDEX_URL = new URL('./index.html', self.location.href).href;
const ROOT_URL = new URL('./', self.location.href).href;

/* 리다이렉트를 거친 응답은 브라우저가 페이지 이동(navigation)에 그대로 쓸 수 없다(ERR_FAILED).
   본문을 다시 읽어 '리다이렉트됨' 표시가 없는 새 응답으로 바꿔 준다. */
async function withoutRedirect(res) {
  if (!res || !res.redirected) return res;
  try {
    const body = await res.blob();
    const status = (res.status === 200 || res.status === 304) ? res.status : 200;
    return new Response(body, { status: status, statusText: res.statusText || 'OK', headers: res.headers });
  } catch (e) {
    return res;
  }
}

/* '/index.html' 나 '.../x.html' 로 끝나는 주소는 확장자 없는 주소로 바꾼다. */
function prettyUrl(u) {
  if (/\/$/.test(u.pathname)) return null;
  if (/\/index\.html$/.test(u.pathname)) return u.origin + u.pathname.slice(0, -'index.html'.length) + u.search;
  if (/\.html$/.test(u.pathname)) return u.origin + u.pathname.slice(0, -'.html'.length) + u.search;
  return null;
}

/* 페이지(HTML) 요청인가 — 페이지 이동이거나, 주소가 '/' 또는 '.html' 로 끝나는 경우 */
function isPageRequest(req, url) {
  if (req.mode === 'navigate') return true;
  if (req.destination === 'document') return true;
  return /\/$/.test(url.pathname) || /\.html$/i.test(url.pathname);
}

async function networkFirstPage(url) {
  const cache = await caches.open(VERSION);
  /* 앱 셸(루트·index.html) 요청인지 — 가이드·약관 페이지는 따로 캐시한다 */
  const isAppShell = /\/$/.test(url.pathname) || /\/index\.html$/.test(url.pathname);
  try {
    const pretty = prettyUrl(url) || url.href;
    const res = await fetch(pretty, {
      credentials: 'same-origin', redirect: 'follow', cache: 'no-store'
    });
    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '0'));
    const clean = await withoutRedirect(res.clone());
    /* 오프라인 폴백용으로 최신 HTML 을 캐시에 갱신해 둔다 (앱 셸과 가이드 페이지를 섞지 않는다) */
    if (isAppShell) {
      cache.put(INDEX_URL, clean.clone()).catch(() => {});
      cache.put(ROOT_URL, clean.clone()).catch(() => {});
    } else {
      cache.put(url.href, clean.clone()).catch(() => {});
    }
    return clean;
  } catch (e) {
    if (!isAppShell) {
      const own = await cache.match(url.href, { ignoreSearch: true });
      return own || Response.error();
    }
    const hit = await cache.match(INDEX_URL, { ignoreSearch: true })
      || await caches.match(INDEX_URL, { ignoreSearch: true });
    return hit || Response.error();
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(VERSION)
      .then(cache => cache.addAll(SHELL.map(u => new Request(new URL(u, self.location.href).href, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.indexOf('pc-shell-') === 0 && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  /* 외부 출처(Worker API·상품 링크) 요청은 가로채지 않는다 */
  if (url.origin !== self.location.origin) return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  /* 1) 페이지/HTML 요청: 네트워크 우선(no-store) → 실패(오프라인) 시 캐시한 앱 셸로 폴백 */
  if (isPageRequest(req, url)) {
    event.respondWith(networkFirstPage(url));
    return;
  }

  /* 2) 정적 앱 셸 자산: 캐시를 먼저 주고(있으면) 뒤에서 네트워크로 갱신(stale-while-revalidate) */
  if (SHELL_SET.has(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const hit = await cache.match(req, { ignoreSearch: true });
      const net = fetch(req).then(resp => {
        if (resp && resp.ok) cache.put(req, resp.clone()).catch(() => {});
        return resp;
      });
      if (hit) {
        net.catch(() => {});
        return hit;
      }
      try { return await net; } catch (e) { return Response.error(); }
    })());
    return;
  }

  /* 3) 그 밖의 같은 출처 요청은 캐시하지 않는다 */
});
