# ParkLoop for the web

The ParkLoop route planner as a web app, for desktop and phone. Pick a start and
a distance, compare up to three loops that repeat no path, and export GPX. Or
draw a route by hand.

The routing engine is a TypeScript port of the Python one in `../parkloop`. It
runs on a small Node server, and also in the browser when that server cannot be
reached or the app is hosted as plain files.

**Live:** <https://ronihcohen.github.io/parkloop/>, plain files on GitHub Pages. There
everything runs in the browser, and each new area is downloaded from Overpass.
`.github/workflows/web.yml` tests and publishes it.

```sh
npm install
npm run dev        # development
npm test           # engine, drawing and server tests
npm run build      # the app, in dist/
npm run map        # download the server's own map (Israel by default)
npm start          # app and routing on http://127.0.0.1:8150 (HOST, PORT)
```

Needs Node 24. Location and offline use need HTTPS or localhost. The server has
no login: keep it on localhost or a private network.

## Where maps come from

For each request the server looks in this order:

1. **Its own regions**, in `data/maps`. No outside service is involved.
2. **Areas it downloaded before**, in `data/areas` (the last 30).
3. **Overpass**, the public OpenStreetMap service. Needed once per new area.

Add a region with its name from [Geofabrik](https://download.geofabrik.de), for
example `npm run map -- europe/germany/berlin`. Building takes about eight times
the download size in memory, so regions over 250 MB are refused. `npm run map`
alone refreshes every region. The running server picks up new files by itself.

After a search, the browser keeps a copy of that area for offline use.

### Map service for copies without a server

`npm run maps` starts a second, much smaller server that only hands out areas of
its own regions. It has no routing and downloads nothing on request, and it limits
each visitor, so it can face the internet behind a proxy. Settings:
`PARKLOOP_ORIGINS` (pages allowed to use it), `PARKLOOP_VISITOR_HEADER` (where the
proxy puts the visitor's address), `PARKLOOP_LIMIT` (areas per ten minutes).
Build the app with `VITE_PARKLOOP_MAPS=https://…` to ask it before Overpass.

## Same rules as the desktop engine

Sidewalk and access rules, green-area coverage, bridge removal, the route audit
and the repeat check are compared with the Python engine on a real map extract.
`test/make_golden.py` regenerates that reference data.

The loop search is the same method with a wider beam, so it returns different
loops, within the same 5% distance and no-repeat limits. From 15 km up to a full
marathon it routes around rings of waypoints instead.

## What differs from the desktop app

- **Drawing uses waypoints.** Imported and generated tracks keep every point and
  elevation, but show a few handles. Only legs next to a moved handle change.
- **Snapping skips stray path fragments**, so two clicks land on paths that connect.
- **A start with no loop nearby** suggests the closest one that has.
- **Downloads past 14 km** cover less than half the distance around the start, to
  stay usable on phones. A very long, thin loop can be missed.
- Rubber-band selection of many points, the Omarchy theme, the diagnostic log and
  custom map servers are not included.

## Services

| Service | Used for | What it receives |
| --- | --- | --- |
| Overpass (both overpass-api.de machines, then private.coffee) | Paths and green areas | The start, or the middle of a drawn route, outside the server's regions |
| OpenFreeMap | Map tiles | The area on screen |
| Photon | Place search | The search text and a position rounded to 0.1° |

These are free shared services; use your own before sending them heavy
traffic. Map data © OpenStreetMap contributors, ODbL, including `test/fixtures`.

Checks are based on map tags. They are not a judgement of conditions on the ground.
