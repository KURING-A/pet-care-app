/**
 * config.js 브리지 단위 테스트 — API_BASE 분기(미니앱 상대경로 vs 앱/독립 웹 Worker 주소)
 *   node --test tests/config.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CONFIG_JS = fileURLToPath(new URL('../config.js', import.meta.url));
const SRC = readFileSync(CONFIG_JS, 'utf8');

function loadConfig({ apiBase, capacitor = false, serviceWorker = false } = {}) {
  const src = SRC.replace(/(apiBase\s*:\s*)(['"])[^'"]*\2/, `$1'${apiBase ?? ''}'`);
  const fetched = [];
  const registered = [];
  const loadHandlers = [];
  let observerCb = null;

  const ctx = {
    document: {
      documentElement: { nodeType: 1, tagName: 'HTML', querySelectorAll: () => [] },
      addEventListener: () => {}
    },
    navigator: {},
    location: { protocol: 'https:', hostname: 'localhost' },
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() {}
    },
    Request: class FakeRequest {
      constructor(url, init) { Object.assign(this, init || {}); this.url = String(url); }
    },
    crypto: {},
    console
  };
  ctx.window = ctx;
  ctx.fetch = (input) => {
    fetched.push(typeof input === 'string' ? input : input.url);
    return Promise.resolve({ ok: true });
  };
  ctx.addEventListener = (ev, fn) => { if (ev === 'load') loadHandlers.push(fn); };
  if (capacitor) {
    ctx.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
  }
  if (serviceWorker) {
    ctx.navigator.serviceWorker = {
      register: (url) => { registered.push(url); return Promise.resolve({}); }
    };
  }
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, fetched, registered, loadHandlers, getObserver: () => observerCb };
}

test('config.js — apiBase 가 있으면 상대경로 api/... fetch 를 Worker 주소로 이어 준다', async () => {
  const { ctx, fetched } = loadConfig({ apiBase: 'https://pet-care-api.test/' });
  assert.equal(ctx.PETCARE_API_BASE, 'https://pet-care-api.test'); // 끝 슬래시 제거
  await ctx.fetch('api/price?q=abc');
  await ctx.fetch('./api/img?u=x');
  await ctx.fetch('/api/load');
  await ctx.fetch('api/price?q=a&fresh=1');
  // 절대 주소는 건드리지 않는다
  await ctx.fetch('https://other.example/api/price?q=abc');
  await ctx.fetch('//cdn.example/api/x');
  // Request 객체도 이어 준다
  await ctx.fetch(new ctx.Request('api/price?q=req'));
  assert.deepEqual(fetched, [
    'https://pet-care-api.test/api/price?q=abc',
    'https://pet-care-api.test/api/img?u=x',
    'https://pet-care-api.test/api/load',
    'https://pet-care-api.test/api/price?q=a&fresh=1',
    'https://other.example/api/price?q=abc',
    '//cdn.example/api/x',
    'https://pet-care-api.test/api/price?q=req'
  ]);
});

test('config.js — <img src="api/img?..."> 를 붙는 순간 Worker 주소로 바꾼다', () => {
  const { getObserver } = loadConfig({ apiBase: 'https://pet-care-api.test' });
  const mo = getObserver();
  assert.ok(mo, 'MutationObserver 가 걸려 있어야 한다');

  const img = {
    nodeType: 1, tagName: 'IMG', attrs: { src: 'api/img?u=https%3A%2F%2Fimg.danuri.io%2Fa.jpg' },
    getAttribute(k) { return this.attrs[k] ?? null; },
    setAttribute(k, v) { this.attrs[k] = v; }
  };
  mo([{ type: 'attributes', target: img }]);
  assert.equal(img.attrs.src, 'https://pet-care-api.test/api/img?u=https%3A%2F%2Fimg.danuri.io%2Fa.jpg');
  // 두 번 지나가도 그대로 (무한 루프 없음)
  mo([{ type: 'attributes', target: img }]);
  assert.equal(img.attrs.src, 'https://pet-care-api.test/api/img?u=https%3A%2F%2Fimg.danuri.io%2Fa.jpg');

  // 추가된 노드 안의 img 도 고친다
  const child = { nodeType: 1, tagName: 'IMG', attrs: { src: './api/img?u=b' }, getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; } };
  const div = { nodeType: 1, tagName: 'DIV', querySelectorAll: () => [child] };
  mo([{ type: 'childList', addedNodes: [div] }]);
  assert.equal(child.attrs.src, 'https://pet-care-api.test/api/img?u=b');
});

test('config.js — apiBase 가 비어 있으면 미니앱 모드: 아무것도 바꾸지 않는다', async () => {
  const { ctx, fetched, getObserver } = loadConfig({ apiBase: '' });
  assert.equal(ctx.PETCARE_API_BASE, '');
  assert.equal(getObserver(), null);
  await ctx.fetch('api/price?q=abc');
  assert.deepEqual(fetched, ['api/price?q=abc']);
});

test('config.js — 서비스 워커는 독립 웹에서만 등록, Capacitor 앱에서는 등록하지 않는다', () => {
  const web = loadConfig({ apiBase: 'https://pet-care-api.test', serviceWorker: true });
  assert.equal(web.registered.length, 0);
  web.loadHandlers.forEach((fn) => fn());
  assert.deepEqual(web.registered, ['./sw.js']);

  const native = loadConfig({ apiBase: 'https://pet-care-api.test', serviceWorker: true, capacitor: true });
  native.loadHandlers.forEach((fn) => fn());
  assert.deepEqual(native.registered, []);
});
