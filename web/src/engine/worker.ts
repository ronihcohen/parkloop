/** Runs downloads and routing off the main thread. One job at a time. */
import type { Alternative, Ctx, Extract, LL, Preference, Profile, Pt } from './types.ts';
import { RouteError } from './types.ts';
import { Graph } from './graph.ts';
import { generate } from './generate.ts';
import { walk } from './manual.ts';
import { profileOf } from './audit.ts';
import { haversine } from './geo.ts';
import { download, reachFor } from './overpass.ts';
import { coverageOf, toExtract } from './extract.ts';
import { deleteArea, findArea, listAreas, saveArea, type AreaInfo } from './store.ts';

export interface Jobs {
  generate: { in: { start: LL; targetM: number; preference: Preference }; out: Alternative[] };
  /** Walking legs between consecutive points. */
  legs: { in: { pairs: [LL, LL][]; verifiedOnly: boolean }; out: LL[][] };
  profile: { in: { segments: Pt[][] }; out: Profile[] };
  areas: { in: null; out: AreaInfo[] };
  deleteArea: { in: string; out: AreaInfo[] };
  importArea: { in: { text: string; name: string }; out: AreaInfo[] };
}
export type JobName = keyof Jobs;
export type Request = { [K in JobName]: { id: number; job: K; input: Jobs[K]['in'] } }[JobName] | { id: number; job: 'cancel' };
export type Reply =
  | { id: number; type: 'progress'; message: string }
  | { id: number; type: 'candidate'; points: LL[] }
  | { id: number; type: 'found'; alternative: Alternative }
  | { id: number; type: 'done'; result: unknown }
  | { id: number; type: 'failed'; code: string; message: string; suggest?: LL };

const post = (r: Reply) => self.postMessage(r);
const cancelled = new Set<number>();
const aborts = new Map<number, AbortController>();

// A message round trip is the quickest way to let a cancel request through.
const channel = new MessageChannel();
let resume: (() => void) | null = null;
channel.port1.onmessage = () => resume?.();
const breathe = () => new Promise<void>((ok) => { resume = ok; channel.port2.postMessage(0); });

function ctxFor(id: number): Ctx {
  let last = performance.now();
  return {
    tick() {
      if (performance.now() - last < 40) return;
      return breathe().then(() => {
        last = performance.now();
        if (cancelled.has(id)) throw new RouteError('cancelled', 'Cancelled');
      });
    },
    progress: (message) => post({ id, type: 'progress', message }),
    candidate: (points) => post({ id, type: 'candidate', points }),
  };
}

let graph: Graph | null = null;
const graphFor = (e: Extract) => (graph?.extract === e ? graph : (graph = new Graph(e)));

async function mapFor(id: number, center: LL, reach: number, margin: number): Promise<Graph> {
  let extract = await findArea(center, reach);
  if (!extract) {
    const abort = new AbortController();
    aborts.set(id, abort);
    try { extract = await download(center, reach + margin, abort.signal, (message) => post({ id, type: 'progress', message })); } finally { aborts.delete(id); }
    if (!extract.ways.length) throw new RouteError('no-map', 'OpenStreetMap has no walking paths mapped around here. Try another place.');
    await saveArea(extract);
  }
  post({ id, type: 'progress', message: 'Reading paths and sidewalks' });
  await breathe();
  return graphFor(extract);
}

function around(points: (Pt | LL)[]): { center: LL; radius: number } {
  let s = 90, n = -90, w = 180, e = -180;
  for (const [lat, lon] of points) { s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon); }
  const center: LL = [(s + n) / 2, (w + e) / 2];
  const radius = haversine(center[0], center[1], n, e);
  if (radius > 15_000) throw new RouteError('too-far', 'These points are more than 30 km apart, too far for one map. Use straight lines or closer points.');
  return { center, radius };
}

const run: { [K in JobName]: (input: Jobs[K]['in'], id: number) => Promise<Jobs[K]['out']> } = {
  async generate({ start, targetM, preference }, id) {
    const g = await mapFor(id, start, reachFor(targetM), 500);
    return generate(g, start, targetM, preference, ctxFor(id), (alternative) => post({ id, type: 'found', alternative }));
  },
  async legs({ pairs, verifiedOnly }, id) {
    const { center, radius } = around(pairs.flat());
    const g = await mapFor(id, center, radius + 300, Math.max(1500, radius * 0.5));
    return pairs.map(([a, b]) => walk(g, a, b, verifiedOnly));
  },
  async profile({ segments }, id) {
    const { center, radius } = around(segments.flat());
    const g = await mapFor(id, center, radius + 50, 500);
    return segments.map((s) => profileOf(g, s));
  },
  areas: () => listAreas(),
  async deleteArea(id) { await deleteArea(id); return listAreas(); },
  async importArea({ text, name }) {
    let elements;
    try { const data = JSON.parse(text); elements = Array.isArray(data) ? data : data.elements; } catch { /* reported below */ }
    const covered = Array.isArray(elements) ? coverageOf(elements) : null;
    if (!covered) throw new RouteError('invalid', 'This is not an Overpass JSON map with paths. Export it with “out geom”.');
    const extract = toExtract(elements, { id: `file:${name}`, ...covered, source: name });
    if (!extract.ways.length) throw new RouteError('invalid', 'The paths in this map have no node ids. Export it with “out geom”.');
    await saveArea(extract);
    return listAreas();
  },
};

let queue = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<Request>) => {
  if (data.job === 'cancel') { cancelled.add(data.id); aborts.get(data.id)?.abort(); return; }
  const { id, job, input } = data;
  queue = queue.then(async () => {
    try {
      if (cancelled.has(id)) throw new RouteError('cancelled', 'Cancelled');
      post({ id, type: 'done', result: await (run[job] as (i: unknown, id: number) => Promise<unknown>)(input, id) });
    } catch (e) {
      const known = e instanceof RouteError;
      if (!known) console.error(e);
      post({ id, type: 'failed', code: known ? e.code : 'invalid', message: known ? e.message : 'Something went wrong while working on the map. Please try again.', suggest: known ? e.suggest : undefined });
    } finally { cancelled.delete(id); }
  });
};
