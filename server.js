// SkyTrack Live backend. No dependencies. Personal, non-commercial use only (provider terms).
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
// Only these files are ever served to browsers.
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/style.css': 'style.css', '/app.js': 'app.js' };
const ADSB = (process.env.ADSB_PROVIDERS ||
  'airplanes.live=https://api.airplanes.live/v2,adsb.lol=https://api.adsb.lol/v2')
  .split(',').map(s => { const i = s.indexOf('='); return { name: s.slice(0, i), base: s.slice(i + 1) }; });
const OURAIRPORTS = process.env.OURAIRPORTS || 'https://davidmegginson.github.io/ourairports-data';
const ADSBDB = process.env.ADSBDB || 'https://api.adsbdb.com/v0';
const METAR = process.env.METAR || 'https://aviationweather.gov/api/data/metar';

const get = (url) => fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'SkyTrackLive/0.1 (personal)' } });

const cache = new Map();
function remember(key, value) {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
}

// airplanes.live allows 1 request/second: all position calls share one queue.
let chain = Promise.resolve(), last = 0, waiting = 0;
function throttled(fn) {
  if (waiting >= 20) return Promise.reject(new Error('busy'));
  waiting++;
  const run = chain.then(async () => {
    await new Promise(r => setTimeout(r, Math.max(0, last + 1100 - Date.now())));
    last = Date.now();
    return fn();
  }).finally(() => waiting--);
  chain = run.catch(() => {});
  return run;
}

const inflight = new Map();
function aircraft(route) {
  const hit = cache.get(route);
  if (hit && Date.now() - hit.at < 5000) return Promise.resolve(hit.value);
  if (inflight.has(route)) return inflight.get(route);
  const p = throttled(async () => {
    for (const prov of ADSB) {
      try {
        const r = await get(prov.base + route);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        const seen = new Map();
        for (const a of j.ac || []) if (a.hex) seen.set(a.hex, a);
        const value = { source: prov.name, fetched: Date.now(), stale: false, ac: [...seen.values()] };
        remember(route, value);
        return value;
      } catch (e) { console.warn(prov.name, route, e.message); }
    }
    if (hit) return { ...hit.value, stale: true };
    throw new Error('All aircraft data providers are unavailable');
  }).finally(() => inflight.delete(route));
  inflight.set(route, p);
  return p;
}

async function cachedJson(url, ttl) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const r = await get(url);
  let value = null;
  if (r.status === 200) value = await r.json();
  else if (r.status !== 404 && r.status !== 204) throw new Error('HTTP ' + r.status);
  remember(url, value);
  return value;
}

// Keeps only the columns (and rows) we use, so it fits on a small free host.
function parseCsv(text, cols, keep) {
  const re = /("[^"]*(?:""[^"]*)*"|[^,\r\n]*)(,|\r?\n|$)/y;
  const out = []; let at, row = [], m;
  const end = () => {
    if (!at) at = cols.map(c => row.indexOf(c));
    else { const o = {}; cols.forEach((c, i) => o[c] = row[at[i]] ?? ''); if (!keep || keep(o)) out.push(o); }
    row = [];
  };
  while (re.lastIndex < text.length && (m = re.exec(text))) {
    row.push(m[1][0] === '"' ? m[1].slice(1, -1).replace(/""/g, '"') : m[1]);
    if (m[2] !== ',') end();
  }
  if (row.length) end();
  return out;
}

let airportsPromise;
function airportData() {
  return airportsPromise ||= (async () => {
    const load = async (n, cols, keep) => { const r = await get(`${OURAIRPORTS}/${n}.csv`); if (!r.ok) throw new Error(n + ' HTTP ' + r.status); return parseCsv(await r.text(), cols.split(' '), keep); };
    // one file at a time keeps peak memory low
    const ap = await load('airports', 'ident type name latitude_deg longitude_deg elevation_ft iso_country municipality icao_code gps_code iata_code',
      a => ['large_airport', 'medium_airport', 'small_airport', 'heliport'].includes(a.type));
    const rw = await load('runways', 'airport_ident le_ident he_ident length_ft surface');
    const fq = await load('airport-frequencies', 'airport_ident type description frequency_mhz');
    const list = ap.map(a => ({
      icao: a.icao_code || a.gps_code || a.ident, ident: a.ident, iata: a.iata_code, name: a.name, type: a.type,
      city: a.municipality, country: a.iso_country, lat: +a.latitude_deg, lon: +a.longitude_deg, elev: a.elevation_ft }));
    const group = (rows) => rows.reduce((m, r) => ((m[r.airport_ident] ||= []).push(r), m), {});
    return { list, runways: group(rw), freqs: group(fq) };
  })().catch(e => { airportsPromise = null; throw e; });
}

const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

async function api(url, res) {
  const [, , kind, arg = ''] = url.pathname.split('/');
  const code = decodeURIComponent(arg).trim().toUpperCase();
  const valid = /^[A-Z0-9-]{2,10}$/.test(code);
  if (kind === 'point') {
    const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
    const r = Math.min(250, Math.max(1, Number(url.searchParams.get('r')) || 100));
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return send(res, 400, { error: 'Bad coordinates' });
    return send(res, 200, await aircraft(`/point/${lat.toFixed(2)}/${lon.toFixed(2)}/${Math.round(r)}`));
  }
  if (['callsign', 'reg', 'hex', 'type'].includes(kind) && valid) return send(res, 200, await aircraft(`/${kind}/${code}`));
  if (kind === 'info' && /^[0-9A-F]{6}$/.test(code)) {
    const cs = (url.searchParams.get('callsign') || '').trim().toUpperCase();
    const [a, f] = await Promise.allSettled([
      cachedJson(`${ADSBDB}/aircraft/${code}`, 864e5),
      /^[A-Z0-9]{3,8}$/.test(cs) ? cachedJson(`${ADSBDB}/callsign/${cs}`, 36e5) : null]);
    return send(res, 200, { aircraft: a.value?.response?.aircraft || null, route: f.value?.response?.flightroute || null });
  }
  if (kind === 'airports') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    if (q.length < 2) return send(res, 200, []);
    const { list } = await airportData();
    const score = a => [a.icao, a.iata].some(c => c.toLowerCase() === q) ? 0 : a.type === 'large_airport' ? 1 : a.type === 'medium_airport' ? 2 : 3;
    return send(res, 200, list.filter(a => [a.icao, a.iata, a.name, a.city, a.country].join(' ').toLowerCase().includes(q))
      .sort((a, b) => score(a) - score(b)).slice(0, 40));
  }
  if (kind === 'airport' && valid) {
    const d = await airportData();
    const a = d.list.find(x => x.icao === code || x.ident === code);
    if (!a) return send(res, 404, { error: 'Unknown airport' });
    const metar = await cachedJson(`${METAR}?ids=${encodeURIComponent(a.icao)}&format=json`, 6e5).catch(() => null);
    return send(res, 200, { ...a, runways: d.runways[a.ident] || [], freqs: d.freqs[a.ident] || [], metar: metar?.[0]?.rawOb || null });
  }
  send(res, 404, { error: 'Not found' });
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(url, res);
    const name = Object.hasOwn(FILES, url.pathname) && FILES[url.pathname];
    if (!name) return send(res, 404, { error: 'Not found' });
    fs.readFile(path.join(__dirname, name), (err, data) => {
      if (err) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(name)] }); res.end(data);
    });
  } catch (e) { console.warn(e.message); send(res, 502, { error: e.message }); }
}).listen(PORT, () => console.log(`SkyTrack Live on http://localhost:${PORT}`));
