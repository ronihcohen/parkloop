/**
 * Downloads regions from Geofabrik and builds the server's own maps.
 *
 *   npm run map                                refreshes every map, or adds Israel first
 *   npm run map -- europe/germany/berlin       adds a region, named as on download.geofabrik.de
 */
import { createWriteStream, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buildRegion } from './country.ts';

/** Building needs roughly eight times the download in memory. */
const MAX_MB = Number(process.env.PARKLOOP_MAX_MB ?? 250);
const data = process.env.PARKLOOP_DATA ?? join(import.meta.dirname, '../data'), maps = join(data, 'maps'), temp = join(data, 'download');
mkdirSync(maps, { recursive: true });

const have = readdirSync(maps).filter((f) => f.endsWith('.map')).map((f) => f.slice(0, -4).replaceAll('_', '/'));
const regions = process.argv.length > 2 ? process.argv.slice(2) : have.length ? have : ['asia/israel-and-palestine'];
const title = (region: string) => region.split('/').at(-1)!.split('-').map((w) => (w === 'and' ? w : w[0].toUpperCase() + w.slice(1))).join(' ');

for (const region of regions) {
  if (!/^[a-z-]+(\/[a-z-]+)*$/.test(region)) throw new Error(`“${region}” is not a region name, such as europe/germany/berlin`);
  const get = async (end: string) => {
    const r = await fetch(`https://download.geofabrik.de/${region}${end}`);
    if (!r.ok || !r.body) throw new Error(`Geofabrik has no region called ${region} (${r.status})`);
    return r;
  };
  mkdirSync(temp, { recursive: true });
  try {
    const pbf = join(temp, 'region.osm.pbf'), poly = join(temp, 'region.poly');
    writeFileSync(poly, await (await get('.poly')).text());
    const file = await get('-latest.osm.pbf'), mb = Number(file.headers.get('content-length')) / 1e6;
    if (mb > MAX_MB) { await file.body!.cancel(); throw new Error(`${region} is ${mb.toFixed(0)} MB, more than the ${MAX_MB} MB limit. Pick a smaller part of it.`); }
    console.log(`Downloading ${title(region)}, ${mb.toFixed(0)} MB`);
    await pipeline(Readable.fromWeb(file.body as never), createWriteStream(pbf));
    buildRegion(pbf, poly, join(maps, `${region.replaceAll('/', '_')}.map`), title(region), console.log);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
