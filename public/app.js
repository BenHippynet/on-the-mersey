/* On the Mersey: live map client */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const isDark = () => {
    const t = document.documentElement.dataset.theme;
    return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  };
  const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const compass = (d) => (d == null ? '' : COMPASS[Math.round(d / 22.5) % 16]);
  const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const ago = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min ago`;
  };

  /* ------------------------------------------------------------------ */
  /* Map                                                                 */
  /* ------------------------------------------------------------------ */

  const map = L.map('map', { zoomControl: false, attributionControl: true, minZoom: 9, maxZoom: 17 })
    .fitBounds([[53.33, -3.22], [53.47, -2.72]]);
  L.control.zoom({ position: 'topright' }).addTo(map);
  L.control.scale({ position: 'bottomright', imperial: false, metric: true }).addTo(map);

  const esri = (name) => L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${name}/MapServer/tile/{z}/{y}/{x}`, {
    maxNativeZoom: 16, maxZoom: 20, attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
  });
  const baseLight = L.layerGroup([esri('World_Light_Gray_Base'), esri('World_Light_Gray_Reference')]);
  const baseDark = L.layerGroup([esri('World_Dark_Gray_Base'), esri('World_Dark_Gray_Reference')]);
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' });
  const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Imagery &copy; Esri' });
  const autoBase = L.layerGroup();
  const syncAutoBase = () => {
    autoBase.clearLayers();
    autoBase.addLayer(isDark() ? baseDark : baseLight);
  };
  syncAutoBase();
  autoBase.addTo(map);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { syncAutoBase(); drawTide(); });

  const seamarks = L.tileLayer('https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '<a href="https://www.openseamap.org">OpenSeaMap</a>' });
  const radar = L.layerGroup();
  const wind = L.layerGroup();
  const trails = L.layerGroup().addTo(map);
  const ships = L.layerGroup([], { attribution: 'AIS data from <a href="https://pelyr.com">Pelyr (pelyr.com)</a>, <a href="https://pelyr.com/pelyr-data-license">Pelyr Data Licence 2.0</a>' }).addTo(map);
  const trainsLayer = L.layerGroup();
  const busesLayer = L.layerGroup();
  const planesLayer = L.layerGroup();

  L.control.layers(
    { 'Chart (auto light/dark)': autoBase, 'OpenStreetMap': osm, Satellite: satellite },
    { 'Vessels': ships, 'Vessel tracks': trails, 'Trains': trainsLayer, 'Buses': busesLayer, 'Planes': planesLayer, 'Rain radar': radar, 'Wind': wind, 'Seamarks & buoys': seamarks },
    { position: 'topright', collapsed: matchMedia('(max-width: 760px)').matches },
  ).addTo(map);
  rememberLayer(wind, 'wind');
  rememberLayer(seamarks, 'seamarks');
  rememberLayer(radar, 'radar');

  /* ------------------------------------------------------------------ */
  /* Vessel types                                                        */
  /* ------------------------------------------------------------------ */

  const CATS = {
    passenger: { label: 'Passenger / ferry', color: '#2563eb' },
    cargo: { label: 'Cargo', color: '#2f8a5b' },
    tanker: { label: 'Tanker', color: '#c0392b' },
    tug: { label: 'Tug / pilot / service', color: '#d97706' },
    fishing: { label: 'Fishing', color: '#8b5cf6' },
    leisure: { label: 'Sailing / pleasure', color: '#db2777' },
    hsc: { label: 'High speed', color: '#0891b2' },
    other: { label: 'Other / unknown', color: '#7b8a96' },
  };
  function category(t) {
    if (!t) return 'other';
    if (t >= 60 && t <= 69) return 'passenger';
    if (t >= 70 && t <= 79) return 'cargo';
    if (t >= 80 && t <= 89) return 'tanker';
    if (t >= 40 && t <= 49) return 'hsc';
    if (t === 30) return 'fishing';
    if (t === 36 || t === 37) return 'leisure';
    if ([31, 32, 33, 34, 50, 51, 52, 53, 54, 55, 58].includes(t)) return 'tug';
    return 'other';
  }
  const TYPE_NAMES = {
    30: 'Fishing', 31: 'Towing', 32: 'Towing (large)', 33: 'Dredger', 34: 'Diving ops', 35: 'Military', 36: 'Sailing', 37: 'Pleasure craft',
    50: 'Pilot vessel', 51: 'Search & rescue', 52: 'Tug', 53: 'Port tender', 54: 'Anti-pollution', 55: 'Law enforcement', 58: 'Medical transport',
  };
  function typeName(t) {
    if (!t) return 'Unknown type';
    if (TYPE_NAMES[t]) return TYPE_NAMES[t];
    const c = category(t);
    return { passenger: 'Passenger', cargo: 'Cargo', tanker: 'Tanker', hsc: 'High speed craft', fishing: 'Fishing' }[c] || `Type ${t}`;
  }
  const NAV = ['Under way (engine)', 'At anchor', 'Not under command', 'Restricted manoeuvrability', 'Constrained by draught', 'Moored', 'Aground', 'Engaged in fishing', 'Under way (sail)'];

  $('legend').innerHTML = Object.values(CATS).map((c) => `<li><i style="background:${c.color}"></i>${c.label}</li>`).join('');

  /* ------------------------------------------------------------------ */
  /* Vessels                                                             */
  /* ------------------------------------------------------------------ */

  const vessels = new Map(); // mmsi -> { data, marker, trail }
  let selected = null;

  const moving = (v) => v.sog != null && v.sog >= 0.5 && v.navStatus !== 1 && v.navStatus !== 5;

  function iconFor(v) {
    const color = CATS[category(v.type)].color;
    const big = (v.length || 0) >= 100 ? 1.35 : (v.length || 0) >= 40 ? 1.12 : 1;
    const stroke = selected === v.mmsi ? css('--accent') : '#ffffff';
    const sw = selected === v.mmsi ? 2.5 : 1.2;
    let svg;
    if (moving(v)) {
      const rot = v.heading ?? v.cog ?? 0;
      const s = 26 * big;
      svg = `<svg width="${s}" height="${s}" viewBox="-13 -13 26 26" style="transform:rotate(${rot}deg)"><path d="M0-11 6 8 0 4.5-6 8Z" fill="${color}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/></svg>`;
      return L.divIcon({ className: 'vessel-icon', html: svg, iconSize: [s, s], iconAnchor: [s / 2, s / 2] });
    }
    const s = 14 * big;
    const rot = v.heading ?? 0;
    svg = v.heading != null
      ? `<svg width="${s}" height="${s}" viewBox="-7 -7 14 14" style="transform:rotate(${rot}deg)"><path d="M0-6 4 0 4 5.5-4 5.5-4 0Z" fill="${color}" stroke="${stroke}" stroke-width="${sw}"/></svg>`
      : `<svg width="${s}" height="${s}" viewBox="-7 -7 14 14"><circle r="5" fill="${color}" stroke="${stroke}" stroke-width="${sw}"/></svg>`;
    return L.divIcon({ className: 'vessel-icon', html: svg, iconSize: [s, s], iconAnchor: [s / 2, s / 2] });
  }

  function popupHtml(v) {
    const cat = CATS[category(v.type)];
    const rows = [
      ['Speed', v.sog != null ? `${v.sog.toFixed(1)} kn` : '–'],
      ['Course', v.cog != null ? `${Math.round(v.cog)}° ${compass(v.cog)}` : '–'],
      ['Heading', v.heading != null ? `${v.heading}°` : '–'],
      ['Status', NAV[v.navStatus] || '–'],
      ['Destination', v.destination || '–'],
      ['Size', v.length ? `${v.length} × ${v.beam || '?'} m` : '–'],
      ['Draught', v.draught ? `${v.draught} m` : '–'],
      ['MMSI', v.mmsi],
      ['IMO', v.imo || '–'],
      ['Call sign', v.callsign || '–'],
      ['Last seen', v.updated ? ago(v.updated) : '–'],
    ];
    return `<div class="vp">
      <h3>${esc(v.name || `MMSI ${v.mmsi}`)}</h3>
      <div class="ty" style="color:${cat.color}">${esc(typeName(v.type))}${v.classB ? ' · Class B' : ''}</div>
      <dl>${rows.map(([k, val]) => `<dt>${k}</dt><dd>${esc(val)}</dd>`).join('')}</dl>
      <div class="links">
        <a href="https://www.marinetraffic.com/en/ais/details/ships/mmsi:${v.mmsi}" target="_blank" rel="noopener">MarineTraffic ↗</a>
        <a href="https://www.vesselfinder.com/vessels/details/${v.mmsi}" target="_blank" rel="noopener">VesselFinder ↗</a>
      </div></div>`;
  }

  function upsert(v) {
    if (v.lat == null || v.lon == null) return;
    let e = vessels.get(v.mmsi);
    if (!e) {
      const marker = L.marker([v.lat, v.lon], { icon: iconFor(v), riseOnHover: true, keyboard: false })
        .bindPopup('', { autoPan: true, maxWidth: 300 })
        .on('popupopen', () => { select(v.mmsi, false); })
        .on('popupclose', () => { if (selected === v.mmsi) select(null, false); });
      const trail = L.polyline([], { color: CATS[category(v.type)].color, weight: 2, opacity: 0.55, dashArray: '3 4', interactive: false });
      e = { marker, trail };
      vessels.set(v.mmsi, e);
      ships.addLayer(marker);
      trails.addLayer(trail);
    }
    e.data = v;
    e.marker.setLatLng([v.lat, v.lon]);
    e.marker.setIcon(iconFor(v));
    e.trail.setLatLngs(v.trail || []);
    e.trail.setStyle({ color: CATS[category(v.type)].color });
    const label = v.name || '';
    if (label && map.getZoom() >= 13) {
      if (!e.marker.getTooltip()) e.marker.bindTooltip(esc(label), { permanent: true, direction: 'right', offset: [10, 0], className: 'vessel-label' });
      else e.marker.setTooltipContent(esc(label));
    }
    if (e.marker.isPopupOpen()) e.marker.setPopupContent(popupHtml(v));
    else e.marker.getPopup().setContent(popupHtml(v));
  }

  function remove(mmsi) {
    const e = vessels.get(mmsi);
    if (!e) return;
    ships.removeLayer(e.marker);
    trails.removeLayer(e.trail);
    vessels.delete(mmsi);
  }

  map.on('zoomend', () => {
    const show = map.getZoom() >= 13;
    for (const e of vessels.values()) {
      if (show && e.data.name && !e.marker.getTooltip()) e.marker.bindTooltip(esc(e.data.name), { permanent: true, direction: 'right', offset: [10, 0], className: 'vessel-label' });
      if (!show && e.marker.getTooltip()) e.marker.unbindTooltip();
    }
  });

  function select(mmsi, fly = true) {
    const prev = selected;
    selected = mmsi;
    for (const id of [prev, mmsi]) { const e = vessels.get(id); if (e) e.marker.setIcon(iconFor(e.data)); }
    if (mmsi != null && fly) {
      const e = vessels.get(mmsi);
      if (e) {
        map.flyTo(e.marker.getLatLng(), Math.max(map.getZoom(), 14), { duration: 0.8 });
        e.marker.openPopup();
        if (matchMedia('(max-width: 760px)').matches) setPanel(false);
      }
    }
    renderList();
  }

  let listTimer = null;
  function scheduleList() { if (!listTimer) listTimer = setTimeout(() => { listTimer = null; renderList(); }, 400); }

  function renderList() {
    const q = $('v-search').value.trim().toLowerCase();
    const onlyMoving = $('v-moving').checked;
    const all = [...vessels.values()].map((e) => e.data);
    const list = all
      .filter((v) => (!onlyMoving || moving(v)) && (!q || (v.name || '').toLowerCase().includes(q) || String(v.mmsi).includes(q)))
      .sort((a, b) => (moving(b) - moving(a)) || (b.sog || 0) - (a.sog || 0) || (a.name || 'ZZZ').localeCompare(b.name || 'ZZZ'));
    $('v-count').textContent = all.length;
    $('v-list').innerHTML = list.length
      ? list.map((v) => {
          const c = CATS[category(v.type)];
          const status = moving(v) ? `${compass(v.cog)} ${v.destination ? '→ ' + esc(v.destination) : ''}` : esc(NAV[v.navStatus] || 'Stationary');
          return `<li tabindex="0" data-mmsi="${v.mmsi}" class="${selected === v.mmsi ? 'sel' : ''}">
            <span class="sw" style="background:${c.color}"></span>
            <span style="min-width:0"><div class="nm">${esc(v.name || `MMSI ${v.mmsi}`)}</div><div class="ty">${esc(typeName(v.type))} · ${status}</div></span>
            <span class="sp">${v.sog != null ? v.sog.toFixed(1) : '–'}<small>kn</small></span></li>`;
        }).join('')
      : `<li class="empty" style="cursor:default">${all.length ? 'No vessels match.' : 'Waiting for ships to report…'}</li>`;
  }
  $('v-list').addEventListener('click', (ev) => { const li = ev.target.closest('li[data-mmsi]'); if (li) select(Number(li.dataset.mmsi)); });
  $('v-list').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { const li = ev.target.closest('li[data-mmsi]'); if (li) select(Number(li.dataset.mmsi)); } });
  $('v-search').addEventListener('input', renderList);
  $('v-moving').addEventListener('change', renderList);

  /* ------------------------------------------------------------------ */
  /* Trains                                                              */
  /* ------------------------------------------------------------------ */

  const trainsById = new Map(); // id -> { data, marker, cum }
  let clockOffset = 0; // server time minus local time
  let railStatus = null;

  // Overlay choices are remembered per browser; a panel block, if any, shows while its layer is on.
  function rememberLayer(layer, key, { on = false, blockId, onToggle } = {}) {
    let saved = null;
    try { saved = localStorage.getItem(`mersey.${key}`); } catch {}
    if (saved ? saved === 'on' : on) map.addLayer(layer);
    const sync = () => { if (blockId) $(blockId).hidden = !map.hasLayer(layer); };
    map.on('overlayadd overlayremove', (e) => {
      if (e.layer !== layer) return;
      try { localStorage.setItem(`mersey.${key}`, e.type === 'overlayadd' ? 'on' : 'off'); } catch {}
      sync();
      onToggle?.(e.type === 'overlayadd');
    });
    sync();
  }
  const flyToMarker = (marker) => {
    map.flyTo(marker.getLatLng(), Math.max(map.getZoom(), 14), { duration: 0.8 });
    marker.openPopup();
    if (matchMedia('(max-width: 760px)').matches) setPanel(false);
  };

  rememberLayer(trainsLayer, 'trains', { blockId: 'trains-block', onToggle: () => renderTrains() });

  function lateText(t) {
    if (t.variationStatus === 'EARLY') return { text: `${t.variation} early`, cls: 'ok' };
    if (t.variationStatus === 'LATE' || t.variationStatus === 'OFF ROUTE') return t.variationStatus === 'OFF ROUTE' ? { text: 'Off route', cls: 'bad' } : { text: `${t.variation} late`, cls: t.variation >= 5 ? 'bad' : 'warn' };
    return { text: 'On time', cls: 'ok' };
  }

  function trainPopup(t) {
    const late = lateText(t);
    const verb = { ARRIVAL: 'Arrived at', DEPARTURE: 'Departed', PASS: 'Passed' }[t.event] || 'At';
    return `<div class="vp">
      <h3>${esc(t.headcode)}</h3>
      <div class="ty" style="color:${t.color}">${esc(t.operator)} · ${esc(t.kind)}</div>
      <dl>
        <dt>${verb}</dt><dd>${esc(t.at || '–')} ${t.atTime ? hhmm(t.atTime) : ''}${t.platform ? ` · plat ${esc(t.platform)}` : ''}</dd>
        <dt>Next</dt><dd>${esc(t.terminated ? 'Terminated here' : t.next || '–')}</dd>
        <dt>Running</dt><dd class="${late.cls}">${esc(late.text)}</dd>
        <dt>Updated</dt><dd>${ago(t.updated)}</dd>
      </dl>
      <div class="links"><a href="https://www.realtimetrains.co.uk/search/handler?type=detailed&qs=true&search=${encodeURIComponent(t.headcode)}" target="_blank" rel="noopener">Realtime Trains ↗</a></div>
      <p class="muted" style="margin:6px 0 0">Position estimated from signalling reports.</p></div>`;
  }

  const lightColor = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 150;
  };
  function trainIcon(t) {
    const late = lateText(t);
    return L.divIcon({
      className: 'train-icon',
      html: `<div class="train ${late.cls}" style="--c:${t.color};color:${lightColor(t.color) ? '#1b1b1b' : '#fff'}"><span>${esc(t.headcode)}</span></div>`,
      iconSize: [44, 20], iconAnchor: [22, 10],
    });
  }

  function upsertTrain(t) {
    let e = trainsById.get(t.id);
    if (!e) {
      e = { marker: L.marker(t.path[0], { keyboard: false, zIndexOffset: 500 }).bindPopup('', { maxWidth: 280 }) };
      trainsById.set(t.id, e);
      trainsLayer.addLayer(e.marker);
    }
    e.data = t;
    const cum = [0];
    for (let i = 1; i < t.path.length; i++) cum.push(cum[i - 1] + map.distance(t.path[i - 1], t.path[i]));
    e.cum = cum;
    e.marker.setIcon(trainIcon(t));
    e.marker.getPopup().setContent(trainPopup(t));
    placeTrain(e, Date.now() + clockOffset);
  }

  function removeTrain(id) {
    const e = trainsById.get(id);
    if (!e) return;
    trainsLayer.removeLayer(e.marker);
    trainsById.delete(id);
  }

  function placeTrain(e, now) {
    const t = e.data, p = t.path, cum = e.cum;
    if (p.length === 1 || t.toT <= t.fromT) { e.marker.setLatLng(p[p.length - 1]); return; }
    // Hold just short of the next reporting point until the train actually reports there.
    const f = Math.min(Math.max((now - t.fromT) / (t.toT - t.fromT), 0), 0.97);
    const target = f * cum[cum.length - 1];
    let i = 1;
    while (i < cum.length - 1 && cum[i] < target) i++;
    const seg = cum[i] - cum[i - 1] || 1;
    const k = (target - cum[i - 1]) / seg;
    e.marker.setLatLng([p[i - 1][0] + (p[i][0] - p[i - 1][0]) * k, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * k]);
  }

  function trainsSnapshot(d) {
    clockOffset = d.now - Date.now();
    const keep = new Set(d.trains.map((t) => t.id));
    for (const id of [...trainsById.keys()]) if (!keep.has(id)) removeTrain(id);
    d.trains.forEach(upsertTrain);
    renderTrains();
  }
  function trainsUpdate(d) {
    clockOffset = d.now - Date.now();
    d.trains.forEach(upsertTrain);
    renderTrains();
  }

  setInterval(() => {
    if (!map.hasLayer(trainsLayer) || document.hidden) return;
    const now = Date.now() + clockOffset;
    for (const e of trainsById.values()) placeTrain(e, now);
  }, 250);

  function setRailStatus(r) {
    railStatus = r;
    const n = $('rail-notice');
    if (!r || !r.configured) { n.hidden = false; n.textContent = 'Live trains are not available yet: the server has no Network Rail data feed login configured.'; }
    else if (!r.ready) { n.hidden = false; n.textContent = 'Loading rail reference data…'; }
    else if (!r.connected) { n.hidden = false; n.textContent = `Reconnecting to the Network Rail feed${r.error ? ` (${r.error})` : ''}.`; }
    else n.hidden = true;
  }

  function renderTrains() {
    if (!map.hasLayer(trainsLayer)) return;
    const list = [...trainsById.values()].map((e) => e.data)
      .sort((a, b) => a.operator.localeCompare(b.operator) || a.headcode.localeCompare(b.headcode));
    $('t-count').textContent = list.length;
    $('t-list').innerHTML = list.length
      ? list.map((t) => {
          const late = lateText(t);
          const where = t.event === 'ARRIVAL' || t.terminated ? `At ${t.at}` : `${t.at} → ${t.next || '?'}`;
          return `<li tabindex="0" data-train="${esc(t.id)}"><span class="sw" style="background:${t.color}"></span>
            <span style="min-width:0"><div class="nm">${esc(t.headcode)} · ${esc(t.operator)}</div><div class="ty">${esc(where)}</div></span>
            <span class="sp ${late.cls}">${esc(late.text)}</span></li>`;
        }).join('')
      : `<li class="empty">${railStatus?.connected ? 'No trains reported in the area yet.' : 'Waiting for the rail feed…'}</li>`;
  }
  const openTrain = (li) => {
    const e = li && trainsById.get(li.dataset.train);
    if (e) flyToMarker(e.marker);
  };
  $('t-list').addEventListener('click', (ev) => openTrain(ev.target.closest('li[data-train]')));
  $('t-list').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openTrain(ev.target.closest('li[data-train]')); });
  setInterval(() => { for (const e of trainsById.values()) if (e.marker.isPopupOpen()) e.marker.setPopupContent(trainPopup(e.data)); }, 15000);

  /* ------------------------------------------------------------------ */
  /* Polled layers: buses and planes                                     */
  /* ------------------------------------------------------------------ */

  // Fetch while the layer is on and the tab is visible.
  function pollWhileOn(layer, url, everyMs, onData, onError) {
    let timer = null;
    const tick = async () => {
      timer = null;
      if (!map.hasLayer(layer)) return;
      if (!document.hidden) {
        try {
          const r = await fetch(url);
          if (!r.ok) throw new Error(r.status);
          onData(await r.json());
        } catch (e) { onError(e); }
      }
      if (map.hasLayer(layer) && !timer) timer = setTimeout(tick, everyMs);
    };
    const start = () => { if (!timer) tick(); };
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearTimeout(timer); timer = null; start(); } });
    return start;
  }

  /* Buses */

  const busesById = new Map(); // id -> { data, marker }
  let busState = null;

  function busIcon(b) {
    return L.divIcon({
      className: 'bus-icon',
      html: `<div class="bus" style="--c:${b.color};color:${lightColor(b.color) ? '#1b1b1b' : '#fff'}"><span>${esc(b.line)}</span></div>`,
      iconSize: [34, 18], iconAnchor: [17, 9],
    });
  }
  function busPopup(b) {
    return `<div class="vp">
      <h3>${esc(b.line)}${b.destination ? ` → ${esc(b.destination)}` : ''}</h3>
      <div class="ty" style="color:${b.color}">${esc(b.operator)} · Bus</div>
      <dl>
        <dt>From</dt><dd>${esc(b.origin || '–')}</dd>
        <dt>To</dt><dd>${esc(b.destination || '–')}</dd>
        <dt>Heading</dt><dd>${b.bearing != null ? `${Math.round(b.bearing)}° ${compass(b.bearing)}` : '–'}</dd>
        <dt>Updated</dt><dd>${ago(b.updated)}</dd>
      </dl></div>`;
  }
  const busQuery = () => $('b-search').value.trim().toLowerCase();
  const busMatches = (b, q) => !q || b.line.toLowerCase() === q || (b.destination || '').toLowerCase().includes(q) || b.operator.toLowerCase().includes(q);

  function busesData(d) {
    busState = d;
    const keep = new Set(d.buses.map((b) => b.id));
    for (const [id, e] of busesById) if (!keep.has(id)) { busesLayer.removeLayer(e.marker); busesById.delete(id); }
    const q = busQuery();
    for (const b of d.buses) {
      let e = busesById.get(b.id);
      if (!e) {
        e = { marker: L.marker([b.lat, b.lon], { keyboard: false, zIndexOffset: 200 }).bindPopup('', { maxWidth: 280 }) };
        busesById.set(b.id, e);
      }
      const changed = !e.data || e.data.line !== b.line || e.data.color !== b.color;
      e.data = b;
      e.marker.setLatLng([b.lat, b.lon]);
      if (changed) e.marker.setIcon(busIcon(b));
      e.marker.getPopup().setContent(busPopup(b));
      const show = busMatches(b, q);
      if (show && !busesLayer.hasLayer(e.marker)) busesLayer.addLayer(e.marker);
      if (!show && busesLayer.hasLayer(e.marker)) busesLayer.removeLayer(e.marker);
    }
    renderBuses();
  }

  function renderBuses() {
    const n = $('bus-notice');
    if (busState && !busState.configured) { n.hidden = false; n.textContent = 'Live buses are not available yet: the server has no Bus Open Data Service API key configured.'; }
    else n.hidden = true;
    const all = [...busesById.values()].map((e) => e.data);
    const q = busQuery();
    $('b-count').textContent = all.length;
    if (!q) {
      // Summary by operator; the full list of hundreds of buses isn't useful without a search.
      const ops = new Map();
      for (const b of all) { const o = ops.get(b.operator) || { color: b.color, n: 0 }; o.n++; ops.set(b.operator, o); }
      $('b-list').innerHTML = all.length
        ? [...ops].sort((a, b) => b[1].n - a[1].n).map(([name, o]) => `<li class="static"><span class="sw" style="background:${o.color}"></span>
            <span style="min-width:0"><div class="nm">${esc(name)}</div></span><span class="sp">${o.n}</span></li>`).join('')
        : `<li class="empty">${busState ? 'No buses reporting in the area right now.' : 'Loading buses…'}</li>`;
      return;
    }
    const list = all.filter((b) => busMatches(b, q)).sort((a, b) => a.line.localeCompare(b.line, 'en', { numeric: true }));
    $('b-list').innerHTML = list.length
      ? list.slice(0, 60).map((b) => `<li tabindex="0" data-bus="${esc(b.id)}"><span class="sw" style="background:${b.color}"></span>
          <span style="min-width:0"><div class="nm">${esc(b.line)} · ${esc(b.operator)}</div><div class="ty">${esc(b.destination ? `to ${b.destination}` : b.origin ? `from ${b.origin}` : '')}</div></span>
          <span class="sp">${ago(b.updated)}</span></li>`).join('')
      : '<li class="empty">No buses match.</li>';
  }
  $('b-search').addEventListener('input', () => { if (busState) busesData(busState); });
  const openBus = (li) => { const e = li && busesById.get(li.dataset.bus); if (e) flyToMarker(e.marker); };
  $('b-list').addEventListener('click', (ev) => openBus(ev.target.closest('li[data-bus]')));
  $('b-list').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openBus(ev.target.closest('li[data-bus]')); });

  const startBuses = pollWhileOn(busesLayer, '/api/buses', 20000, busesData, () => {
    const n = $('bus-notice'); n.hidden = false; n.textContent = 'Bus positions are unavailable right now.';
  });
  rememberLayer(busesLayer, 'buses', { on: true, blockId: 'buses-block', onToggle: (on) => { if (on) startBuses(); } });
  if (map.hasLayer(busesLayer)) startBuses();
  // Compact dots when zoomed out, route numbers when zoomed in.
  const syncBusZoom = () => map.getContainer().classList.toggle('buses-far', map.getZoom() < 13);
  map.on('zoomend', syncBusZoom);
  syncBusZoom();

  /* Planes */

  const planesById = new Map(); // hex -> { data, marker }
  let planeClockOffset = 0;
  const ALT_BANDS = [
    { max: 0, label: 'On the ground', color: '#7b8a96' },
    { max: 3000, label: 'Below 3,000 ft', color: '#d97706' },
    { max: 10000, label: '3,000–10,000 ft', color: '#2563eb' },
    { max: 25000, label: '10,000–25,000 ft', color: '#7c3aed' },
    { max: Infinity, label: 'Above 25,000 ft', color: '#475569' },
  ];
  const altBand = (p) => ALT_BANDS.find((b) => (p.onGround ? 0 : p.alt ?? Infinity) <= b.max);
  const fmtAlt = (p) => (p.onGround ? 'Ground' : p.alt != null ? `${p.alt.toLocaleString('en-GB')} ft` : '–');
  $('p-legend').innerHTML = ALT_BANDS.map((b) => `<li><i style="background:${b.color}"></i>${b.label}</li>`).join('');

  function planeIcon(p) {
    const c = altBand(p).color;
    return L.divIcon({
      className: 'plane-icon',
      html: `<svg width="26" height="26" viewBox="-13 -13 26 26" style="transform:rotate(${p.track ?? 0}deg)"><path d="M0-11c1 0 1.6 1 1.6 2.4V-3l8.4 5v2.2l-8.4-2.6v5.2l2.6 2v1.8L0 10l-4.2.6v-1.8l2.6-2V1.6L-10 4.2V2l8.4-5v-5.6C-1.6-10-1-11 0-11Z" fill="${c}" stroke="#fff" stroke-width="1.1" stroke-linejoin="round"/></svg>`,
      iconSize: [26, 26], iconAnchor: [13, 13],
    });
  }
  function planePopup(p) {
    const band = altBand(p);
    const v = p.vrate == null || Math.abs(p.vrate) < 300 ? 'Level' : `${p.vrate > 0 ? 'Climbing' : 'Descending'} ${Math.abs(Math.round(p.vrate / 50) * 50).toLocaleString('en-GB')} ft/min`;
    const flight = p.callsign ? encodeURIComponent(p.callsign) : null;
    return `<div class="vp">
      <h3>${esc(p.callsign || p.reg || p.hex.toUpperCase())}</h3>
      <div class="ty" style="color:${band.color}">${esc(p.desc || p.type || 'Aircraft')}</div>
      <dl>
        <dt>Altitude</dt><dd>${esc(fmtAlt(p))}</dd>
        <dt>Vertical</dt><dd>${p.onGround ? '–' : esc(v)}</dd>
        <dt>Speed</dt><dd>${p.gs != null ? `${Math.round(p.gs)} kn` : '–'}</dd>
        <dt>Track</dt><dd>${p.track != null ? `${Math.round(p.track)}° ${compass(p.track)}` : '–'}</dd>
        <dt>Registration</dt><dd>${esc(p.reg || '–')}</dd>
        <dt>Squawk</dt><dd>${esc(p.squawk || '–')}</dd>
      </dl>
      <div class="links">
        <a href="https://adsb.lol/?icao=${encodeURIComponent(p.hex)}" target="_blank" rel="noopener">adsb.lol ↗</a>
        ${flight ? `<a href="https://www.flightradar24.com/${flight}" target="_blank" rel="noopener">Flightradar24 ↗</a>` : ''}
      </div></div>`;
  }

  // Dead-reckon from the last report along the track, for at most 30 s.
  function placePlane(e, now) {
    const p = e.data;
    if (p.onGround || p.gs == null || p.track == null) { e.marker.setLatLng([p.lat, p.lon]); return; }
    const dt = Math.min(Math.max((now - p.at) / 1000, 0), 30);
    const d = (p.gs * 1852 * dt) / 3600; // metres
    const rad = (p.track * Math.PI) / 180;
    const dLat = (d * Math.cos(rad)) / 111320;
    const dLon = (d * Math.sin(rad)) / (111320 * Math.cos((p.lat * Math.PI) / 180));
    e.marker.setLatLng([p.lat + dLat, p.lon + dLon]);
  }

  function planesData(d) {
    planeClockOffset = d.fetched - Date.now();
    const keep = new Set(d.planes.map((p) => p.hex));
    for (const [hex, e] of planesById) if (!keep.has(hex)) { planesLayer.removeLayer(e.marker); planesById.delete(hex); }
    for (const p of d.planes) {
      let e = planesById.get(p.hex);
      if (!e) {
        e = { marker: L.marker([p.lat, p.lon], { keyboard: false, zIndexOffset: 1000 }).bindPopup('', { maxWidth: 280 }) };
        planesById.set(p.hex, e);
        planesLayer.addLayer(e.marker);
      }
      e.data = p;
      e.marker.setIcon(planeIcon(p));
      const label = p.callsign || p.reg;
      if (label) {
        if (!e.marker.getTooltip()) e.marker.bindTooltip('', { permanent: true, direction: 'right', offset: [12, 0], className: 'vessel-label' });
        e.marker.setTooltipContent(esc(label));
      }
      if (e.marker.isPopupOpen()) e.marker.setPopupContent(planePopup(p));
      else e.marker.getPopup().setContent(planePopup(p));
      placePlane(e, Date.now() + planeClockOffset);
    }
    $('plane-notice').hidden = true;
    renderPlanes();
  }

  function renderPlanes() {
    const list = [...planesById.values()].map((e) => e.data)
      .sort((a, b) => (a.onGround ? 0 : a.alt ?? 1e6) - (b.onGround ? 0 : b.alt ?? 1e6));
    $('p-count').textContent = list.length;
    $('p-list').innerHTML = list.length
      ? list.map((p) => `<li tabindex="0" data-plane="${esc(p.hex)}"><span class="sw" style="background:${altBand(p).color}"></span>
          <span style="min-width:0"><div class="nm">${esc(p.callsign || p.reg || p.hex.toUpperCase())}</div><div class="ty">${esc(p.desc || p.type || 'Aircraft')}${p.gs != null && !p.onGround ? ` · ${Math.round(p.gs)} kn ${compass(p.track)}` : ''}</div></span>
          <span class="sp">${esc(fmtAlt(p))}</span></li>`).join('')
      : '<li class="empty">No aircraft in range right now.</li>';
  }
  const openPlane = (li) => { const e = li && planesById.get(li.dataset.plane); if (e) flyToMarker(e.marker); };
  $('p-list').addEventListener('click', (ev) => openPlane(ev.target.closest('li[data-plane]')));
  $('p-list').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openPlane(ev.target.closest('li[data-plane]')); });

  setInterval(() => {
    if (!map.hasLayer(planesLayer) || document.hidden) return;
    const now = Date.now() + planeClockOffset;
    for (const e of planesById.values()) placePlane(e, now);
  }, 250);

  const startPlanes = pollWhileOn(planesLayer, '/api/planes', 5000, planesData, () => {
    const n = $('plane-notice'); n.hidden = false; n.textContent = 'Aircraft positions are unavailable right now.';
  });
  rememberLayer(planesLayer, 'planes', { on: true, blockId: 'planes-block', onToggle: (on) => { if (on) startPlanes(); } });
  if (map.hasLayer(planesLayer)) startPlanes();

  /* ------------------------------------------------------------------ */
  /* Live stream                                                         */
  /* ------------------------------------------------------------------ */

  function setLive(s) {
    setRailStatus(s.rail);
    const el = $('live');
    let state = 'connecting', text = 'Connecting';
    if (!s.aisConfigured) { state = 'off'; text = 'AIS offline'; }
    else if (s.aisConnected) { state = 'live'; text = 'Live AIS'; }
    else { state = 'off'; text = 'Reconnecting'; }
    el.dataset.state = state;
    $('live-text').textContent = text;
    el.title = s.lastMessage ? `Latest ship report ${ago(s.lastMessage)}` : (s.aisError || '');
    const n = $('ais-notice');
    if (!s.aisConfigured) {
      n.hidden = false;
      n.textContent = 'Ship positions are not available yet: the AIS feed has no API key configured on the server.';
    } else if (s.aisError && !s.aisConnected) {
      n.hidden = false;
      n.textContent = `Ship positions aren't updating right now (${s.aisError}). Any ships shown may be out of date.`;
    } else n.hidden = true;
  }

  function connect() {
    const es = new EventSource('/api/stream');
    es.addEventListener('status', (e) => setLive(JSON.parse(e.data)));
    es.addEventListener('snapshot', (e) => {
      const list = JSON.parse(e.data);
      const keep = new Set(list.map((v) => v.mmsi));
      for (const id of [...vessels.keys()]) if (!keep.has(id)) remove(id);
      list.forEach(upsert);
      renderList();
    });
    es.addEventListener('vessels', (e) => { JSON.parse(e.data).forEach(upsert); scheduleList(); });
    es.addEventListener('remove', (e) => { JSON.parse(e.data).forEach(remove); scheduleList(); });
    es.addEventListener('trainSnapshot', (e) => trainsSnapshot(JSON.parse(e.data)));
    es.addEventListener('trains', (e) => trainsUpdate(JSON.parse(e.data)));
    es.addEventListener('trainsRemove', (e) => { JSON.parse(e.data).forEach(removeTrain); renderTrains(); });
    es.onerror = () => { $('live').dataset.state = 'connecting'; $('live-text').textContent = 'Reconnecting'; };
  }
  connect();
  // Refresh "last seen" text in an open popup.
  setInterval(() => { if (selected != null) { const e = vessels.get(selected); if (e && e.marker.isPopupOpen()) e.marker.setPopupContent(popupHtml(e.data)); } }, 15000);

  /* ------------------------------------------------------------------ */
  /* Weather                                                             */
  /* ------------------------------------------------------------------ */

  const WMO = {
    0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Freezing fog',
    51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Violent showers',
    85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, heavy hail',
  };
  const BFT = [1, 4, 7, 11, 17, 22, 28, 34, 41, 48, 56, 64];
  const BFT_NAME = ['Calm', 'Light air', 'Light breeze', 'Gentle breeze', 'Moderate breeze', 'Fresh breeze', 'Strong breeze', 'Near gale', 'Gale', 'Strong gale', 'Storm', 'Violent storm', 'Hurricane'];
  const beaufort = (kn) => { let b = 0; while (b < BFT.length && kn >= BFT[b]) b++; return b; };
  const windColor = (kn) => (kn < 11 ? css('--good') : kn < 22 ? '#3b82f6' : kn < 34 ? css('--warn') : css('--bad'));
  const arrow = (dir, size, color) => `<svg width="${size}" height="${size}" viewBox="-10 -10 20 20" style="transform:rotate(${dir + 180}deg)"><path d="M0-9 5 3 0 0-5 3Z M0 0V9" fill="${color}" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/></svg>`;

  async function loadWeather() {
    try {
      const r = await fetch('/api/weather');
      if (!r.ok) throw new Error(r.status);
      const w = await r.json();
      const c = w.current;
      $('wx-temp').textContent = Math.round(c.temperature_2m);
      $('wx-cond').textContent = WMO[c.weather_code] || '—';
      $('wx-feels').textContent = `Feels like ${Math.round(c.apparent_temperature)}°C · cloud ${c.cloud_cover}%${c.precipitation ? ` · ${c.precipitation} mm rain` : ''}`;
      $('wx-wind').textContent = `${compass(c.wind_direction_10m)} ${Math.round(c.wind_speed_10m)} kn`;
      $('wx-gust').textContent = `${Math.round(c.wind_gusts_10m)} kn`;
      const b = beaufort(c.wind_speed_10m);
      $('wx-bft').textContent = `F${b}`;
      $('wx-bft').title = BFT_NAME[b];
      $('wx-pres').textContent = `${Math.round(c.pressure_msl)} hPa`;
      $('wx-vis').textContent = c.visibility != null ? (c.visibility >= 10000 ? '>10 km' : `${(c.visibility / 1000).toFixed(1)} km`) : '–';
      $('wx-hum').textContent = `${c.relative_humidity_2m}%`;
      $('wx-wave').textContent = w.marine?.wave_height != null ? `${w.marine.wave_height.toFixed(1)} m · ${Math.round(w.marine.wave_period)}s` : '–';
      $('wx-sst').textContent = w.marine?.sea_surface_temperature != null ? `${w.marine.sea_surface_temperature.toFixed(1)}°C` : '–';
      if (w.daily?.sunrise) $('wx-sun').textContent = `${w.daily.sunrise[0].slice(11)}–${w.daily.sunset[0].slice(11)}`;
      $('wx-time').textContent = `updated ${hhmm(w.fetched)}`;

      const h = w.hourly;
      $('wx-hours').innerHTML = h.time.map((t, i) => `<div class="hour"><b>${t.slice(11, 13)}h</b>${Math.round(h.temperature_2m[i])}°<br>
        <span class="arrow">${arrow(h.wind_direction_10m[i], 12, css('--ink'))}</span> ${Math.round(h.wind_speed_10m[i])}<br>
        <span class="rain">${h.precipitation_probability[i] ?? 0}%</span></div>`).join('');

      wind.clearLayers();
      for (const p of w.wind) {
        const color = windColor(p.speed);
        wind.addLayer(L.marker([p.lat, p.lon], {
          interactive: false, keyboard: false,
          icon: L.divIcon({ className: 'wind-icon', html: `${arrow(p.dir, 26, color)}<span>${Math.round(p.speed)}</span>`, iconSize: [30, 42], iconAnchor: [15, 13] }),
        }));
      }
    } catch (e) {
      $('wx-cond').textContent = 'Weather unavailable right now';
    }
  }
  loadWeather();
  setInterval(loadWeather, 10 * 60 * 1000);

  /* ------------------------------------------------------------------ */
  /* Rain radar (RainViewer)                                             */
  /* ------------------------------------------------------------------ */

  let radarFrames = [], radarHost = '', radarIdx = 0, radarTimer = null;
  const radarLayers = new Map();
  const RadarCtl = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      const div = L.DomUtil.create('div', '');
      div.style.display = 'flex'; div.style.gap = '6px'; div.style.alignItems = 'center';
      div.innerHTML = '<button type="button" class="map-btn" id="radar-play" title="Play the last two hours of rain radar">▶ Radar loop</button><span class="radar-time" id="radar-time">Radar –</span>';
      L.DomEvent.disableClickPropagation(div);
      return div;
    },
  });
  new RadarCtl().addTo(map);

  function radarLayer(frame) {
    if (!radarLayers.has(frame.path)) {
      radarLayers.set(frame.path, L.tileLayer(`${radarHost}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`, {
        opacity: 0, maxNativeZoom: 7, maxZoom: 20, zIndex: 300, attribution: '<a href="https://www.rainviewer.com">RainViewer</a>',
      }));
    }
    return radarLayers.get(frame.path);
  }
  function showRadar(i) {
    if (!radarFrames.length) return;
    radarIdx = i;
    const frame = radarFrames[i];
    const layer = radarLayer(frame);
    if (!radar.hasLayer(layer)) radar.addLayer(layer);
    for (const [p, l] of radarLayers) l.setOpacity(p === frame.path ? 0.6 : 0);
    // Preload the next frame while playing.
    if (radarTimer) { const n = radarLayer(radarFrames[(i + 1) % radarFrames.length]); if (!radar.hasLayer(n)) radar.addLayer(n); }
    $('radar-time').textContent = `Radar ${hhmm(frame.time * 1000)}${i === radarFrames.length - 1 ? ' (latest)' : ''}`;
  }
  async function loadRadar() {
    try {
      const d = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
      radarHost = d.host;
      radarFrames = d.radar.past;
      for (const [p, l] of radarLayers) if (!radarFrames.some((f) => f.path === p)) { radar.removeLayer(l); radarLayers.delete(p); }
      if (!radarTimer) showRadar(radarFrames.length - 1);
    } catch { $('radar-time').textContent = 'Radar unavailable'; }
  }
  document.addEventListener('click', (ev) => {
    if (ev.target.id !== 'radar-play') return;
    if (radarTimer) {
      clearInterval(radarTimer); radarTimer = null; ev.target.textContent = '▶ Radar loop'; showRadar(radarFrames.length - 1);
    } else {
      if (!map.hasLayer(radar)) map.addLayer(radar);
      ev.target.textContent = '■ Stop';
      let i = 0;
      radarTimer = setInterval(() => { showRadar(i); i = (i + 1) % radarFrames.length; }, 700);
    }
  });
  loadRadar();
  setInterval(loadRadar, 5 * 60 * 1000);

  /* ------------------------------------------------------------------ */
  /* Tide                                                                */
  /* ------------------------------------------------------------------ */

  let tide = null;
  function drawTide() {
    const svg = $('tide-chart');
    if (!tide || tide.readings.length < 2) return;
    const r = tide.readings;
    const W = 320, H = 90, padT = 6, padB = 4;
    const t1 = r[r.length - 1][0], t0 = t1 - 24 * 3600 * 1000;
    const pts = r.filter((p) => p[0] >= t0);
    const lo = 0, hi = Math.max(11, Math.ceil(Math.max(...pts.map((p) => p[1]))));
    const x = (t) => ((t - t0) / (t1 - t0)) * W;
    const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
    const grid = [0, 5, 10].filter((v) => v <= hi).map((v) => `<line class="grid-l" x1="0" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="lbl" x="2" y="${y(v) - 2}">${v} m</text>`).join('');
    const last = pts[pts.length - 1];
    svg.innerHTML = `${grid}<path class="area" d="${line}L${W},${H}L0,${H}Z"/><path class="ln" d="${line}"/>`;
    // Endpoint drawn as HTML-sized dot so preserveAspectRatio=none doesn't squash it.
    svg.insertAdjacentHTML('beforeend', `<ellipse class="end-dot" cx="${x(last[0]) - 3}" cy="${y(last[1])}" rx="3" ry="3.4"/>`);
  }
  async function loadTide() {
    try {
      const r = await fetch('/api/tide');
      if (!r.ok) throw new Error(r.status);
      tide = await r.json();
      const rd = tide.readings;
      const last = rd[rd.length - 1];
      const prev = rd[Math.max(0, rd.length - 3)];
      const rate = (last[1] - prev[1]) / ((last[0] - prev[0]) / 3600000 || 1);
      $('tide-level').textContent = last[1].toFixed(2);
      const trend = $('tide-trend');
      trend.className = 'pill ' + (Math.abs(rate) < 0.08 ? '' : rate > 0 ? 'up' : 'down');
      trend.textContent = Math.abs(rate) < 0.08 ? (last[1] > 5 ? 'Near high water' : 'Near low water') : `${rate > 0 ? 'Flooding ▲' : 'Ebbing ▼'} ${Math.abs(rate).toFixed(2)} m/h`;
      $('tide-time').textContent = `reading ${hhmm(last[0])}`;
      drawTide();
    } catch {
      $('tide-trend').textContent = 'Tide data unavailable';
    }
  }
  loadTide();
  setInterval(loadTide, 5 * 60 * 1000);

  /* ------------------------------------------------------------------ */
  /* Phone bottom sheet                                                  */
  /* ------------------------------------------------------------------ */

  function setPanel(open) {
    $('panel').classList.toggle('collapsed', !open);
    $('panel-toggle').setAttribute('aria-expanded', String(open));
    setTimeout(() => map.invalidateSize(), 50);
  }
  const togglePanel = () => setPanel($('panel').classList.contains('collapsed'));
  $('panel-toggle').addEventListener('click', togglePanel);
  // The grip is too thin to hit reliably with a thumb, so on phones the whole header works too.
  document.querySelector('#panel .brand').addEventListener('click', () => {
    if (matchMedia('(max-width: 760px)').matches) togglePanel();
  });
  if (matchMedia('(max-width: 760px)').matches) setPanel(false);
  window.addEventListener('resize', () => map.invalidateSize());
})();
