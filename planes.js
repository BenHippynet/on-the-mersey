'use strict';

// Live aircraft from community ADS-B networks: adsb.lol (ODbL), falling back to adsb.fi.
// Both serve the readsb JSON format and need no key.

const CENTRE = { lat: 53.42, lon: -3.02 };
const RADIUS_NM = 25; // covers the map area, including Liverpool John Lennon Airport
const SOURCES = [
  { name: 'adsb.lol', url: `https://api.adsb.lol/v2/point/${CENTRE.lat}/${CENTRE.lon}/${RADIUS_NM}` },
  { name: 'adsb.fi', url: `https://opendata.adsb.fi/api/v3/lat/${CENTRE.lat}/lon/${CENTRE.lon}/dist/${RADIUS_NM}` },
];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function normalise(ac, now) {
  const lat = num(ac.lat), lon = num(ac.lon);
  if (lat === undefined || lon === undefined) return null;
  const onGround = ac.alt_baro === 'ground';
  const height = num(ac.alt_geom) ?? num(ac.alt_baro);
  return {
    hex: ac.hex,
    callsign: (ac.flight || '').trim() || undefined,
    reg: ac.r || undefined,
    type: ac.t || undefined,
    desc: ac.desc || undefined,
    lat, lon,
    // GPS height reads more naturally than pressure altitude, which dips below zero on high-pressure days.
    alt: onGround ? 0 : height === undefined ? undefined : Math.max(height, 0),
    onGround,
    gs: num(ac.gs), // knots
    track: num(ac.track) ?? num(ac.true_heading),
    vrate: num(ac.baro_rate) ?? num(ac.geom_rate), // ft/min
    squawk: ac.squawk || undefined,
    category: ac.category || undefined,
    // Position timestamp, so the browser can dead-reckon from the right moment.
    at: now - (num(ac.seen_pos) ?? num(ac.seen) ?? 0) * 1000,
  };
}

module.exports = function createPlanes() {
  const restUntil = new Map(); // source name -> time it may be asked again after rate limiting us
  return {
    async fetch() {
      let lastError;
      const now = Date.now();
      const ready = SOURCES.filter((s) => !(restUntil.get(s.name) > now));
      for (const s of ready.length ? ready : SOURCES) {
        try {
          const r = await fetch(s.url, { headers: { 'User-Agent': 'on-the-mersey (mersey.djbenjones.co.uk)' }, signal: AbortSignal.timeout(6000) });
          if (r.status === 429) restUntil.set(s.name, Date.now() + 60 * 1000);
          if (!r.ok) throw new Error(`${s.name} ${r.status}`);
          const d = await r.json();
          const fetched = Date.now();
          const planes = (d.ac || d.aircraft || []).map((ac) => normalise(ac, fetched)).filter(Boolean);
          return { source: s.name, fetched, planes };
        } catch (e) { lastError = e; }
      }
      throw lastError;
    },
  };
};
