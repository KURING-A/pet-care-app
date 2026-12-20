/* 강아지 병원비·사료·최저가 — API 주소 설정 + 앱/독립 웹 브리지
 *
 *  · 미니앱(Flask, work/pet-care-hub)에는 이 파일을 넣지 않는다.
 *    → index.html 이 상대경로 `api/price`, `api/img` 를 그대로 쓴다.
 *  · 앱(Capacitor Android) / 독립 웹(GitHub Pages) 빌드에서만 tools/build_www.py 가
 *    www/index.html 에 이 파일을 붙이고, 아래 apiBase 에 Cloudflare Worker 주소를 넣는다.
 *  · apiBase 가 비어 있으면 아무것도 바꾸지 않는다(상대경로 유지 = 미니앱).
 *  · apiBase 가 있으면 페이지 안의 상대경로 `api/...` 요청(fetch·img)을
 *    `<API_BASE>/api/...` 로 이어 준다. index.html 은 한 글자도 고치지 않는다.
 *  · 독립 웹(https, Capacitor 앱 아님)에서는 서비스 워커(sw.js)를 등록한다.
 *
 * Cloudflare Worker 배포 주소는 worker/wrangler.toml 의 name(= pet-care-api)과
 * 계정의 workers.dev 서브도메인(auto-collage)을 합친 것이다. 다른 주소로 배포했다면
 * apiBase 한 줄만 바꾸거나 빌드할 때 `--api-base <주소>` 로 덮어쓴다.
 */
window.PETCARE_CONFIG = {
  apiBase: 'https://pet-care-api.auto-collage.workers.dev'
};

(function () {
  'use strict';

  var CFG = window.PETCARE_CONFIG || {};
  var API_BASE = String(CFG.apiBase || '').trim().replace(/\/+$/, '');
  window.PETCARE_API_BASE = API_BASE;
  if (!API_BASE) return; // 상대경로 그대로 — 미니앱(Flask) 또는 로컬 테스트

  /* 'api/price?q=..' · './api/img?u=..' · '/api/load' → API_BASE + '/api/...'
     이미 절대 주소(http://, https://, //)인 요청은 건드리지 않는다. */
  var API_PATH = /^(?:\.\/|\/)?api\/(.+)$/;

  function toApiBase(raw) {
    if (typeof raw !== 'string') return null;
    var trimmed = raw.trim();
    if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(trimmed)) return null;
    var m = trimmed.match(API_PATH);
    if (!m) return null;
    return API_BASE + '/api/' + m[1];
  }

  /* 1) fetch('api/price?...') → fetch(API_BASE + '/api/price?...') */
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      try {
        var target = null;
        if (typeof input === 'string') target = toApiBase(input);
        else if (input && typeof input.url === 'string') target = toApiBase(input.url);
        if (target) {
          if (typeof Request !== 'undefined' && input instanceof Request) {
            return origFetch(new Request(target, input), init);
          }
          return origFetch(target, init);
        }
      } catch (e) { /* 아래 원래 요청으로 넘긴다 */ }
      return origFetch(input, init);
    };
  }

  /* 2) <img src="api/img?u=..."> → <img src="API_BASE/api/img?u=...">
     index.html 은 서버가 준 it.img('api/img?u=...')를 그대로 img.src 에 넣으므로
     DOM 에 붙는 순간 src 속성을 바꿔 준다. */
  function fixImg(img) {
    if (!img || img.tagName !== 'IMG') return;
    var src = img.getAttribute('src');
    if (!src) return;
    var mapped = toApiBase(src);
    if (mapped) img.setAttribute('src', mapped);
  }

  function fixTree(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'IMG') fixImg(node);
    if (node.querySelectorAll) {
      var imgs = node.querySelectorAll('img[src]');
      for (var i = 0; i < imgs.length; i++) fixImg(imgs[i]);
    }
  }

  function startObserver() {
    if (typeof MutationObserver === 'undefined' || !document.documentElement) return;
    fixTree(document.documentElement);
    var mo = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var mu = muts[i];
        if (mu.type === 'attributes') { fixImg(mu.target); continue; }
        for (var j = 0; j < mu.addedNodes.length; j++) fixTree(mu.addedNodes[j]);
      }
    });
    mo.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['src']
    });
  }

  if (document.documentElement) startObserver();
  else document.addEventListener('DOMContentLoaded', startObserver);

  /* 3) 독립 웹(https, Capacitor 앱 아님)에서만 서비스 워커 등록 — 오프라인 앱 셸 */
  function isNativeApp() {
    try {
      if (window.Capacitor) {
        if (typeof window.Capacitor.isNativePlatform === 'function') {
          return !!window.Capacitor.isNativePlatform();
        }
        if (typeof window.Capacitor.getPlatform === 'function') {
          return window.Capacitor.getPlatform() !== 'web';
        }
        return true; // Capacitor 객체가 주입돼 있으면 네이티브 껍데기로 본다
      }
    } catch (e) { /* 아래 protocol 검사로 */ }
    return /^(capacitor|ionic):$/i.test(location.protocol);
  }

  if (!isNativeApp() && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    });
  }
})();
