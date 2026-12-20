/**
 * worker/worker.js 단위 테스트 — Node 22 내장 test runner (외부 의존성 0)
 *   node --test tests/worker.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker, {
  parseEnuriItems, mapEnuriItems, buildPayload, coupangSearchUrl, configFromEnv,
  coupangApiSearch, handlePrice, handleImg, enuriSearch
} from '../worker/worker.js';

/* ---------- 테스트용 에누리 검색 페이지(Next.js __next_f) 만들기 ---------- */
const RAW_ITEMS = [
  {
    type: 'model', name: '로얄캐닌  미니 인도어  1.5kg', link: '/product/123', mallCount: 12,
    deliveryInfo: '무료배송', thumbnail: { imageUrl: 'https://img.danuri.io/a.jpg' },
    priceInfo: { price: '29800' }
  },
  { // 품절 → 제외
    type: 'model', name: '품절 상품', link: '/product/999', mallCount: 3, isSoldOut: true,
    priceInfo: { price: 1000 }
  },
  {
    type: 'normal', name: '  강아지   배변패드 100매 ', link: 'https://www.enuri.com/x/1',
    deliveryInfo: '', thumbnail: { imageUrl: 'http://insecure.example/a.jpg' },
    priceInfo: { price: 12900, mallName: ' 쿠팡 ' }
  },
  { // 광고 → 제외
    type: 'ad', name: '광고 상품', link: '/product/ad', priceInfo: { price: 100 }
  },
  { // 같은 링크 중복 → 제외
    type: 'normal', name: '중복 상품', link: 'https://www.enuri.com/x/1', priceInfo: { price: 12000 }
  },
  { // 가격 0 → 제외
    type: 'normal', name: '가격 없음', link: 'https://www.enuri.com/x/2', priceInfo: { price: 0 }
  },
  { // 이름 없음 → 제외
    type: 'normal', name: '   ', link: 'https://www.enuri.com/x/3', priceInfo: { price: 5000 }
  },
  { // 판매처 이름 빈 값 → '판매처'
    type: 'normal', name: '덴탈껌 10개', link: 'https://www.enuri.com/x/4',
    thumbnail: { imageUrl: 'https://photo3.enuri.info/b.png' },
    priceInfo: { price: 5500, mallName: '  ' }
  }
];

function makeEnuriHtml(items = RAW_ITEMS) {
  const payload = JSON.stringify({
    props: { pageProps: { initProductList: { total: items.length, items: items } } }
  });
  // 실제 페이지처럼 여러 조각으로 나눠 self.__next_f.push([1,"..."]) 에 싣는다
  const cut = Math.floor(payload.length / 2);
  const parts = [payload.slice(0, cut), payload.slice(cut)];
  const pushes = parts.map((p) => 'self.__next_f.push([1,' + JSON.stringify(p) + '])').join('\n');
  return '<!doctype html><html><body><script>' + pushes + '</script></body></html>';
}

function withMockGlobals({ fetchImpl, cacheStore }, fn) {
  const origFetch = globalThis.fetch;
  const hadCaches = Object.prototype.hasOwnProperty.call(globalThis, 'caches');
  const origCaches = globalThis.caches;
  if (fetchImpl) globalThis.fetch = fetchImpl;
  if (cacheStore) globalThis.caches = { default: cacheStore };
  else if (hadCaches) delete globalThis.caches;
  const restore = () => {
    globalThis.fetch = origFetch;
    if (hadCaches) globalThis.caches = origCaches; else delete globalThis.caches;
  };
  return Promise.resolve().then(fn).finally(restore);
}

/* ------------------------------------------------------------------ */
test('parseEnuriItems — __next_f 조각에서 initProductList.items 를 꺼낸다', () => {
  const items = parseEnuriItems(makeEnuriHtml());
  assert.equal(items.length, RAW_ITEMS.length);
  assert.equal(items[0].name, RAW_ITEMS[0].name);
  // initProductList 가 없거나 깨진 페이지는 빈 배열
  assert.deepEqual(parseEnuriItems('<html>no data</html>'), []);
  assert.deepEqual(parseEnuriItems('self.__next_f.push([1,"not-json"])'), []);
  assert.deepEqual(parseEnuriItems(''), []);
});

test('mapEnuriItems — 품절·광고·중복·가격0·이름없음 제외, 정렬·판매처·이미지 규칙', () => {
  const out = mapEnuriItems(parseEnuriItems(makeEnuriHtml()));
  assert.equal(out.length, 3);
  // 가격 오름차순: 5500 → 12900 → 29800
  assert.deepEqual(out.map((x) => x.price), [5500, 12900, 29800]);

  // 덴탈껌: 판매처 빈 값 → '판매처', 이미지 https 유지, img 는 상대경로 프록시
  assert.equal(out[0].name, '덴탈껌 10개');
  assert.equal(out[0].seller, '판매처');
  assert.equal(out[0].mall_count, 1);
  assert.equal(out[0].kind, 'normal');
  assert.equal(out[0].image, 'https://photo3.enuri.info/b.png');
  assert.equal(out[0].img, 'api/img?u=' + encodeURIComponent('https://photo3.enuri.info/b.png'));

  // 배변패드: 공백 정리, mallName trim, http 이미지는 빈 값
  assert.equal(out[1].name, '강아지 배변패드 100매');
  assert.equal(out[1].seller, '쿠팡');
  assert.equal(out[1].image, '');
  assert.equal(out[1].img, '');

  // 모델: '12곳 비교', 상대 링크 → 에누리 절대 주소
  assert.equal(out[2].name, '로얄캐닌 미니 인도어 1.5kg');
  assert.equal(out[2].seller, '12곳 비교');
  assert.equal(out[2].mall_count, 12);
  assert.equal(out[2].link, 'https://price.enuri.com/product/123');
  assert.equal(out[2].kind, 'model');
  assert.equal(out[2].delivery, '무료배송');
});

test('coupangSearchUrl — lptag=AF2801633 이 붙는다', () => {
  const url = coupangSearchUrl('강아지 배변패드 100매', 'AF2801633');
  assert.ok(url.startsWith('https://www.coupang.com/np/search?'));
  assert.ok(url.includes('q=' + encodeURIComponent('강아지 배변패드 100매')));
  assert.ok(url.includes('lptag=AF2801633'));
  const sorted = coupangSearchUrl('덴탈껌', 'AF2801633', true);
  assert.ok(sorted.startsWith('https://www.coupang.com/np/search?sorter=salePriceAsc&q='));
  // 파트너스 ID 가 없으면 lptag 없음
  assert.ok(!coupangSearchUrl('덴탈껌', '').includes('lptag'));
});

test('buildPayload — rank·price_text·coupang_url·links 구조가 app.py 와 같다', () => {
  const cfg = configFromEnv({});
  assert.equal(cfg.coupang_af_id, 'AF2801633');
  const items = mapEnuriItems(parseEnuriItems(makeEnuriHtml()));
  const p = buildPayload('강아지 배변패드 100매', items, '에누리 가격비교', cfg, Date.UTC(2026, 11, 20, 6, 30, 5));
  assert.equal(p.ok, true);
  assert.equal(p.q, '강아지 배변패드 100매');
  assert.equal(p.source, '에누리 가격비교');
  assert.equal(p.count, 3);
  assert.equal(p.fetched_at, '2026-12-20 15:30:05'); // KST
  assert.equal(p.partner, true);
  assert.equal(p.items[0].rank, 1);
  assert.equal(p.items[1].price_text, '12,900원');
  assert.equal(p.items[2].price_text, '29,800원');
  assert.ok(p.items[2].coupang_url.includes('lptag=AF2801633'));
  assert.ok(p.source_url.startsWith('https://price.enuri.com/search?keyword='));
  assert.ok(p.links.naver.startsWith('https://search.shopping.naver.com/search/all?sort=price_asc&query='));
  assert.ok(p.links.coupang.startsWith('https://www.coupang.com/np/search?sorter=salePriceAsc&q='));
  assert.ok(p.links.coupang.includes('lptag=AF2801633'));
  assert.ok(p.links.danawa.startsWith('https://search.danawa.com/dsearch.php?sort=price_asc&query='));
  // 쿠팡 소스일 때 source_url 은 쿠팡 가격순
  const pc = buildPayload('덴탈껌', items, '쿠팡', cfg);
  assert.ok(pc.source_url.startsWith('https://www.coupang.com/np/search?sorter=salePriceAsc'));
});

test('GET /api/price — 에누리 검색을 포팅해 JSON + CORS 로 돌려준다', async () => {
  const calls = [];
  const mockFetch = async (input) => {
    calls.push(String(input));
    return new Response(makeEnuriHtml(), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  };
  await withMockGlobals({ fetchImpl: mockFetch }, async () => {
    const req = new Request('https://pet-care-api.auto-collage.workers.dev/api/price?q=' + encodeURIComponent('강아지 배변패드 100매'));
    const res = await worker.fetch(req, {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.source, '에누리 가격비교');
    assert.equal(body.count, 3);
    assert.equal(body.cached, false);
    assert.equal(body.items[0].rank, 1);
    assert.equal(body.items[0].price_text, '5,500원');
    assert.ok(calls[0].startsWith('https://price.enuri.com/search?keyword='));
    assert.equal(new URL(calls[0]).searchParams.get('keyword'), '강아지 배변패드 100매');
  });
});

test('GET /api/price — 검색어 없음 400 · OPTIONS 204 · 잘못된 경로 404 · 405', async () => {
  const res400 = await worker.fetch(new Request('https://w.test/api/price?q=%20%20'), {});
  assert.equal(res400.status, 400);
  assert.equal(res400.headers.get('access-control-allow-origin'), '*');
  assert.equal((await res400.json()).ok, false);

  const opt = await worker.fetch(new Request('https://w.test/api/price?q=a', { method: 'OPTIONS' }), {});
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');

  const post = await worker.fetch(new Request('https://w.test/api/price?q=a', { method: 'POST' }), {});
  assert.equal(post.status, 405);

  const nf = await worker.fetch(new Request('https://w.test/nope'), {});
  assert.equal(nf.status, 404);

  const load = await worker.fetch(new Request('https://w.test/api/load'), {});
  assert.equal(load.status, 200);
  assert.deepEqual(await load.json(), { ok: true });
});

test('GET /api/price — upstream 실패 시 502 + 안내 문구', async () => {
  const mockFetch = async () => new Response('bad gateway', { status: 500 });
  await withMockGlobals({ fetchImpl: mockFetch }, async () => {
    const res = await worker.fetch(new Request('https://w.test/api/price?q=' + encodeURIComponent('사료')), {});
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, '지금은 최저가를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요.');
  });
});

test('GET /api/price — Cache API 5분 캐시 · fresh=1 우회 · 실패 시 하루 안 옛 결과(stale)', async () => {
  const store = new Map();
  const cacheStore = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    }
  };
  let upstreamCalls = 0;
  let mode = 'ok';
  const mockFetch = async () => {
    upstreamCalls++;
    if (mode === 'fail') return new Response('down', { status: 503 });
    return new Response(makeEnuriHtml(), { status: 200, headers: { 'Content-Type': 'text/html' } });
  };

  await withMockGlobals({ fetchImpl: mockFetch, cacheStore }, async () => {
    const u = 'https://w.test/api/price?q=' + encodeURIComponent('사료');
    const r1 = await worker.fetch(new Request(u), {});
    assert.equal((await r1.json()).cached, false);
    assert.equal(upstreamCalls, 1);

    // 5분 안 같은 검색어 → 캐시 반환 (upstream 재호출 없음)
    const r2 = await worker.fetch(new Request(u), {});
    const b2 = await r2.json();
    assert.equal(b2.cached, true);
    assert.equal(b2.stale, undefined);
    assert.equal(upstreamCalls, 1);

    // fresh=1 → upstream 재호출
    const r3 = await worker.fetch(new Request(u + '&fresh=1'), {});
    assert.equal((await r3.json()).cached, false);
    assert.equal(upstreamCalls, 2);

    // upstream 실패 + fresh=1 → 하루 안의 옛 결과를 stale 로
    mode = 'fail';
    const r4 = await worker.fetch(new Request(u + '&fresh=1'), {});
    assert.equal(r4.status, 200);
    const b4 = await r4.json();
    assert.equal(b4.cached, true);
    assert.equal(b4.stale, true);
    assert.equal(b4.count, 3);
  });
});

test('GET /api/img — 허용 호스트만 프록시, 나머지 404, Referer·캐시 헤더', async () => {
  const seen = [];
  const mockFetch = async (u, init) => {
    seen.push({ u, init });
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200, headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '4' }
    });
  };
  await withMockGlobals({ fetchImpl: mockFetch }, async () => {
    const good = 'https://img.danuri.io/a.jpg';
    const res = await worker.fetch(new Request('https://w.test/api/img?u=' + encodeURIComponent(good)), {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=86400');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].init.headers.Referer, 'https://price.enuri.com/');

    // https 아니거나 허용 밖 호스트 → 404, upstream 호출 없음
    for (const bad of ['http://img.danuri.io/a.jpg', 'https://evil.example/a.jpg', 'https://danuri.io.evil.com/a.jpg']) {
      const r = await worker.fetch(new Request('https://w.test/api/img?u=' + encodeURIComponent(bad)), {});
      assert.equal(r.status, 404);
    }
    assert.equal(seen.length, 1);
  });

  // 이미지가 아닌 응답(content-type) → 404
  const htmlFetch = async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  await withMockGlobals({ fetchImpl: htmlFetch }, async () => {
    const r = await worker.fetch(new Request('https://w.test/api/img?u=' + encodeURIComponent('https://img.danuri.io/x.jpg')), {});
    assert.equal(r.status, 404);
  });
});

test('handleImg — 400KB 초과 이미지는 404', async () => {
  const big = new Uint8Array(400001);
  const bigFetch = async () => new Response(big, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
  const res = await handleImg(new URL('https://w.test/api/img?u=' + encodeURIComponent('https://img.danuri.io/big.jpg')), { fetchImpl: bigFetch });
  assert.equal(res.status, 404);
});

test('(선택) 쿠팡 Open API — 키가 있으면 HMAC 서명으로 쿠팡을 먼저 조회하고 실패하면 에누리로', async () => {
  const calls = [];
  const mockFetch = async (u, init) => {
    calls.push({ u, init });
    if (String(u).startsWith('https://api-gateway.coupang.com')) {
      return new Response(JSON.stringify({
        data: {
          productData: [
            { productName: ' 쿠팡  덴탈껌 ', productPrice: '8900', productUrl: 'https://link.coupang.com/a/1', productImage: 'https://coupangcdn.com/a.jpg' },
            { productName: '가격 없음', productPrice: 0, productUrl: 'https://link.coupang.com/a/2' }
          ]
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(makeEnuriHtml(), { status: 200, headers: { 'Content-Type': 'text/html' } });
  };
  const env = { COUPANG_ACCESS_KEY: 'AK', COUPANG_SECRET_KEY: 'SK' };
  await withMockGlobals({ fetchImpl: mockFetch }, async () => {
    const res = await worker.fetch(new Request('https://w.test/api/price?q=' + encodeURIComponent('덴탈껌')), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, '쿠팡');
    assert.equal(body.count, 1);
    assert.equal(body.items[0].name, '쿠팡 덴탈껌');
    assert.equal(body.items[0].price_text, '8,900원');

    const call = calls[0];
    assert.ok(call.u.startsWith('https://api-gateway.coupang.com/v2/providers/affiliate_open_api/apis/openapi/v1/products/search?keyword='));
    assert.ok(call.u.endsWith('&limit=15'));
    const auth = call.init.headers.Authorization;
    const m = /^CEA algorithm=HmacSHA256, access-key=AK, signed-date=(\d{6}T\d{6}Z), signature=([0-9a-f]{64})$/.exec(auth);
    assert.ok(m, 'Authorization 형식: ' + auth);
    const queryString = call.u.slice(call.u.indexOf('?') + 1);
    const expected = createHmac('sha256', 'SK')
      .update(m[1] + 'GET' + '/v2/providers/affiliate_open_api/apis/openapi/v1/products/search?' + queryString)
      .digest('hex');
    assert.equal(m[2], expected);
  });

  // 쿠팡 API 실패 → 에누리로 폴백
  const failCoupang = async (u) => {
    if (String(u).startsWith('https://api-gateway.coupang.com')) return new Response('err', { status: 500 });
    return new Response(makeEnuriHtml(), { status: 200, headers: { 'Content-Type': 'text/html' } });
  };
  await withMockGlobals({ fetchImpl: failCoupang }, async () => {
    const res = await worker.fetch(new Request('https://w.test/api/price?q=' + encodeURIComponent('덴탈껌')), env);
    const body = await res.json();
    assert.equal(body.source, '에누리 가격비교');
    assert.equal(body.count, 3);
  });

  // 키가 없으면 쿠팡 API 를 부르지 않는다
  const cfg = configFromEnv({});
  assert.equal(await coupangApiSearch('덴탈껌', cfg, { fetchImpl: async () => { throw new Error('불리면 안 됨'); } }), null);
});

test('enuriSearch — HTTP 오류는 던진다', async () => {
  await assert.rejects(() => enuriSearch('사료', { fetchImpl: async () => new Response('x', { status: 403 }) }), /enuri HTTP 403/);
});
