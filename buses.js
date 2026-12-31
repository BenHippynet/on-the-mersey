'use strict';

// Live bus positions from the DfT Bus Open Data Service (SIRI-VM).
// https://data.bus-data.dft.gov.uk — free API key, data under the Open Government Licence.

const BBOX = { south: 53.28, west: -3.40, north: 53.56, east: -2.65 };
const FRESH_MS = 5 * 60 * 1000; // vehicles that haven't reported for this long are parked or off service

// BODS operator refs are National Operator Codes. Unknown codes fall back to the code itself.
const OPERATORS = {
  AMSY: { name: 'Arriva', color: '#00a6b6' },
  ANWE: { name: 'Arriva', color: '#00a6b6' },
  SCMY: { name: 'Stagecoach', color: '#1d4f91' },
  MNSC: { name: 'Stagecoach', color: '#1d4f91' },
  HUYT: { name: 'Huyton Travel', color: '#7a3e9d' },
  ALSC: { name: "Al's Coaches", color: '#b4532a' },
  WBTR: { name: "Warrington's Own Buses", color: '#c8102e' },
  ASHT: { name: 'Ashcroft Travel', color: '#4d7c0f' },
  BNGN: { name: 'Bee Network', color: '#e4a700' },
  BNSM: { name: 'Bee Network', color: '#e4a700' },
};
const OTHER = { color: '#6f7d88' };

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  return m ? m[1] : undefined;
};
const unescape = (s) => s && s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
// Stop names arrive as e.g. "Dominick_House".
const place = (s) => unescape(s)?.replace(/_/g, ' ').trim() || undefined;

function parseSiriVm(xml, now = Date.now()) {
  const byVehicle = new Map();
  for (const m of xml.matchAll(/<VehicleActivity>([\s\S]*?)<\/VehicleActivity>/g)) {
    const va = m[1];
    const lat = Number(tag(va, 'Latitude'));
    const lon = Number(tag(va, 'Longitude'));
    const recorded = Date.parse(tag(va, 'RecordedAtTime'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(now - recorded < FRESH_MS)) continue;
    const opRef = tag(va, 'OperatorRef') || '';
    const id = `${opRef}:${tag(va, 'VehicleRef') || tag(va, 'VehicleUniqueId') || `${lat},${lon}`}`;
    const prev = byVehicle.get(id);
    if (prev && prev.updated >= recorded) continue;
    const known = OPERATORS[opRef];
    const op = known || { ...OTHER, name: opRef || 'Unknown operator' };
    const bearing = Number(tag(va, 'Bearing'));
    byVehicle.set(id, {
      id,
      line: unescape(tag(va, 'PublishedLineName') || tag(va, 'LineRef')) || '?',
      operator: op.name,
      color: op.color,
      origin: place(tag(va, 'OriginName')),
      destination: place(tag(va, 'DestinationName')),
      lat: +lat.toFixed(5),
      lon: +lon.toFixed(5),
      bearing: Number.isFinite(bearing) && bearing >= 0 && bearing < 360 ? bearing : undefined,
      updated: recorded,
      unknownOperator: known ? undefined : opRef || undefined,
    });
  }
  return [...byVehicle.values()];
}

module.exports = function createBuses({ apiKey, log }) {
  const key = (apiKey || '').trim();
  const base = 'https://data.bus-data.dft.gov.uk/api/v1';
  const url = `${base}/datafeed/?boundingBox=${BBOX.west},${BBOX.south},${BBOX.east},${BBOX.north}&api_key=${encodeURIComponent(key)}`;
  const opts = () => ({ headers: { 'User-Agent': 'on-the-mersey (mersey.djbenjones.co.uk)' }, signal: AbortSignal.timeout(20000) });

  // Names for operator codes not in the table, looked up once each from BODS timetable datasets.
  const looked = new Set();
  function lookupOperator(noc) {
    if (looked.has(noc) || !/^[A-Z0-9]{2,6}$/.test(noc)) return;
    looked.add(noc);
    fetch(`${base}/dataset/?noc=${noc}&limit=1&api_key=${encodeURIComponent(key)}`, opts())
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const name = d?.results?.[0]?.operatorName;
        if (name) {
          // Reuse the brand colour when it's another depot of a known operator.
          const brand = Object.values(OPERATORS).find((o) => o.name === name || name.startsWith(`${o.name} `));
          OPERATORS[noc] = { name: brand?.name || name, color: brand?.color || OTHER.color };
          log?.(`buses: operator ${noc} is ${name}`);
        }
      })
      .catch(() => {});
  }

  return {
    configured: !!key,
    async fetch() {
      if (!key) return { configured: false, buses: [] };
      const r = await fetch(url, opts());
      if (!r.ok) throw new Error(`BODS ${r.status}`);
      const buses = parseSiriVm(await r.text());
      for (const b of buses) if (b.unknownOperator) { lookupOperator(b.unknownOperator); delete b.unknownOperator; }
      return { configured: true, fetched: Date.now(), buses };
    },
  };
};
module.exports.parseSiriVm = parseSiriVm;
