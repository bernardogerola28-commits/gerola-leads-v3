'use strict';

const crypto = require('node:crypto');
const niches = require('./niches');
const { hasOwnSite, siteValues, contacts, host, emailDomain } = require('./contacts');

// Endpoints públicos são best-effort: nenhum deles oferece SLA para este uso.
const OVERPASS_SERVERS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const PHOTON_URL = 'https://photon.komoot.io/api/';
const USER_AGENT = `GerolaLeads/1.1 (${process.env.CONTACT_EMAIL || 'contato não informado'})`;
const configuredInterval = Number(process.env.SEARCH_MIN_INTERVAL_MS);
const MIN_INTERVAL_MS = Number.isFinite(configuredInterval) && configuredInterval >= 0 ? configuredInterval : 1100;
const REQUEST_TIMEOUT_MS = 45000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const GEOCODE_TTL_MS = 24 * 60 * 60 * 1000;
const CHUNK_SIZE = 8;
const SEARCH_BUDGET_MS = 150000;
let nominatimRetryAt = 0;

const memoryCache = new Map();
const inFlight = new Map();
const endpointState = new Map(OVERPASS_SERVERS.map(url => [url, { failures: 0, retryAt: 0 }]));
let requestQueue = Promise.resolve();
let lastRequestAt = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const errorText = error => String((error?.message || error || 'erro desconhecido') + (error?.cause?.code ? ` (${error.cause.code})` : '')).slice(0, 350);

function cacheKey(prefix, value) {
  return `${prefix}:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

async function cached(key, ttl, fn, store) {
  const now = Date.now();
  const local = memoryCache.get(key);
  if (local && local.expiresAt > now) return local.value;
  if (inFlight.has(key)) return inFlight.get(key);

  const task = (async () => {
    if (store?.get) {
      try {
        const persisted = await store.get(key);
        if (persisted && persisted.expiresAt > Date.now()) {
          memoryCache.set(key, persisted);
          return persisted.value;
        }
      } catch (error) {
        console.warn('[search-cache] leitura ignorada:', errorText(error));
      }
    }

    const value = await fn(); // Só armazena respostas concluídas com sucesso.
    const entry = { value, expiresAt: Date.now() + ttl };
    memoryCache.set(key, entry);
    if (memoryCache.size > 500) {
      const oldest = memoryCache.keys().next().value;
      if (oldest) memoryCache.delete(oldest);
    }
    if (store?.set) {
      try { await store.set(key, value, entry.expiresAt); }
      catch (error) { console.warn('[search-cache] gravação ignorada:', errorText(error)); }
    }
    return value;
  })();

  inFlight.set(key, task);
  try { return await task; }
  finally { inFlight.delete(key); }
}

// Fila global para não disparar várias consultas simultâneas contra serviços públicos.
function request(url, options = {}) {
  const job = requestQueue.then(async () => {
    const delay = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequestAt));
    if (delay) await sleep(delay);
    lastRequestAt = Date.now();

    const response = await fetch(url, {
      ...options,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json',
        ...options.headers
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const body = await response.text();
    if (!response.ok) {
      const retryAfter = Number(response.headers.get('retry-after')) || 0;
      const error = new Error(`HTTP ${response.status}${body ? `: ${body.slice(0, 180)}` : ''}`);
      error.status = response.status;
      error.retryAfter = retryAfter;
      throw error;
    }

    try { return JSON.parse(body); }
    catch { throw new Error('Resposta JSON inválida'); }
  });
  requestQueue = job.catch(() => {});
  return job;
}

function normalizePlace(raw) {
  if (raw?.lat == null || raw?.lon == null || !raw?.osm_type || !raw?.osm_id) {
    throw new Error('O geocodificador retornou um local sem referência OSM válida');
  }
  const typeMap = { R: 'relation', W: 'way', N: 'node' };
  return {
    osm_type: typeMap[raw.osm_type] || raw.osm_type,
    osm_id: String(raw.osm_id),
    lat: Number(raw.lat),
    lon: Number(raw.lon),
    address: raw.address || {},
    type: raw.type || '',
    bbox: raw.bbox
  };
}

const isArea = (cls) => cls === 'boundary' || cls === 'place';

async function geocodeWithNominatim(query) {
  if (nominatimRetryAt > Date.now()) throw new Error('Nominatim em pausa após recusar uma requisição');
  const url = `${NOMINATIM_URL}?format=jsonv2&addressdetails=1&limit=5&countrycodes=br&q=${encodeURIComponent(query)}`;
  let rows;
  try { rows = await request(url); }
  catch (error) {
    if ([403, 429, 509, 629].includes(error.status)) nominatimRetryAt = Date.now() + Math.max(10 * 60 * 1000, (error.retryAfter || 0) * 1000);
    throw error;
  }
  if (!Array.isArray(rows) || !rows[0]) throw new Error('Local não encontrado no Nominatim');
  const row = rows.find(r => isArea(r.category)) || rows[0];
  return normalizePlace({ ...row, type: row.addresstype || row.type, bbox: row.boundingbox?.map(Number) });
}

async function geocodeWithPhoton(query) {
  const url = `${PHOTON_URL}?lang=default&limit=10&q=${encodeURIComponent(query)}`;
  const data = await request(url);
  const br = (data?.features || []).filter(f => !f.properties?.countrycode || f.properties.countrycode === 'BR');
  const feature = br.find(f => isArea(f.properties?.osm_key)) || br[0];
  if (!feature) throw new Error('Local não encontrado no Photon');
  const p = feature.properties || {};
  const [lon, lat] = feature.geometry?.coordinates || [];
  return normalizePlace({
    osm_type: p.osm_type, osm_id: p.osm_id, lat, lon, type: p.osm_value, bbox: p.extent && [p.extent[3], p.extent[1], p.extent[0], p.extent[2]],
    address: { city: p.city || p.name, town: p.town, village: p.village, state: p.state, country: p.country }
  });
}

async function geocode(query, store) {
  const normalized = query.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
  const key = cacheKey('geocode', normalized);
  return cached(key, GEOCODE_TTL_MS, async () => {
    try {
      const place = await geocodeWithNominatim(query);
      console.info('[geocode] provider=nominatim status=success');
      return place;
    } catch (firstError) {
      console.warn(`[geocode] provider=nominatim status=failed error=${errorText(firstError)}`);
      try {
        const place = await geocodeWithPhoton(query);
        console.info('[geocode] provider=photon status=success fallback=true');
        return place;
      } catch (secondError) {
        throw new Error(`Falha ao localizar "${query}". Nominatim: ${errorText(firstError)}. Photon: ${errorText(secondError)}`);
      }
    }
  }, store);
}

function clause(filter) {
  if (filter.startsWith('~')) {
    const pattern = filter.slice(1).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `["name"~"${pattern}",i]["name"]`;
  }
  return filter.split('+').map(part => {
    if (part === 'name') return '["name"]';
    if (part.startsWith('~')) return clause(part);
    const separator = part.indexOf('=');
    if (separator < 1) throw new Error(`Filtro de nicho inválido: ${part}`);
    const key = part.slice(0, separator);
    const value = part.slice(separator + 1);
    return `["${key}"="${value}"]`;
  }).join('');
}

function matches(tags, filter) {
  if (filter.startsWith('~')) return new RegExp(filter.slice(1), 'i').test(tags.name || '');
  return filter.split('+').every(part => {
    if (part === 'name') return Boolean(tags.name);
    if (part.startsWith('~')) return matches(tags, part);
    const separator = part.indexOf('=');
    if (separator < 1) return false;
    const key = part.slice(0, separator);
    const value = part.slice(separator + 1);
    return (tags[key] || '').split(';').includes(value);
  });
}

const NOT_BUSINESS = ['highway', 'public_transport', 'railway', 'boundary', 'place', 'natural', 'waterway'];

// Fechados e órgãos públicos não são clientes em potencial.
const isUnwanted = tags => ['disused', 'abandoned'].some(k => tags[k] === 'yes') || /^(public|government)$/.test(tags['operator:type'] || '') || tags.opening_hours === 'closed';

function normalize(element, selected, place) {
  const tags = element.tags || {};
  const addressData = place.address || {};
  const get = (...keys) => keys.map(key => tags[key]).find(Boolean) || '';
  let instagram = get('contact:instagram', 'instagram') || siteValues(tags).find(v => /(^|\.)instagram\.com$/i.test(host(v))) || '';
  if (instagram && !/^https?:\/\//i.test(instagram)) {
    instagram = /instagram\.com/i.test(instagram) ? `https://${instagram}` : `https://instagram.com/${instagram.replace(/^@/, '')}`;
  }
  const { phone, whatsapp } = contacts(tags);
  const address = [
    [get('addr:street'), get('addr:housenumber')].filter(Boolean).join(', '),
    get('addr:suburb', 'addr:neighbourhood'),
    get('addr:postcode')
  ].filter(Boolean).join(' - ');
  const score = 50 + (whatsapp ? 40 : phone ? 30 : 0) + (instagram ? 10 : 0) + (address ? 0 : 10);
  const selectedNiche = selected.find(niche => niche.filters.some(filter => matches(tags, filter)));
  return {
    osm_id: `${element.type}/${element.id}`,
    name: tags.name,
    niche: selectedNiche?.name || selected[0].name,
    phone,
    whatsapp,
    address,
    city: get('addr:city') || addressData.city || addressData.town || addressData.village || addressData.municipality || '',
    state: get('addr:state') || addressData.state || '',
    website: '',
    hasSite: hasOwnSite(siteValues(tags).join(';')),
    instagram,
    emailDomain: emailDomain(tags),
    chain: Boolean(tags.brand || tags['brand:wikidata']),
    lat: element.lat ?? element.center?.lat,
    lon: element.lon ?? element.center?.lon,
    score,
    source: 'OpenStreetMap (Overpass)'
  };
}

const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const meters = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos(a.lat * Math.PI / 180)) * 111320;

const digits = s => String(s || '').split('; ').filter(Boolean);
// Mesmo nome e perto só é a mesma empresa se telefone e número do endereço não se contradizem.
function sameBusiness(a, b) {
  if (a.osm_id === b.osm_id) return true;
  const pa = digits(a.phone), pb = digits(b.phone);
  const shared = pa.some(p => pb.includes(p));
  if (meters(a, b) >= (shared ? 300 : 100)) return false;
  if (shared) return true;
  const na = a.address.match(/, (\d+)/)?.[1], nb = b.address.match(/, (\d+)/)?.[1];
  return !(pa.length && pb.length) && !(na && nb && na !== nb);
}

function dedupe(leads) {
  const byName = new Map();
  for (const lead of leads) {
    const key = plain(lead.name) || lead.osm_id;
    const group = byName.get(key) || byName.set(key, []).get(key);
    const same = group.find(o => sameBusiness(o, lead));
    if (!same) { group.push(lead); continue; }
    same.hasSite ||= lead.hasSite;
    same.chain ||= lead.chain;
    for (const k of ['phone', 'whatsapp', 'address', 'instagram', 'emailDomain']) same[k] ||= lead[k];
  }
  return [...byName.values()].flat();
}

// Áreas grandes (mais de ~60 km de lado) são divididas em 4 quadrantes, cada um com cache próprio.
function tiles(place) {
  const [s, n, w, e] = place.bbox || [];
  if (place.osm_type === 'node' || !(Math.max(n - s, e - w) > 0.6)) return [''];
  const lat = (s + n) / 2, lon = (w + e) / 2;
  return [[s, w, lat, lon], [s, lon, lat, e], [lat, w, n, lon], [lat, lon, n, e]].map(box => `(${box.map(v => v.toFixed(5)).join(',')})`);
}

function placeScope(place) {
  const radius = { city: 8000, town: 6000, village: 4000 }[place.type] || 2500;
  if (place.osm_type === 'node') return { prefix: '', scope: `(around:${radius},${place.lat},${place.lon})` };
  const offset = place.osm_type === 'relation' ? 3600000000 : 2400000000;
  return { prefix: `area(${offset + Number(place.osm_id)})->.searchArea;`, scope: '(area.searchArea)' };
}

function chunks(items, size) {
  const result = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

async function overpass(query) {
  const errors = [];
  const now = Date.now();
  const available = OVERPASS_SERVERS.filter(url => (endpointState.get(url)?.retryAt || 0) <= now);
  const ordered = available.concat(OVERPASS_SERVERS.filter(url => !available.includes(url)));

  for (const url of ordered) {
    const state = endpointState.get(url);
    if (state.retryAt > Date.now()) continue;
    try {
      const data = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ data: query }) });
      if (!Array.isArray(data?.elements) || data.remark) throw new Error(data?.remark || 'Formato de resposta Overpass inválido');
      state.failures = 0;
      state.retryAt = 0;
      console.info(`[overpass] host=${new URL(url).host} status=success elements=${data.elements.length}`);
      return data.elements;
    } catch (error) {
      state.failures += 1;
      const cooldown = Math.min(5 * 60 * 1000, 15000 * (2 ** Math.min(state.failures - 1, 4)));
      state.retryAt = Date.now() + Math.max(cooldown, (error.retryAfter || 0) * 1000);
      errors.push(`${new URL(url).host}: ${errorText(error)}`);
      console.warn(`[overpass] host=${new URL(url).host} status=failed cooldown_ms=${state.retryAt - Date.now()} error=${errorText(error)}`);
    }
  }
  const error = new Error(errors.join(' | ') || 'Todos os servidores Overpass estão temporariamente em espera.');
  error.code = 'OVERPASS_UNAVAILABLE';
  throw error;
}

async function search(locations, names, store = {}) {
  const selected = niches.filter(niche => names.includes(niche.name));
  if (!selected.length) throw new Error('Selecione ao menos um nicho cadastrado.');
  const cleanLocations = [...new Set(locations.map(value => String(value).trim()).filter(Boolean))];
  if (!cleanLocations.length) throw new Error('Informe ao menos uma cidade ou região.');

  const results = new Map();
  const places = [];
  const warnings = [];
  let successfulQueries = 0;
  let failedQueries = 0;
  const deadline = Date.now() + SEARCH_BUDGET_MS;

  for (const location of cleanLocations) {
    let place;
    try {
      place = await geocode(location, store);
    } catch (error) {
      failedQueries += 1;
      warnings.push(`${location}: ${errorText(error)}`);
      continue;
    }

    places.push({
      query: location,
      lat: place.lat,
      lon: place.lon,
      osm_type: place.osm_type,
      osm_id: place.osm_id,
      city: place.address?.city || place.address?.town || place.address?.village || location
    });
    const { prefix, scope } = placeScope(place);
    const filters = [...new Set(selected.flatMap(niche => niche.filters))];
    // Consultas por tag são leves; buscas por nome vão separadas para um 504 não derrubar tudo.
    const groups = filters.length <= CHUNK_SIZE ? [filters] : [...chunks(filters.filter(x => !x.startsWith("~")), CHUNK_SIZE), ...chunks(filters.filter(x => x.startsWith("~")), CHUNK_SIZE)];
    for (const [filterGroup, tile] of tiles(place).flatMap(tile => groups.map(group => [group, tile]))) {
      if (Date.now() > deadline) {
        failedQueries += 1;
        warnings.push(`${location}: tempo limite da pesquisa atingido; repita para completar (o que já foi obtido fica em cache).`);
        break;
      }
      const query = `[out:json][timeout:35];${prefix}(${filterGroup.map(filter => `nwr${clause(filter)}${scope}${tile};`).join('')});out center tags;`;
      const key = cacheKey('overpass', query);
      try {
        const elements = await cached(key, CACHE_TTL_MS, () => overpass(query), store);
        successfulQueries += 1;
        for (const element of elements) {
          if (!element.tags?.name || NOT_BUSINESS.some(k => element.tags[k]) || isUnwanted(element.tags)) continue;
          const lead = normalize(element, selected, place);
          if (lead.lat == null || lead.lon == null) continue;
          results.set(lead.osm_id, results.has(lead.osm_id) ? results.get(lead.osm_id) : lead);
        }
      } catch (error) {
        failedQueries += 1;
        warnings.push(`${location} (${filterGroup.length} filtros): ${errorText(error)}`);
      }
    }
  }

  const all = dedupe([...results.values()]);
  const list = all.filter(lead => !lead.hasSite).map(({ hasSite, ...lead }) => lead);
  const complete = failedQueries === 0;
  return {
    results: list,
    places,
    warnings,
    complete,
    partial: list.length > 0 && !complete,
    meta: {
      locations: cleanLocations.length,
      niches: selected.length,
      successfulQueries,
      failedQueries,
      resultCount: list.length,
      excludedWithSite: all.length - list.length
    }
  };
}

module.exports = search;
module.exports._internals = { tiles, dedupe, clause, matches, chunks, placeScope, OVERPASS_SERVERS, reset: () => { nominatimRetryAt = 0; memoryCache.clear(); inFlight.clear(); for (const state of endpointState.values()) { state.failures = 0; state.retryAt = 0; } } };
