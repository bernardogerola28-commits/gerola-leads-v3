'use strict';
process.env.SEARCH_MIN_INTERVAL_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const search = require('../search');
const niches = require('../niches');
const { hasOwnSite, contacts } = require('../contacts');

test('só site próprio elimina a empresa', () => {
  for (const v of ['empresa.com.br', 'https://x.com.br', 'facebook.com/a; www.a.com']) assert.ok(hasOwnSite(v), v);
  for (const v of ['', 'https://instagram.com/a', 'facebook.com/a', 'https://wa.me/5547999990000', '@a', 'no']) assert.ok(!hasOwnSite(v), v);
});

test('telefone não vira WhatsApp sem confirmação', () => {
  assert.deepEqual(contacts({ mobile: '(47) 99999-0000' }), { phone: '+5547999990000', whatsapp: '' });
  assert.equal(contacts({ 'contact:whatsapp': 'https://wa.me/5547988887777' }).whatsapp, '+5547988887777');
  assert.equal(contacts({ phone: '47 3333-4444', whatsapp: 'yes' }).whatsapp, '+554733334444');
  assert.equal(contacts({ phone: '123' }).phone, '');
});

test('os 120 nichos: empresas com site saem, sem site ficam, duplicatas somem', async () => {
  const node = (id, name, extra, lat = -26.9) => ({ type: 'node', id, lat, lon: -49.1, tags: { name, shop: 'bakery', ...extra } });
  global.fetch = async url => new Response(JSON.stringify(String(url).includes('nominatim')
    ? [{ osm_type: 'relation', osm_id: 1, lat: '-26.9', lon: '-49.1' }]
    : { elements: [node(1, 'Com Site', { website: 'a.com.br' }), node(2, 'Com URL', { url: 'b.com' }), node(3, 'Contato', { 'contact:website': 'c.com' }),
      node(4, 'Pão Bom', {}), node(5, 'Pao Bom', { phone: '4733334444' }), node(6, 'Dupla', {}), node(7, 'Dupla', { website: 'd.com' }),
      node(8, 'Rua', { highway: 'residential' }), node(9, 'Pão Bom', {}, -26.95)] }));
  for (let i = 0; i < niches.length; i += 20) {
    const r = await search([`teste ${i}`], niches.slice(i, i + 20).map(n => n.name));
    assert.deepEqual(r.results.map(x => x.name), ['Pão Bom', 'Pão Bom']);
    assert.equal(r.results[0].phone, '+554733334444');
  }
});

test('agregadores, mapas e e-mail não são site; domínios variados são', () => {
  for (const v of ['ifood.com.br/loja', 'maps.app.goo.gl/x', 'maria@loja.com', 'tiktok.com/@a', 'https://x.com/a']) assert.ok(!hasOwnSite(v), v);
  for (const v of ['//www.loja.com.br/', 'HTTP://LOJA.COM', 'instagram.com/a, www.loja.com', 'loja.wixsite.com/inicio']) assert.ok(hasOwnSite(v), v);
});

test('telefones sem DDD ficam; inválidos saem; wa.me em outro campo vale', () => {
  assert.deepEqual(contacts({ phone: '3333-4444' }), { phone: '3333-4444 (sem DDD)', whatsapp: '' });
  assert.equal(contacts({ phone: '(00) 12345-6789' }).phone, '');
  assert.equal(contacts({ phone: '(55) 3222-1111' }).phone, '+555532221111');
  assert.equal(contacts({ 'contact:facebook': 'https://api.whatsapp.com/send?phone=%2B5547999990000' }).whatsapp, '+5547999990000');
});

test('homônimos vizinhos com telefones diferentes não são unidos; área grande é dividida', () => {
  const { dedupe, tiles } = search._internals;
  const a = { osm_id: 'node/1', name: 'Bar', lat: -26.9, lon: -49.1, phone: '+554733330001', address: '' };
  assert.equal(dedupe([a, { ...a, osm_id: 'node/2', phone: '+554733330002' }]).length, 2);
  assert.equal(dedupe([a, { ...a, osm_id: 'way/3', phone: '' }]).length, 1);
  assert.equal(tiles({ osm_type: 'relation', bbox: [-28, -26, -52, -49] }).length, 4);
  assert.equal(tiles({ osm_type: 'relation', bbox: [-27, -26.8, -49.2, -49] }).length, 1);
});
