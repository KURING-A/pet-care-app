/**
 * 주변 동물병원(/api/hospitals) 단위 테스트 — Node 22 내장 test runner
 *   node --test tests/hospitals.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  haversineM, parseRegion, findNearbyHospitals, handleHospitals
} from '../worker/worker.js';
import { HOSPITALS, HOSP_DATA_DATE } from '../worker/hospitals-data.js';

/* ---------- 테스트용 Cache API (Map 기반) ---------- */
function makeCache() {
  const m = new Map();
  return {
    store: m,
    async match(req) {
      const e = m.get(req.url);
      if (!e) return null;
      return new Response(JSON.stringify(e.body), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Stored-At': String(e.t) }
      });
    },
    async put(req, res) {
      const body = await res.json();
      const t = parseInt(res.headers.get('X-Stored-At') || '0', 10) || 0;
      m.set(req.url, { body: body, t: t });
    }
  };
}

/* ---------- 테스트용 fetch ---------- */
function makeFetch(calls, overrides) {
  const o = overrides || {};
  return async (input, init) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    calls.push(u.toString());
    if (u.hostname === 'nominatim.openstreetmap.org') {
      if (u.pathname === '/search') {
        if (o.geocode === null) return new Response('[]', { status: 200 });
        const g = o.geocode || { lat: '37.2400617', lon: '127.0331544', display_name: '곡반정동, 권선구, 수원시, 경기도, 16670, 대한민국' };
        return new Response(JSON.stringify([g]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/reverse') {
        if (o.reverse === null) return new Response('{}', { status: 200 });
        const r = o.reverse || { display_name: '21-13, 곡선로50번길, 곡반정동, 권선구, 수원시, 경기도, 16671, 대한민국' };
        return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    if (u.hostname === 'animalclinicfee.or.kr') {
      if (o.acf === null) return new Response('[]', { status: 200 });
      if (u.pathname.endsWith('/searchPrice.json')) {
        const sg = u.searchParams.get('sidoCd') === '41' ? '수원시' : '강남구';
        const rows = [{ ADDR2_NM: sg, AVG_PRICE: 9991, MID_PRICE: 10000, MIN_PRICE: 5000, MAX_PRICE: 26000 }];
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname.endsWith('/searchTotalPrice.json')) {
        const rows = [{ SIDO_CD: '99', AVG_PRICE: 9873 }, { SIDO_CD: '41', AVG_PRICE: 9488, MID_PRICE: 9000, MIN_PRICE: 1000, MAX_PRICE: 50000 }];
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response('not found', { status: 404 });
  };
}

const URL_BASE = 'https://pet-care-api.test/api/hospitals';

/* ------------------------------------------------------------------ */
test('parseRegion — 큰→작은 주소와 Nominatim 작은→큰 표기를 모두 읽는다', () => {
  assert.deepEqual(parseRegion('경기도 수원시 권선구 곡선로 37'), { code: '41', name: '경기도', sigungu: '수원시' });
  assert.deepEqual(parseRegion('곡반정동, 권선구, 수원시, 경기도, 16670, 대한민국'), { code: '41', name: '경기도', sigungu: '수원시' });
  assert.deepEqual(parseRegion('서교동, 마포구, 서울특별시'), { code: '11', name: '서울특별시', sigungu: '마포구' });
  assert.deepEqual(parseRegion('경기 수원시 영통구 덕영대로 1400'), { code: '41', name: '경기도', sigungu: '수원시' });
  assert.deepEqual(parseRegion('세종특별자치시 한솔동'), { code: '36', name: '세종특별자치시', sigungu: '세종특별자치시' });
  assert.deepEqual(parseRegion('부산 해운대구 우동'), { code: '26', name: '부산광역시', sigungu: '해운대구' });
  assert.deepEqual(parseRegion(''), { code: '', name: '', sigungu: '' });
});

test('haversineM — 서울역~강남역 직선거리와 거의 같다', () => {
  const d = haversineM(37.5547, 126.9707, 37.4979, 127.0276);
  assert.ok(d > 8000 && d < 9500, 'distance ' + d);
});

test('hospitals-data — 행정안전부 스냅샷이 실려 있다', () => {
  assert.ok(Array.isArray(HOSPITALS));
  assert.ok(HOSPITALS.length > 4000, 'rows ' + HOSPITALS.length);
  assert.match(HOSP_DATA_DATE, /^\d{4}-\d{2}-\d{2}$/);
  for (const h of HOSPITALS.slice(0, 20)) {
    assert.equal(h.length, 6);
    assert.equal(typeof h[0], 'string');
    assert.ok(Number.isFinite(h[1]) && Number.isFinite(h[2]));
  }
});

test('findNearbyHospitals — 수원시 권선구 곡반정동 좌표에서 가까운 순으로 돌려준다', () => {
  const list = findNearbyHospitals(37.2380, 127.0302, 10);
  assert.ok(list.length >= 5 && list.length <= 10);
  let prev = -1;
  for (const [d] of list) { assert.ok(d >= prev); prev = d; }
  assert.ok(list[0][0] < 400, 'nearest ' + list[0][0]);
  const names = list.map((x) => x[1][0]);
  assert.ok(names.some((n) => n.includes('튼튼동물병원')), names.join(', '));
  assert.ok(list.every((x) => x[1][3].includes('수원시') || x[1][3].includes('영통구')));
});

test('handleHospitals — 검색어(q) 조회: 지오코딩 + 병원 목록 + 시·군·구 공시 진료비', async () => {
  const calls = [];
  const cache = makeCache();
  const url = new URL(URL_BASE + '?q=' + encodeURIComponent('수원시 권선구 곡반정동') + '&wkg=5');
  const res = await handleHospitals(url, {}, { fetchImpl: makeFetch(calls), cache });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.query, '수원시 권선구 곡반정동');
  assert.equal(body.resolved.sido_code, '41');
  assert.equal(body.resolved.sigungu, '수원시');
  assert.equal(body.resolved.label, '경기도 수원시');
  assert.ok(body.count >= 5 && body.count <= 10);
  const h = body.hospitals[0];
  assert.ok(h.name.length > 0);
  assert.ok(h.address.includes('수원시'));
  assert.ok(h.distance_m >= 0 && h.kakao_dir_url.startsWith('https://map.kakao.com/link/to/'));
  assert.ok(h.kakao_url.startsWith('https://map.kakao.com/?q='));
  assert.ok(h.google_dir_url.includes('destination='));
  assert.deepEqual(h.reviews, []);
  assert.equal(h.rating, null);
  assert.equal(h.open.state, 'unknown');
  assert.ok(h.phone_link.startsWith('tel:') || h.phone === '');
  assert.ok(body.fees);
  assert.equal(body.fees.scope, '시·군·구 공시 평균');
  assert.equal(body.fees.region, '경기도 수원시');
  assert.equal(body.fees.items.length, 19);
  assert.equal(body.fees.items[0].avg, 9991);
  assert.equal(body.fees.items[0].basis, 'sigungu');
  assert.equal(body.fees.weight_kg, 5);
  assert.match(body.source, /행정안전부/);
  // Nominatim 검색 1회 + 공시 19종(시군구에서 모두 찾아 시도 폴백 없음)
  assert.equal(calls.filter((c) => c.includes('nominatim')).length, 1);
  assert.equal(calls.filter((c) => c.includes('searchPrice.json')).length, 19);
  assert.equal(calls.filter((c) => c.includes('searchTotalPrice.json')).length, 0);

  // 두 번째 호출은 캐시에서 (외부 요청 0)
  const n = calls.length;
  const res2 = await handleHospitals(url, {}, { fetchImpl: makeFetch(calls), cache });
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(calls.length, n);
  assert.equal(body2.count, body.count);
});

test('handleHospitals — 내 위치(lat/lon): 역지오코딩 + 시군구 판정', async () => {
  const calls = [];
  const cache = makeCache();
  const url = new URL(URL_BASE + '?lat=37.2380&lon=127.0302&wkg=10');
  const res = await handleHospitals(url, {}, { fetchImpl: makeFetch(calls), cache });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.query, '경기도 수원시 권선구 곡반정동');
  assert.equal(body.resolved.sido_code, '41');
  assert.equal(body.resolved.sigungu, '수원시');
  assert.equal(body.fees.weight_kg, 10);
  assert.ok(body.count >= 5);
  assert.equal(calls.filter((c) => c.includes('/reverse')).length, 1);
});

test('handleHospitals — 인자 없음 400, 지오코딩 실패 시 병원 주소 중심으로 폴백, 완전 실패 502', async () => {
  const cache = makeCache();
  const bad = await handleHospitals(new URL(URL_BASE), {}, { fetchImpl: makeFetch([]), cache });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).ok, false);

  // 지오코딩은 빈 결과 → 병원 주소에서 '수원시 권선구' 병원들의 중심을 찾아 목록을 낸다
  const calls = [];
  const url = new URL(URL_BASE + '?q=' + encodeURIComponent('수원시 권선구 곡반정동') + '&wkg=5');
  const res = await handleHospitals(url, {}, { fetchImpl: makeFetch(calls, { geocode: null }), cache });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.count >= 1);
  assert.ok(body.hospitals.every((h) => h.address.includes('수원시')));

  // 아무것도 못 찾는 검색어 → 502
  const cache2 = makeCache();
  const url2 = new URL(URL_BASE + '?q=' + encodeURIComponent('zzzzqqq'));
  const res2 = await handleHospitals(url2, {}, { fetchImpl: makeFetch([], { geocode: null }), cache: cache2 });
  assert.equal(res2.status, 502);
  assert.equal((await res2.json()).ok, false);
});

test('handleHospitals — 시군구 자료가 없으면 시·도 공시 평균으로 내려간다', async () => {
  const calls = [];
  const cache = makeCache();
  const url = new URL(URL_BASE + '?q=' + encodeURIComponent('수원시 권선구 곡반정동') + '&wkg=5');
  // searchPrice 는 다른 시군구 이름만 돌려주고, searchTotalPrice 에 경기도가 있다
  const f = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    calls.push(u.toString());
    if (u.hostname === 'nominatim.openstreetmap.org') {
      return new Response(JSON.stringify([{ lat: '37.2400617', lon: '127.0331544', display_name: '곡반정동, 권선구, 수원시, 경기도, 16670, 대한민국' }]), { status: 200 });
    }
    if (u.pathname.endsWith('/searchPrice.json')) {
      return new Response(JSON.stringify([{ ADDR2_NM: '다른시', AVG_PRICE: 1234 }]), { status: 200 });
    }
    if (u.pathname.endsWith('/searchTotalPrice.json')) {
      return new Response(JSON.stringify([{ SIDO_CD: '41', AVG_PRICE: 9488, MID_PRICE: 9000, MIN_PRICE: 1000, MAX_PRICE: 50000 }]), { status: 200 });
    }
    return new Response('no', { status: 404 });
  };
  const res = await handleHospitals(url, {}, { fetchImpl: f, cache });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.fees.scope, '시·도 공시 평균');
  assert.equal(body.fees.region, '경기도');
  assert.equal(body.fees.items[0].basis, 'sido');
  assert.equal(body.fees.items[0].avg, 9488);
  assert.equal(calls.filter((c) => c.includes('searchTotalPrice.json')).length, 19);
});

test('default fetch 라우트 — /api/hospitals 는 400/OPTIONS 를 CORS 와 함께 처리한다', async () => {
  const mod = await import('../worker/worker.js');
  const res = await mod.default.fetch(new Request('https://w.test/api/hospitals'), {});
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const pre = await mod.default.fetch(new Request('https://w.test/api/hospitals', { method: 'OPTIONS' }), {});
  assert.equal(pre.status, 204);
  const health = await mod.default.fetch(new Request('https://w.test/'), {});
  const body = await health.json();
  assert.ok(body.endpoints.some((e) => e.startsWith('/api/hospitals')));
});
