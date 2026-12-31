'use strict';

// Live trains from Network Rail's TRUST train movements feed (STOMP).
// Each movement says where a train arrived/departed/passed and how long until its next
// reporting point; we route between the two along OpenStreetMap track so clients can
// animate the train along the line.

const fs = require('fs');
const net = require('net');
const path = require('path');
const zlib = require('zlib');

const NR_HOST = 'publicdatafeeds.networkrail.co.uk';
const NR_FEED_HOST = process.env.NR_FEED_HOST || NR_HOST; // override for local testing
const NR_PORT = Number(process.env.NR_FEED_PORT || 61618);
const TOPIC = '/topic/TRAIN_MVT_ALL_TOC';
// Rail Data Marketplace serves the same TRUST messages over Kafka (Confluent Cloud).
const KAFKA = {
  brokers: (process.env.RDM_KAFKA_BOOTSTRAP || '').split(',').map((s) => s.trim()).filter(Boolean),
  username: (process.env.RDM_KAFKA_USERNAME || '').trim(),
  password: (process.env.RDM_KAFKA_PASSWORD || '').trim(),
  topic: (process.env.RDM_KAFKA_TOPIC || '').trim(),
  group: (process.env.RDM_KAFKA_GROUP || '').trim(),
};
const useKafka = !!(KAFKA.brokers.length && KAFKA.username && KAFKA.password && KAFKA.topic && KAFKA.group);
const BBOX = { south: 53.25, west: -3.45, north: 53.60, east: -2.60 };
const REF_MAX_AGE = 7 * 24 * 3600 * 1000;
const UA = 'on-the-mersey (mersey.djbenjones.co.uk)';

const OPERATORS = {
  '64': { name: 'Merseyrail', color: '#e7b416' },
  '23': { name: 'Northern', color: '#2a5caa' },
  '71': { name: 'Transport for Wales', color: '#d0103a' },
  '65': { name: 'Avanti West Coast', color: '#2b7b7a' },
  '29': { name: 'London Northwestern', color: '#3f8f3a' },
  '20': { name: 'TransPennine Express', color: '#6b3fa0' },
  '28': { name: 'East Midlands Railway', color: '#7a2b52' },
};
const FREIGHT = { name: 'Freight', color: '#8a6a4a' };
const OTHER = { name: 'Other', color: '#6f7d88' };
const CLASS_NAMES = {
  0: 'Light locomotive', 1: 'Express passenger', 2: 'Stopping passenger', 3: 'Parcels / priority empty stock',
  4: 'Freight (75 mph)', 5: 'Empty coaching stock', 6: 'Freight (60 mph)', 7: 'Freight (45 mph)', 8: 'Freight (35 mph)', 9: 'Passenger',
};

function operatorFor(tocId, headcode) {
  if (OPERATORS[tocId]) return OPERATORS[tocId];
  if (/^[4678]/.test(headcode)) return FREIGHT;
  return OTHER;
}

const inBox = (lat, lon, pad = 0) => lat > BBOX.south - pad && lat < BBOX.north + pad && lon > BBOX.west - pad && lon < BBOX.east + pad;

module.exports = function createRail({ log, dataDir, onUpdate, onRemove, onStatus }) {
  const user = (process.env.NR_USERNAME || '').trim();
  const pass = (process.env.NR_PASSWORD || '').trim();
  const status = { configured: useKafka || !!(user && pass), source: useKafka ? 'Rail Data Marketplace' : 'Network Rail', connected: false, error: null, lastMessage: null, ready: false };
  const trains = new Map();

  let stanox = new Map(); // stanox -> { tiploc, name, lat, lon }
  let graph = null;

  /* ---------------- Reference data ---------------- */

  async function cachedFile(name, fetcher) {
    const file = path.join(dataDir, name);
    try {
      const st = fs.statSync(file);
      if (Date.now() - st.mtimeMs < REF_MAX_AGE) return fs.readFileSync(file, 'utf8');
    } catch {}
    try {
      const text = await fetcher();
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, text);
      return text;
    } catch (e) {
      if (fs.existsSync(file)) { log(`rail: ${name} refresh failed (${e.message}), using cached copy`); return fs.readFileSync(file, 'utf8'); }
      throw e;
    }
  }

  async function get(url, opts = {}) {
    const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
    return r;
  }

  // NaPTAN rail access nodes: ATCO code is 9100 + TIPLOC.
  async function loadNaptan() {
    const csv = await cachedFile('naptan-rail.csv', async () => (await get('https://naptan.api.dft.gov.uk/v1/access-nodes?dataFormat=csv&atcoAreaCodes=910')).text());
    const lines = csv.split(/\r?\n/);
    const head = parseCsvLine(lines[0]);
    const iAtco = head.indexOf('ATCOCode'), iName = head.indexOf('CommonName'), iLat = head.indexOf('Latitude'), iLon = head.indexOf('Longitude'), iStatus = head.indexOf('Status');
    const out = new Map();
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const c = parseCsvLine(lines[i]);
      if (!c[iAtco]?.startsWith('9100') || (iStatus >= 0 && c[iStatus] && c[iStatus] !== 'active')) continue;
      const lat = Number(c[iLat]), lon = Number(c[iLon]);
      if (!lat || !lon) continue;
      out.set(c[iAtco].slice(4), { name: c[iName].replace(/ Rail Station$/, ''), lat, lon });
    }
    return out;
  }

  // CORPUS maps STANOX (used by TRUST) to TIPLOC and a description.
  async function loadCorpus() {
    if (!(user && pass)) return loadCorpusXml();
    const text = await cachedFile('corpus.json', async () => {
      const r = await get(`https://${NR_HOST}/ntrod/SupportingFileAuthenticate?type=CORPUS`, {
        headers: { Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') },
      });
      const buf = Buffer.from(await r.arrayBuffer());
      return (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString('utf8');
    });
    return JSON.parse(text).TIPLOCDATA || [];
  }

  // Rail Data Marketplace only offers CORPUS as monthly NLCyyyymmdd.xml.gz files ("NWR CORPUS"),
  // downloaded by hand into the data directory. Use the newest one.
  function loadCorpusXml() {
    const files = fs.readdirSync(dataDir).filter((f) => /^NLC\d{8}\.xml(\.gz)?$/.test(f)).sort();
    if (!files.length) throw new Error(`no CORPUS file (NLCyyyymmdd.xml.gz from Rail Data Marketplace) in ${dataDir}`);
    const file = files[files.length - 1];
    let buf = fs.readFileSync(path.join(dataDir, file));
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    const xml = buf.toString('utf8');
    const field = (item, name) => {
      const m = item.match(new RegExp(`<(?:\\w+:)?${name}>([^<]*)<`));
      return m ? decodeXml(m[1]).trim() : '';
    };
    const rows = [];
    for (const m of xml.matchAll(/<(?:\w+:)?TSDBDataItem>([\s\S]*?)<\/(?:\w+:)?TSDBDataItem>/g)) {
      rows.push({ STANOX: field(m[1], 'NLCStanoxCode'), TIPLOC: field(m[1], 'NLCTiplocCode'), NLCDESC: field(m[1], 'NLCDescription') });
    }
    log(`rail: CORPUS from ${file} (${rows.length} rows)`);
    return rows;
  }

  async function loadTrack() {
    const q = `[out:json][timeout:90];way["railway"~"^(rail|subway|light_rail)$"]["service"!~"^(siding|yard)$"](${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east});out geom;`;
    const text = await cachedFile('track.json', async () => (await get('https://overpass-api.de/api/interpreter', {
      method: 'POST', body: new URLSearchParams({ data: q }),
    })).text());
    return buildGraph(JSON.parse(text).elements || []);
  }

  async function loadReference() {
    const naptan = await loadNaptan();
    const corpus = await loadCorpus();
    const map = new Map();
    for (const row of corpus) {
      const sx = String(row.STANOX || '').trim();
      const tiploc = String(row.TIPLOC || '').trim();
      if (!sx || !tiploc) continue;
      const loc = naptan.get(tiploc);
      const prev = map.get(sx);
      if (prev && prev.lat && !loc) continue; // prefer a TIPLOC we can place on the map
      map.set(sx, { tiploc, name: loc?.name || titleCase(row.NLCDESC || tiploc), lat: loc?.lat, lon: loc?.lon });
    }
    stanox = map;
    graph = await loadTrack();
    const inArea = [...map.values()].filter((s) => s.lat && inBox(s.lat, s.lon)).length;
    log(`rail: reference loaded (${map.size} STANOX, ${inArea} placed in area, ${graph.nodes.length} track nodes)`);
  }

  /* ---------------- Track routing ---------------- */

  function buildGraph(ways) {
    const index = new Map(); // "lat,lon" -> node id
    const nodes = []; // [lat, lon]
    const adj = [];
    const id = (p) => {
      const k = `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
      let n = index.get(k);
      if (n === undefined) { n = nodes.length; index.set(k, n); nodes.push([p.lat, p.lon]); adj.push([]); }
      return n;
    };
    for (const w of ways) {
      const g = w.geometry || [];
      for (let i = 1; i < g.length; i++) {
        const a = id(g[i - 1]), b = id(g[i]);
        const d = dist(nodes[a], nodes[b]);
        adj[a].push(b, d);
        adj[b].push(a, d);
      }
    }
    return { nodes, adj, cache: new Map() };
  }

  function nearestNode(lat, lon) {
    let best = -1, bd = Infinity;
    const { nodes } = graph;
    for (let i = 0; i < nodes.length; i++) {
      const dLat = nodes[i][0] - lat, dLon = (nodes[i][1] - lon) * 0.6;
      const d = dLat * dLat + dLon * dLon;
      if (d < bd) { bd = d; best = i; }
    }
    return Math.sqrt(bd) * 111000 < 600 ? best : -1;
  }

  function route(from, to) {
    const key = `${from.tiploc}>${to.tiploc}`;
    if (graph.cache.has(key)) return graph.cache.get(key);
    let result = [[from.lat, from.lon], [to.lat, to.lon]];
    const s = nearestNode(from.lat, from.lon), t = nearestNode(to.lat, to.lon);
    if (s >= 0 && t >= 0 && s !== t) {
      const p = dijkstra(s, t, dist([from.lat, from.lon], [to.lat, to.lon]) * 3 + 2000);
      if (p) result = simplify(p.map((n) => graph.nodes[n]));
    }
    graph.cache.set(key, result);
    return result;
  }

  function dijkstra(s, t, maxDist) {
    const { adj } = graph;
    const distTo = new Map([[s, 0]]), prev = new Map();
    const heap = [[0, s]];
    while (heap.length) {
      const [d, u] = heapPop(heap);
      if (u === t) break;
      if (d > (distTo.get(u) ?? Infinity) || d > maxDist) continue;
      const e = adj[u];
      for (let i = 0; i < e.length; i += 2) {
        const v = e[i], nd = d + e[i + 1];
        if (nd < (distTo.get(v) ?? Infinity)) { distTo.set(v, nd); prev.set(v, u); heapPush(heap, [nd, v]); }
      }
    }
    if (!prev.has(t)) return null;
    const out = [t];
    while (out[out.length - 1] !== s) out.push(prev.get(out[out.length - 1]));
    return out.reverse();
  }

  /* ---------------- Movements ---------------- */

  function fixTime(ms) {
    // TRUST timestamps are sometimes UK local time encoded as UTC; pull them back to real time.
    const now = Date.now();
    if (ms - now > 30 * 60 * 1000 && ms - now < 90 * 60 * 1000) return ms - 3600 * 1000;
    return ms;
  }

  function handleMovement(b) {
    const loc = stanox.get(b.loc_stanox);
    const next = b.next_report_stanox ? stanox.get(b.next_report_stanox) : null;
    const locIn = loc?.lat && inBox(loc.lat, loc.lon);
    const nextIn = next?.lat && inBox(next.lat, next.lon);
    const existing = trains.get(b.train_id);
    if (!locIn && !nextIn) {
      if (existing && loc) { trains.delete(b.train_id); onRemove([b.train_id]); }
      return;
    }
    const headcode = String(b.train_id).slice(2, 6);
    const op = operatorFor(b.toc_id, headcode);
    const t = fixTime(Number(b.actual_timestamp) || Date.now());
    const passing = b.planned_event_type === 'PASS' || b.event_type === 'PASS';
    const tr = existing || { id: b.train_id };
    Object.assign(tr, {
      headcode,
      operator: op.name,
      color: op.color,
      kind: CLASS_NAMES[headcode[0]] || 'Train',
      event: passing ? 'PASS' : b.event_type,
      at: loc?.name,
      atTime: t,
      platform: (b.platform || '').trim() || undefined,
      next: next?.name,
      variation: Number(b.timetable_variation) || 0,
      variationStatus: b.variation_status,
      terminated: b.train_terminated === 'true' || b.train_terminated === true,
      updated: Date.now(),
    });
    const runMin = Number(b.next_report_run_time);
    if (locIn && (b.event_type === 'DEPARTURE' || passing) && nextIn && next !== loc && !tr.terminated) {
      tr.path = route(loc, next);
      tr.fromT = t;
      tr.toT = t + Math.max(runMin || 1, 0.5) * 60000;
    } else if (locIn) {
      tr.path = [[loc.lat, loc.lon]];
      tr.fromT = tr.toT = t;
    } else if (!tr.path) {
      return; // reporting point we can't place and nothing known yet
    }
    trains.set(tr.id, tr);
    onUpdate(tr);
  }

  function handleFrame(body) {
    let msgs;
    try { msgs = JSON.parse(body); } catch { return; }
    status.lastMessage = Date.now();
    for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
      const type = m.header?.msg_type;
      if (type === '0003') handleMovement(m.body);
      else if (type === '0002' && trains.has(m.body?.train_id)) { trains.delete(m.body.train_id); onRemove([m.body.train_id]); }
    }
  }

  function prune() {
    const now = Date.now();
    const gone = [];
    for (const [id, tr] of trains) {
      const idle = now - tr.updated;
      if ((tr.terminated && idle > 3 * 60000) || idle > 25 * 60000) { trains.delete(id); gone.push(id); }
    }
    if (gone.length) onRemove(gone);
  }

  /* ---------------- STOMP ---------------- */

  let backoff = 5000;
  function connect() {
    let buf = '';
    let lastData = Date.now();
    const sock = net.connect(NR_PORT, NR_FEED_HOST);
    sock.setEncoding('utf8');
    const frame = (cmd, headers, body = '') => sock.write(`${cmd}\n${Object.entries(headers).map(([k, v]) => `${k}:${v}`).join('\n')}\n\n${body}\0`);
    const hb = setInterval(() => {
      if (Date.now() - lastData > 70000) { log('rail: feed silent, reconnecting'); sock.destroy(); return; }
      sock.write('\n');
    }, 15000);
    sock.on('connect', () => {
      frame('CONNECT', { 'accept-version': '1.2', host: '/', login: user, passcode: pass, 'heart-beat': '15000,15000', 'client-id': `${user}-mersey` });
    });
    sock.on('data', (chunk) => {
      lastData = Date.now();
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const raw = buf.slice(0, i).replace(/^[\r\n]+/, '');
        buf = buf.slice(i + 1);
        const sep = raw.indexOf('\n\n');
        const head = raw.slice(0, sep < 0 ? raw.length : sep).split('\n');
        const body = sep < 0 ? '' : raw.slice(sep + 2);
        const cmd = head[0];
        if (cmd === 'CONNECTED') {
          status.connected = true; status.error = null; backoff = 5000;
          frame('SUBSCRIBE', { destination: TOPIC, id: '1', ack: 'auto' });
          log('rail: connected to Network Rail feed');
          onStatus();
        } else if (cmd === 'MESSAGE') {
          handleFrame(body);
        } else if (cmd === 'ERROR') {
          const msg = head.find((h) => h.startsWith('message:'))?.slice(8) || body.slice(0, 200);
          status.error = msg.trim();
          log('rail: feed error:', status.error);
        }
      }
    });
    sock.on('error', (e) => { status.error = e.message; });
    sock.on('close', () => {
      clearInterval(hb);
      status.connected = false;
      onStatus();
      log(`rail: feed closed; retry in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 10 * 60 * 1000);
    });
  }

  /* ---------------- Kafka (Rail Data Marketplace) ---------------- */

  async function connectKafka() {
    const { Kafka, logLevel } = require('kafkajs');
    const kafka = new Kafka({
      clientId: 'on-the-mersey',
      brokers: KAFKA.brokers,
      ssl: true,
      sasl: { mechanism: 'plain', username: KAFKA.username, password: KAFKA.password },
      logLevel: logLevel.WARN,
      logCreator: () => ({ level, log: e }) => { if (level <= logLevel.WARN) log(`rail: kafka ${e.message}`); },
      retry: { retries: Number.MAX_SAFE_INTEGER, initialRetryTime: 5000, maxRetryTime: 10 * 60 * 1000 },
    });
    const consumer = kafka.consumer({ groupId: KAFKA.group });
    consumer.on(consumer.events.GROUP_JOIN, () => {
      status.connected = true; status.error = null;
      log('rail: connected to Rail Data Marketplace feed');
      onStatus();
    });
    consumer.on(consumer.events.DISCONNECT, () => { status.connected = false; onStatus(); });
    consumer.on(consumer.events.CRASH, ({ payload }) => {
      status.connected = false; status.error = payload.error?.message || 'consumer crashed';
      log('rail: kafka crash:', status.error);
      onStatus();
    });
    await consumer.connect();
    // Only live positions matter, so skip any backlog left from while we were down.
    await consumer.subscribe({ topic: KAFKA.topic, fromBeginning: false });
    await consumer.run({
      eachMessage: async ({ message }) => { if (message.value) handleFrame(message.value.toString('utf8')); },
    });
  }

  async function start() {
    if (!status.configured) { status.error = 'No rail feed credentials (RDM_KAFKA_* or NR_USERNAME / NR_PASSWORD)'; log('rail: disabled (no rail feed credentials)'); return; }
    for (let attempt = 0; ; attempt++) {
      try { await loadReference(); break; } catch (e) {
        status.error = `Reference data: ${e.message}`;
        log('rail: reference load failed:', e.message);
        await new Promise((r) => setTimeout(r, Math.min(60000 * 2 ** attempt, 30 * 60000)));
      }
    }
    status.ready = true;
    setInterval(prune, 60000);
    setInterval(() => loadReference().catch((e) => log('rail: reference refresh failed:', e.message)), 24 * 3600 * 1000);
    if (!useKafka) return connect();
    for (let attempt = 0; ; attempt++) {
      try { await connectKafka(); return; } catch (e) {
        status.error = e.message;
        log('rail: kafka connect failed:', e.message);
        await new Promise((r) => setTimeout(r, Math.min(30000 * 2 ** attempt, 10 * 60000)));
      }
    }
  }

  return {
    start,
    status: () => ({ ...status, trains: trains.size }),
    list: () => [...trains.values()],
    _test: { handleFrame, setReference: (s, g) => { stanox = s; graph = buildGraph(g); }, trains },
  };
};

/* ---------------- helpers ---------------- */

function dist(a, b) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Drop points that sit almost on the straight line between their neighbours (~5 m tolerance).
function simplify(pts) {
  if (pts.length < 3) return pts.map((p) => [+p[0].toFixed(5), +p[1].toFixed(5)]);
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1], b = pts[i], c = pts[i + 1];
    const ab = dist(a, b), bc = dist(b, c), ac = dist(a, c);
    if (ab + bc - ac > 0.5 || ab > 400) out.push(b);
  }
  out.push(pts[pts.length - 1]);
  return out.map((p) => [+p[0].toFixed(5), +p[1].toFixed(5)]);
}

function heapPush(h, x) {
  h.push(x);
  let i = h.length - 1;
  while (i > 0) { const p = (i - 1) >> 1; if (h[p][0] <= h[i][0]) break; [h[p], h[i]] = [h[i], h[p]]; i = p; }
}
function heapPop(h) {
  const top = h[0], last = h.pop();
  if (h.length) {
    h[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < h.length && h[l][0] < h[m][0]) m = l;
      if (r < h.length && h[r][0] < h[m][0]) m = r;
      if (m === i) break;
      [h[m], h[i]] = [h[i], h[m]]; i = m;
    }
  }
  return top;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

function decodeXml(s) {
  return s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]);
}

function titleCase(s) {
  return String(s).toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}
