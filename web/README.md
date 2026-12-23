# ParkLoop for the web

The ParkLoop route planner as a web app, for desktop and phone. Pick a start and
a distance, compare up to three loops that repeat no path, and export GPX. Or
draw a route by hand.

There is no server. The routing engine is a TypeScript port of the Python one in
`../parkloop`, running in a Web Worker in the browser.

```sh
npm install
npm run dev        # development
npm test           # engine and drawing tests (Node 22.18 or newer)
npm run build      # static site in dist/, works from any folder
npm run preview    # serve the build
```

Location and offline use need HTTPS or localhost.

## Same rules as the desktop engine

Sidewalk and access rules, green-area coverage, bridge removal, the route audit
and the repeat check are compared with the Python engine on a real map extract.
`test/make_golden.py` regenerates that reference data.

The loop search is the same method with a wider beam, so it returns different
loops, within the same 5% distance and no-repeat limits.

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
| Overpass (both overpass-api.de machines, then private.coffee) | Paths and green areas | The start, or the middle of a drawn route |
| OpenFreeMap | Map tiles | The area on screen |
| Photon | Place search | The search text and a position rounded to 0.1° |

The last 12 downloaded areas stay in the browser (IndexedDB) and are reused
offline. These are free shared services; use your own before sending them heavy
traffic. Map data © OpenStreetMap contributors, ODbL, including `test/fixtures`.

Checks are based on map tags. They are not a judgement of conditions on the ground.
