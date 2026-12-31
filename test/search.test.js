'use strict';

process.env.SEARCH_MIN_INTERVAL_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const niches = require('../niches');
const search = require('../search');
const { clause, matches, chunks, placeScope, reset } = search._internals;

const originalFetch = global.fetch;

test.beforeEach(() => reset());
test.afterEach(() => { global.fetch = originalFetch; });

test('mantém exatamente 120 nichos únicos em 12 categorias', () => {
  assert.equal(niches.length, 120);
  assert.equal(new Set(niches.map(item => item.name)).size, 120);
  assert.equal(new Set(niches.map(item => item.category)).size, 12);
  for (const category of new Set(niches.map(item => item.category))) {
    assert.equal(niches.filter(item => item.category === category).length, 10);
  }
});

test('todos os filtros cadastrados podem ser convertidos em seletores Overpass', () => {
  for (const item of niches) for (const filter of item.filters) {
    assert.equal(typeof clause(filter), 'string');
    assert.ok(clause(filter).startsWith('['));
  }
});

test('filtros e expressões de nome são avaliados sem perder correspondências', () => {
  assert.equal(matches({ shop: 'hairdresser', name: 'Barbearia Central' }, 'shop=hairdresser+~barbe|barber'), true);
  assert.equal(matches({ name: 'Autopeças São João' }, '~auto ?pe[çc]as'), true);
  assert.equal(matches({ shop: 'bakery' }, 'shop=car_parts'), false);
});

test('divide filtros em grupos e converte referências OSM para áreas', () => {
  assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.equal(placeScope({ osm_type: 'relation', osm_id: '123' }).scope, '(area.searchArea)');
  assert.equal(placeScope({ osm_type: 'node', lat: -26.9, lon: -49.1 }).scope, '(around:2500,-26.9,-49.1)');
});

test('usa outro servidor Overpass quando o primeiro falha e devolve resultados reais', async () => {
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('nominatim.openstreetmap.org')) {
      return new Response(JSON.stringify([{ osm_type: 'relation', osm_id: 123, lat: '-26.9', lon: '-49.1', address: { city: 'Blumenau', state: 'Santa Catarina' } }]), { status: 200 });
    }
    if (String(url).includes('private.coffee')) return new Response('indisponível', { status: 503 });
    return new Response(JSON.stringify({ elements: [{ type: 'node', id: 987, lat: -26.91, lon: -49.12, tags: { name: 'Barbearia Teste', shop: 'hairdresser', phone: '4733334444' } }] }), { status: 200 });
  };
  const result = await search(['Blumenau, SC teste failover'], ['Barbearias']);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].name, 'Barbearia Teste');
  assert.equal(result.results[0].city, 'Blumenau');
  assert.equal(result.complete, true);
  assert.ok(calls.some(url => url.includes('private.coffee')));
  assert.ok(calls.some(url => url.includes('overpass-api.de')));
});

test('mantém resultados parciais quando uma consulta falha', async () => {
  let overpassCalls = 0;
  global.fetch = async (url) => {
    if (String(url).includes('nominatim.openstreetmap.org')) {
      return new Response(JSON.stringify([{ osm_type: 'relation', osm_id: 456, lat: '-26.9', lon: '-49.1', address: { city: 'Blumenau' } }]), { status: 200 });
    }
    overpassCalls += 1;
    if (overpassCalls === 1) {
      return new Response(JSON.stringify({ elements: [{ type: 'node', id: 654, lat: -26.91, lon: -49.12, tags: { name: 'Autopeças Teste', shop: 'car_parts' } }] }), { status: 200 });
    }
    return new Response('temporariamente indisponível', { status: 503 });
  };
  const result = await search(['Blumenau, SC partial test'], niches.map(item => item.name));
  assert.ok(result.results.length >= 1);
  assert.equal(result.complete, false);
  assert.equal(result.partial, true);
  assert.ok(result.warnings.length >= 1);
});

test('usa Photon como alternativa de geocodificação quando Nominatim falha', async () => {
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('nominatim.openstreetmap.org')) return { ok: false, status: 629, headers: new Headers(), text: async () => 'bloqueado' };
    if (String(url).includes('photon.komoot.io')) {
      return new Response(JSON.stringify({ features: [{ properties: { osm_type: 'R', osm_id: 789, city: 'Blumenau', state: 'SC' }, geometry: { coordinates: [-49.1, -26.9] } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ elements: [] }), { status: 200 });
  };
  const result = await search(['Blumenau, SC photon test'], ['Barbearias']);
  assert.equal(result.complete, true);
  assert.ok(calls.some(url => url.includes('photon.komoot.io')));
  assert.ok(calls.some(url => url.includes('overpass')));
});

test('deduplica pesquisas simultâneas idênticas', async () => {
  let geocodeCalls = 0;
  let overpassCalls = 0;
  global.fetch = async (url) => {
    if (String(url).includes('nominatim.openstreetmap.org')) {
      geocodeCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return new Response(JSON.stringify([{ osm_type: 'relation', osm_id: 901, lat: '-26.9', lon: '-49.1', address: { city: 'Blumenau' } }]), { status: 200 });
    }
    overpassCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ elements: [] }), { status: 200 });
  };
  await Promise.all([
    search(['Blumenau, SC dedupe test'], ['Barbearias']),
    search(['Blumenau, SC dedupe test'], ['Barbearias'])
  ]);
  assert.equal(geocodeCalls, 1);
  assert.equal(overpassCalls, 1);
});

test('reutiliza o cache persistente mesmo depois de limpar o cache em memória', async () => {
  const saved = new Map();
  const store = {
    get: async key => saved.get(key) || null,
    set: async (key, value, expiresAt) => saved.set(key, { value, expiresAt })
  };
  let externalCalls = 0;
  global.fetch = async (url) => {
    externalCalls += 1;
    if (String(url).includes('nominatim.openstreetmap.org')) {
      return new Response(JSON.stringify([{ osm_type: 'relation', osm_id: 902, lat: '-26.9', lon: '-49.1', address: { city: 'Blumenau' } }]), { status: 200 });
    }
    return new Response(JSON.stringify({ elements: [] }), { status: 200 });
  };
  await search(['Blumenau, SC persistent cache test'], ['Barbearias'], store);
  const callsAfterFirstSearch = externalCalls;
  reset();
  await search(['Blumenau, SC persistent cache test'], ['Barbearias'], store);
  assert.ok(saved.size >= 2);
  assert.equal(externalCalls, callsAfterFirstSearch);
});


test('usa idioma suportado pelo Photon e retorna coordenadas para centralizar o mapa', async () => {
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('nominatim.openstreetmap.org')) {
      return { ok: false, status: 629, headers: new Headers(), text: async () => 'bloqueado' };
    }
    if (String(url).includes('photon.komoot.io')) {
      assert.match(String(url), /lang=default/);
      return new Response(JSON.stringify({ features: [{ properties: { osm_type: 'R', osm_id: 790, city: 'Blumenau', state: 'Santa Catarina' }, geometry: { coordinates: [-49.0661, -26.9194] } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ elements: [] }), { status: 200 });
  };
  const result = await search(['Blumenau, SC photon lang test'], ['Barbearias']);
  assert.equal(result.places.length, 1);
  assert.equal(result.places[0].city, 'Blumenau');
  assert.equal(result.places[0].lat, -26.9194);
  assert.equal(result.places[0].lon, -49.0661);
  assert.ok(calls.some(url => url.includes('lang=default')));
});
