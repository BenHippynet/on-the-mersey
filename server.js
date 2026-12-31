'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const createRail = require('./rail');
const createBuses = require('./buses');
const createPlanes = require('./planes');
const createShips = require('./ships');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PELYR_KEY = (process.env.PELYR_API_KEY || '').trim();
const BODS_KEY = (process.env.BODS_API_KEY || '').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');

// Mersey estuary from the Liverpool Bar to Runcorn / Widnes.
const BBOX = { south: 53.28, west: -3.40, north: 53.56, east: -2.65 };
const VESSEL_TTL_MS = 45 * 60 * 1000;
const TRAIL_POINTS = 40;
const SHIP_POLL_MS = 45 * 1000; // Pelyr's free plan allows 2 requests a minute
const TIDE_MEASURE = 'E70124-level-tidal_level-Mean-15_min-m'; // Liverpool Gladstone Dock (EA)

const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ------------------------------------------------------------------ */
/* Vessel state                                                        */
/* ------------------------------------------------------------------ */

const vessels = new Map(); // mmsi -> vessel
const staticCache = new Map(); // mmsi -> static info, survives vessels leaving the area
const pending = new Set(); // mmsis changed since last broadcast
const ais = { connected: false, lastMessage: null, error: null };

function loadState() {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'state.json'), 'utf8'));
    for (const [k, v] of Object.entries(saved.static || {})) staticCache.set(Number(k), v);
    const cutoff = Date.now() - VESSEL_TTL_MS;
    for (const v of saved.vessels || []) if (v.updated > cutoff) vessels.set(v.mmsi, v);
    log(`restored ${vessels.size} vessels, ${staticCache.size} static records`);
  } catch (e) {
    if (e.code !== 'ENOENT') log('state restore failed:', e.message);
  }
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = path.join(DATA_DIR, 'state.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify({ static: Object.fromEntries(staticCache), vessels: [...vessels.values()] }));
    fs.renameSync(tmp, path.join(DATA_DIR, 'state.json'));
  } catch (e) {
    log('state save failed:', e.message);
  }
}

function vesselFor(mmsi) {
  let v = vessels.get(mmsi);
  if (!v) {
    v = { mmsi, trail: [], ...(staticCache.get(mmsi) || {}) };
    vessels.set(mmsi, v);
  }
  return v;
}

function applyShip({ mmsi, position, info }) {
  const known = { ...(staticCache.get(mmsi) || {}), ...info };
  staticCache.set(mmsi, known);
  if (position.updated < Date.now() - VESSEL_TTL_MS) return;
  const v = vesselFor(mmsi);
  if (v.updated >= position.updated) return;
  Object.assign(v, known, position);
  const last = v.trail[v.trail.length - 1];
  if (!last || Math.abs(last[0] - v.lat) > 0.0002 || Math.abs(last[1] - v.lon) > 0.0002) {
    v.trail.push([+v.lat.toFixed(5), +v.lon.toFixed(5)]);
    if (v.trail.length > TRAIL_POINTS) v.trail.shift();
  }
  ais.lastMessage = Math.max(ais.lastMessage || 0, v.updated);
  pending.add(mmsi);
}

const ships = createShips({ apiKey: PELYR_KEY, bbox: BBOX });
let shipFailures = 0;

async function pollShips() {
  if (!ships.configured) {
    ais.error = 'PELYR_API_KEY not set';
    log('ships disabled: PELYR_API_KEY not set');
    return;
  }
  const was = `${ais.connected}${ais.error}`;
  let wait = SHIP_POLL_MS;
  try {
    (await ships.fetch()).forEach(applyShip);
    if (!ais.connected) log(`ships: receiving from Pelyr (${vessels.size} vessels)`);
    ais.connected = true;
    ais.error = null;
    shipFailures = 0;
  } catch (e) {
    ais.connected = false;
    ais.error = e.message;
    wait = Math.max(e.retryAfterMs || 0, Math.min(SHIP_POLL_MS * 2 ** shipFailures++, 15 * 60 * 1000));
    log(`ships: ${e.message}; retry in ${Math.round(wait / 1000)}s`);
  }
  if (`${ais.connected}${ais.error}` !== was) broadcastStatus();
  setTimeout(pollShips, wait);
}

function pruneVessels() {
  const cutoff = Date.now() - VESSEL_TTL_MS;
  const removed = [];
  for (const [mmsi, v] of vessels) if (!v.updated || v.updated < cutoff) { vessels.delete(mmsi); removed.push(mmsi); }
  if (removed.length) broadcast('remove', removed);
}

/* ------------------------------------------------------------------ */
/* Server-sent events                                                  */
/* ------------------------------------------------------------------ */

const clients = new Set();

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}
function statusPayload() {
  return { aisConfigured: ships.configured, aisConnected: ais.connected, aisError: ais.error, lastMessage: ais.lastMessage, vessels: vessels.size, clients: clients.size, rail: rail.status() };
}
function broadcastStatus() { broadcast('status', statusPayload()); }

/* Trains */
const pendingTrains = new Map();
const rail = createRail({
  log,
  dataDir: DATA_DIR,
  onUpdate: (t) => pendingTrains.set(t.id, t),
  onRemove: (ids) => { ids.forEach((id) => pendingTrains.delete(id)); broadcast('trainsRemove', ids); },
  onStatus: () => broadcastStatus(),
});
setInterval(() => {
  if (!pendingTrains.size) return;
  const batch = [...pendingTrains.values()];
  pendingTrains.clear();
  broadcast('trains', { now: Date.now(), trains: batch });
}, 2000);

setInterval(() => {
  if (!pending.size) return;
  const batch = [];
  for (const mmsi of pending) { const v = vessels.get(mmsi); if (v && v.lat !== undefined) batch.push(v); }
  pending.clear();
  if (batch.length) broadcast('vessels', batch);
}, 2000);
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); broadcastStatus(); }, 25000);
setInterval(pruneVessels, 60000);
setInterval(saveState, 60000);

/* ------------------------------------------------------------------ */
/* Weather and tide (cached upstream fetches)                          */
/* ------------------------------------------------------------------ */

function cached(ttlMs, fn) {
  let value = null, at = 0, inflight = null;
  return async () => {
    if (value && Date.now() - at < ttlMs) return value;
    if (!inflight) {
      inflight = fn().then((v) => { value = v; at = Date.now(); return v; }).finally(() => { inflight = null; });
    }
    try { return await inflight; } catch (e) { if (value) return value; throw e; }
  };
}

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'on-the-mersey (mersey.djbenjones.co.uk)' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// Grid of points over the estuary for wind arrows.
const WIND_GRID = [];
for (let lat = 53.32; lat <= 53.54; lat += 0.07) for (let lon = -3.28; lon <= -2.70; lon += 0.115) WIND_GRID.push([+lat.toFixed(3), +lon.toFixed(3)]);

const getWeather = cached(10 * 60 * 1000, async () => {
  const base = 'https://api.open-meteo.com/v1/forecast';
  const [now, grid, marine] = await Promise.all([
    getJson(`${base}?latitude=53.405&longitude=-2.995&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation,visibility,is_day&hourly=temperature_2m,precipitation_probability,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code&forecast_hours=12&daily=sunrise,sunset&forecast_days=1&wind_speed_unit=kn&timezone=Europe%2FLondon`),
    getJson(`${base}?latitude=${WIND_GRID.map((p) => p[0]).join(',')}&longitude=${WIND_GRID.map((p) => p[1]).join(',')}&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn`),
    getJson('https://marine-api.open-meteo.com/v1/marine?latitude=53.47&longitude=-3.15&current=wave_height,wave_direction,wave_period,sea_surface_temperature&timezone=Europe%2FLondon').catch(() => null),
  ]);
  return {
    fetched: Date.now(),
    current: now.current,
    hourly: now.hourly,
    daily: now.daily,
    marine: marine?.current || null,
    wind: (Array.isArray(grid) ? grid : [grid]).map((g, i) => ({
      lat: WIND_GRID[i][0], lon: WIND_GRID[i][1],
      speed: g.current.wind_speed_10m, dir: g.current.wind_direction_10m, gust: g.current.wind_gusts_10m,
    })),
  };
});

const getTide = cached(5 * 60 * 1000, async () => {
  const since = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
  const d = await getJson(`https://environment.data.gov.uk/flood-monitoring/id/measures/${TIDE_MEASURE}/readings?_sorted&since=${since}&_limit=200`);
  const readings = d.items.map((i) => [Date.parse(i.dateTime), i.value]).sort((a, b) => a[0] - b[0]);
  return { station: 'Liverpool Gladstone Dock', datum: 'm (chart datum)', fetched: Date.now(), readings };
});

/* Buses and planes are polled upstream only while someone has the layer switched on. */
const buses = createBuses({ apiKey: BODS_KEY, log });
const getBuses = cached(15 * 1000, () => buses.fetch());
const planes = createPlanes();
const getPlanes = cached(5 * 1000, () => planes.fetch());

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 5000\n\n');
      clients.add(res);
      send(res, 'status', statusPayload());
      send(res, 'snapshot', [...vessels.values()].filter((v) => v.lat !== undefined));
      send(res, 'trainSnapshot', { now: Date.now(), trains: rail.list() });
      req.on('close', () => clients.delete(res));
      return;
    }
    if (url.pathname === '/api/status') return json(res, 200, statusPayload());
    if (url.pathname === '/api/trains') return json(res, 200, rail.list());
    if (url.pathname === '/api/weather') return json(res, 200, await getWeather());
    if (url.pathname === '/api/tide') return json(res, 200, await getTide());
    if (url.pathname === '/api/buses') return json(res, 200, await getBuses());
    if (url.pathname === '/api/planes') return json(res, 200, await getPlanes());

    let file = path.normalize(path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    log('request failed', url.pathname, e.message);
    json(res, 502, { error: 'Upstream data unavailable' });
  }
});

loadState();
server.listen(PORT, () => log(`listening on :${PORT}`));
pollShips();
rail.start();

function shutdown() {
  log('shutting down');
  saveState();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
