'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createShips = require('../ships');

const BBOX = { south: 53.28, west: -3.40, north: 53.56, east: -2.65 };
const position = (over = {}) => ({ lat: 53.38, lon: -2.99, sog: 10, cog: 348.2, heading: 350, nav_status: 0, msg_type: 1, ts: '2026-12-30T14:39:38Z', license: '1', plausibility: 'high', flags: [], ...over });
const row = (mmsi, pos, stat) => ({ mmsi, position: position(pos), ...(stat ? { static: stat } : {}) });
const reply = (body, status = 200, headers = {}) => async () => new Response(JSON.stringify(body), { status, headers });

test('maps a Pelyr vessel to the shape the site uses', () => {
  const v = createShips.normalise(row(235014278, {}, { name: 'ROYAL DAFFODIL', type: 60, imo: 9, callsign: 'ABCD', dest: 'LIVERPOOL', draught: 2.5, length: 47, beam: 12 }));
  assert.deepEqual(v, {
    mmsi: 235014278,
    position: { lat: 53.38, lon: -2.99, sog: 10, cog: 348.2, heading: 350, navStatus: 0, classB: false, updated: Date.parse('2026-12-30T14:39:38Z') },
    info: { name: 'ROYAL DAFFODIL', type: 60, imo: 9, callsign: 'ABCD', destination: 'LIVERPOOL', draught: 2.5, length: 47, beam: 12 },
  });
});

test('copes with null fields and no static record', () => {
  const v = createShips.normalise(row(235014278, { sog: null, cog: null, heading: null, nav_status: null, msg_type: 18 }));
  assert.equal(v.position.sog, undefined);
  assert.equal(v.position.heading, undefined);
  assert.equal(v.position.navStatus, undefined);
  assert.equal(v.position.classB, true);
  assert.deepEqual(v.info, {});
});

test('drops AIS "not available" values', () => {
  const v = createShips.normalise(row(235014278, { sog: 102.3, cog: 360, heading: 511 }));
  assert.equal(v.position.sog, undefined);
  assert.equal(v.position.cog, undefined);
  assert.equal(v.position.heading, undefined);
});

test('ignores buoys, aircraft, beacons, handhelds and implausible positions', () => {
  for (const mmsi of [992351000, 111232500, 970123456, 823512345]) assert.equal(createShips.normalise(row(mmsi)), null, String(mmsi));
  assert.equal(createShips.normalise(row(235014278, { plausibility: 'low' })), null);
  assert.equal(createShips.normalise(row(235014278, { lat: null })), null);
});

test('sends the key in the header, never the URL', async () => {
  let seen;
  const ships = createShips({ apiKey: ' pk_test ', bbox: BBOX, fetch: async (url, opts) => { seen = { url, opts }; return reply({ vessels: [row(235014278), row(992351000)] })(); } });
  const list = await ships.fetch();
  assert.equal(list.length, 1);
  assert.ok(!seen.url.includes('pk_test'));
  assert.ok(seen.url.includes('bbox=-3.4,53.28,-2.65,53.56'));
  assert.equal(seen.opts.headers.Authorization, 'Bearer pk_test');
});

test('reports a rejected key and honours Retry-After', async () => {
  await assert.rejects(createShips({ apiKey: 'x', bbox: BBOX, fetch: reply({}, 401) }).fetch(), /key was rejected/);
  await assert.rejects(createShips({ apiKey: 'x', bbox: BBOX, fetch: reply({}, 429, { 'Retry-After': '90' }) }).fetch(), (e) => e.retryAfterMs === 90000);
  await assert.rejects(createShips({ apiKey: 'x', bbox: BBOX, fetch: reply({ oops: 1 }) }).fetch(), /unexpected response/);
});
