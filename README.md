# On the Mersey

Live map of the River Mersey, from Liverpool Bar to Runcorn Gap: ships (AIS), trains, buses, planes, weather, wind, rain radar and the Liverpool tide.

Live at https://mersey.djbenjones.co.uk

## Where the data comes from

Nothing here is scraped from other websites. Everything comes from APIs, feeds and map tiles that the providers publish, and the map and page footer credit them.

| Data | Source | Updated | Key needed | Terms |
|---|---|---|---|---|
| Ship positions and details | [Pelyr](https://pelyr.com) API, from ships' AIS radio broadcasts | Every 45 s | Yes (free) | [Pelyr Data Licence 2.0](https://pelyr.com/pelyr-data-license), non-commercial |
| Train movements | Network Rail TRUST feed via [Rail Data Marketplace](https://raildata.org.uk) (Kafka) or [Network Rail open data](https://publicdatafeeds.networkrail.co.uk) (STOMP) | As trains report | Yes (free account) | See provider |
| Railway location codes | Network Rail CORPUS, from the same two providers | Downloaded by hand, or weekly | Yes (free account) | See provider |
| Bus positions | DfT [Bus Open Data Service](https://data.bus-data.dft.gov.uk) (SIRI-VM) | Every 15 s at most | Yes (free) | OGL |
| Aircraft positions | [adsb.lol](https://adsb.lol), falling back to [adsb.fi](https://adsb.fi), from aircraft ADS-B broadcasts | Every 5 s at most | No | ODbL (adsb.lol); personal, non-commercial (adsb.fi) |
| Station locations | DfT [NaPTAN](https://naptan.api.dft.gov.uk) rail access nodes | Weekly | No | OGL |
| Track geometry | [OpenStreetMap](https://www.openstreetmap.org/copyright) via Overpass | Weekly | No | ODbL |
| Weather, hourly forecast, wind, waves, sea temperature | [Open-Meteo](https://open-meteo.com) | Every 10 min | No | CC BY 4.0, free API is non-commercial |
| Rain radar | [RainViewer](https://www.rainviewer.com) | Every 5 min | No | Free for personal and small projects, with credit |
| Tide height, Gladstone Dock | [Environment Agency flood monitoring](https://environment.data.gov.uk/flood-monitoring/doc/reference) | Every 5 min | No | OGL |
| Base maps | Esri Canvas, Esri World Imagery, [OpenStreetMap](https://www.openstreetmap.org/copyright) | Map tiles | No | See provider |
| Buoys and seamarks | [OpenSeaMap](https://www.openseamap.org) | Map tiles | No | See provider |

"Updated" is how often this site asks for new data; the providers may publish less often. Ship and aircraft coverage depends on receivers within radio range, so gaps are normal. Terms are a summary and can change, so check with each provider before running your own copy.

## How it works

`server.js` (Node) polls Pelyr through `ships.js` for ships in the estuary bounding box every 45 seconds (the free plan allows 2 requests a minute), keeps vessel state in memory, and pushes updates to browsers over server-sent events (`/api/stream`) every 2 seconds. It also proxies and caches weather (10 min) and tide (5 min). Vessel details are saved to `/data/state.json` every minute so they survive restarts. Pelyr's licence requires its credit to stay visible, rules out ads or other income from the site, and forbids passing on the raw positions, so there is no public ships API.

`rail.js` subscribes to Network Rail's `TRAIN_MVT_ALL_TOC` topic, over Kafka from Rail Data Marketplace when `RDM_KAFKA_*` is set, otherwise over STOMP from Network Rail open data. Each movement message says where a train arrived, departed or passed, and how many minutes until its next reporting point. The server maps STANOX codes to stations (CORPUS + NaPTAN), routes between the two points along OpenStreetMap track (Dijkstra over a graph built from Overpass data), and sends the path with start and end times. Browsers animate each train along that path, holding just short of the next point until the train reports there. Positions are estimates, typically within a few hundred metres. Reference data is cached in `/data` and refreshed weekly.

`buses.js` and `planes.js` are polled only while a browser has that layer switched on (`/api/buses`, cached 15 s; `/api/planes`, cached 5 s). Buses that haven't reported for 5 minutes are dropped as parked. Browsers dead-reckon planes along their track between polls.

The front end in `public/` is plain HTML/CSS/JS with Leaflet. Buses and Planes are on by default; Trains, Rain radar, Wind and Seamarks are off. Layers are toggled from the map's layer control, and each browser remembers its choices.

## Running

```sh
cp .env.example .env    # add PELYR_API_KEY, BODS_API_KEY and the RDM_KAFKA_* values
docker compose up -d --build
```

The compose file expects an existing Traefik v2 on the external `traefik-proxy` network with a `letsencrypt` cert resolver. For local development without Traefik:

```sh
npm install
PELYR_API_KEY=... node server.js   # http://localhost:3000
npm test
```

## Licence

The code is released under the [MIT Licence](LICENSE). That doesn't cover the live data, which stays under each provider's own terms; you'll need your own API keys, and Pelyr's free plan is for non-commercial use only.

Not for navigation.
