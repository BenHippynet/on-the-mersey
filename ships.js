'use strict';

// Live ship positions from Pelyr (https://pelyr.com), polled over HTTPS.
// The free plan is non-commercial, allows 2 requests a minute, needs a visible credit, and
// forbids handing the raw positions on, so don't add an endpoint that returns them as data.

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const below = (v, limit) => (num(v) < limit ? v : undefined); // AIS uses out-of-range values for "not available"
const text = (s) => (typeof s === 'string' ? s.replace(/@+$/, '').trim() : '') || undefined;

// Ships are MID (201-775) + 6 digits; 98 + MID is a craft belonging to a parent ship. Everything
// else in the feed is a buoy, aircraft, beacon or handheld radio.
const isShip = (mmsi) => /^(98)?([2-6]\d\d|7[0-6]\d|77[0-5])\d+$/.test(mmsi) && String(mmsi).length === 9;

function normalise({ mmsi, position: p, static: s }) {
  const lat = num(p?.lat), lon = num(p?.lon), updated = Date.parse(p?.ts);
  if (!isShip(mmsi) || lat === undefined || lon === undefined || !updated || p.plausibility === 'low') return null;
  const info = {
    name: text(s?.name), type: num(s?.type), imo: num(s?.imo), callsign: text(s?.callsign), destination: text(s?.dest),
    draught: num(s?.draught), length: num(s?.length), beam: num(s?.beam),
  };
  for (const k of Object.keys(info)) if (!info[k]) delete info[k];
  return {
    mmsi,
    position: {
      lat, lon,
      sog: below(p.sog, 102.3),
      cog: below(p.cog, 360),
      heading: below(p.heading, 360),
      navStatus: num(p.nav_status),
      classB: [18, 19, 24].includes(p.msg_type),
      updated,
    },
    info,
  };
}

module.exports = function createShips({ apiKey, bbox, fetch: get = fetch }) {
  const key = (apiKey || '').trim();
  const url = `https://api.pelyr.com/v1/vessels?bbox=${bbox.west},${bbox.south},${bbox.east},${bbox.north}&max=1000`;
  return {
    configured: !!key,
    async fetch() {
      const r = await get(url, {
        headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'on-the-mersey (mersey.djbenjones.co.uk)' },
        signal: AbortSignal.timeout(20000),
      });
      if (r.status === 401 || r.status === 403) throw new Error('Pelyr API key was rejected');
      if (!r.ok) throw Object.assign(new Error(`Pelyr ${r.status}`), { retryAfterMs: Number(r.headers.get('retry-after')) * 1000 || undefined });
      const d = await r.json();
      if (!Array.isArray(d.vessels)) throw new Error('unexpected response from Pelyr');
      return d.vessels.map(normalise).filter(Boolean);
    },
  };
};
module.exports.normalise = normalise;
