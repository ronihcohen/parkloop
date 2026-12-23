/** One routing thread. Looks for maps in its own regions, then saved areas, then Overpass. */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Extract, LL } from '../src/engine/types.ts';
import { covers, createRunner, type Request } from '../src/engine/jobs.ts';
import { REQUEST } from '../src/engine/overpass.ts';
import { Regions } from './country.ts';

const KEEP = 30, dir = join(workerData.dir, 'areas');
const regions = new Regions(workerData.dir);
// Overpass asks programs to say what they are. Browsers already do.
REQUEST.headers = { 'user-agent': 'ParkLoop/0.1 (self-hosted route planner)' };

/** Saved areas are named by centre and radius, so finding one needs no index. */
const nameOf = (e: { center: LL; radius: number }) => `${e.center[0]}_${e.center[1]}_${e.radius}.json.gz`;
function saved() {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json.gz')).map((f) => {
      const [lat, lon, radius] = f.slice(0, -8).split('_').map(Number);
      return { path: join(dir, f), center: [lat, lon] as LL, radius, time: statSync(join(dir, f)).mtimeMs };
    }).sort((a, b) => b.time - a.time);
  } catch { return []; }
}

async function find(center: LL, reach: number, margin: number): Promise<Extract | null> {
  const local = regions.around(center, reach, margin);
  if (local) return local;
  const hit = saved().find((a) => covers(a, center, reach));
  try { return hit ? JSON.parse(gunzipSync(readFileSync(hit.path)).toString()) : null; } catch { return null; }
}
async function save(e: Extract) {
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, nameOf(e)), temp = `${path}.${threadId}.new`;
    writeFileSync(temp, gzipSync(JSON.stringify(e)));
    renameSync(temp, path);
    for (const old of saved().slice(KEEP)) rmSync(old.path, { force: true });
  } catch (error) { console.error('Area not saved:', error); }
}

const handle = createRunner((r) => parentPort!.postMessage(r), { find, save });
parentPort!.on('message', async (m: Request | { id: number; job: 'area'; input: { center: LL; radius: number } }) => {
  if (m.job !== 'area') return handle(m);
  // For a browser to keep: only maps already here, never a new download.
  const e = await find(m.input.center, m.input.radius, 0);
  parentPort!.postMessage({ id: m.id, type: 'done', result: e && gzipSync(JSON.stringify(e)) });
});
