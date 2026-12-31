'use strict';
// Redes sociais, mensageiros, agregadores, mapas e marketplaces não contam como site próprio.
const NOT_OWN = ['instagram.com','instagr.am','facebook.com','fb.com','fb.me','m.me','whatsapp.com','wa.me','wa.link','t.me','tiktok.com','youtube.com','youtu.be','twitter.com','x.com','linkedin.com','pinterest.com',
  'linktr.ee','beacons.ai','linkin.bio','bio.link','bio.site','linklist.bio','google.com','google.com.br','goo.gl','g.page','g.co','business.site',
  'ifood.com.br','anota.ai','goomer.app','deliverydireto.com.br','rappi.com.br','tripadvisor.com','tripadvisor.com.br','booking.com','airbnb.com','airbnb.com.br','doctoralia.com.br'];
const list = v => String(v || '').split(/[;|]/).map(s => s.trim()).filter(Boolean);
const parts = v => String(v || '').split(/[;|\s]+|,(?=\s|https?:|www\.)/).filter(Boolean);
const host = v => { try { return new URL(/^https?:\/\//i.test(v) ? v : `https://${v.replace(/^(https?:)?\/+/i, '')}`).hostname.replace(/\.$/, ''); } catch { return ''; } };
const social = h => NOT_OWN.some(d => h === d || h.endsWith(`.${d}`));
const isEmail = v => /^(mailto:)?[^/\s]+@[^/\s]+$/i.test(v);
const isOwnSite = v => !v.startsWith('@') && !isEmail(v) && /\.[^.\d]{2,}$/.test(host(v)) && !social(host(v));
const hasOwnSite = v => parts(v).some(isOwnSite);
// E-mail em domínio próprio sugere que pode existir um site: só avisa, não exclui.
const emailDomain = tags => [...list(tags.email), ...list(tags['contact:email'])].map(e => e.split('@')[1]?.toLowerCase())
  .find(d => d && !/^(gmail|hotmail|outlook|yahoo|live|icloud|uol|bol|terra|ig|msn)\./.test(d)) || '';
const SITE_KEY = /^((contact|brand):)?(website|url|homepage)(:.+)?$/;
const siteValues = tags => Object.keys(tags).filter(k => SITE_KEY.test(k)).flatMap(k => list(tags[k]));

const DDD = /^(1[1-9]|2[12478]|3[1-578]|4[1-9]|5[1345]|6[1-9]|7[134579]|8[1-9]|9[1-9])/;
function normalizePhone(raw) {
  const text = String(raw || '').replace(/\b(ramal|ext)\b.*$/i, '').trim();
  let d = text.replace(/\D/g, '');
  if (/^0?800\d{7}$/.test(d)) return `0${d.replace(/^0/, '')}`;
  if (text.startsWith('+') && !d.startsWith('55')) return /^[1-9]\d{9,14}$/.test(d) ? `+${d}` : '';
  d = d.replace(/^0+/, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  // Celular: 9 dígitos começando em 9. Fixo: 8 dígitos começando de 2 a 5.
  return DDD.test(d) && /^\d\d(9\d{8}|[2-5]\d{7})$/.test(d) ? `+55${d}` : '';
}
// Número sem DDD é mantido como veio: serve para consulta, nunca vira link.
const localPhone = v => /^(9\d{4}|[2-5]\d{3})[-\s.]?\d{4}$/.test(v.trim()) ? `${v.trim()} (sem DDD)` : '';
const waLink = v => String(v).replace(/%2B/gi, '+').match(/(?:wa\.me\/|whatsapp\.com\/send\/?\?(?:.*&)?phone=)\+?(\d+)/i)?.[1];
const unique = a => [...new Set(a.filter(Boolean))];

function contacts(tags) {
  const get = keys => keys.flatMap(k => list(tags[k]));
  const phones = get(['phone', 'contact:phone', 'mobile', 'contact:mobile']).flatMap(v => v.split(/[,/]| ou /)).map(v => normalizePhone(v) || localPhone(v));
  const explicit = get(['whatsapp', 'contact:whatsapp', 'phone:whatsapp']);
  // Só é WhatsApp se a fonte disser: campo próprio, link wa.me ou whatsapp=yes.
  let wa = explicit.map(v => normalizePhone(waLink(v) ? `+${waLink(v)}` : v));
  wa = wa.concat(Object.values(tags).flatMap(parts).map(v => waLink(v) && normalizePhone(`+${waLink(v)}`)));
  if (explicit.some(v => /^yes$/i.test(v))) wa.push(phones.find(p => p.startsWith('+')));
  const whatsapp = unique(wa)[0] || '';
  return { phone: unique([...phones, whatsapp]).join('; '), whatsapp };
}

module.exports = { hasOwnSite, siteValues, normalizePhone, contacts, host, emailDomain };
