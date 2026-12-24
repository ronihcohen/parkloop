/** Map jobs, shared by the browser worker and the server. One at a time per runner. */
import type { Alternative, Ctx, Extract, LL, Preference, Profile, Pt } from './types.ts';
import { RouteError } from './types.ts';
import { Graph } from './graph.ts';
import { generate } from './generate.ts';
import { walk } from './manual.ts';
import { profileOf } from './audit.ts';
import { haversine } from './geo.ts';
import { download, reachFor } from './overpass.ts';
import type { AreaInfo } from './store.ts';

export interface Jobs {
  generate: { in: { start: LL; targetM: number; preference: Preference }; out: Alternative[] };
  /** Walking legs between consecutive points. */
  legs: { in: { pairs: [LL, LL][]; verifiedOnly: boolean }; out: LL[][] };
  profile: { in: { segments: Pt[][] }; out: Profile[] };
  /** Stores the server's map of an area in this browser, for offline use. */
  keep: { in: { center: LL; radius: number }; out: null };
  areas: { in: null; out: AreaInfo[] };
  deleteArea: { in: string; out: AreaInfo[] };
  importArea: { in: { text: string; name: string }; out: AreaInfo[] };
}
export type JobName = keyof Jobs;
/** Jobs that need the map. They run on a ParkLoop server when there is one, or in this browser. */
export type MapJob = 'generate' | 'legs' | 'profile';
export type Request = { [K in JobName]: { id: number; job: K; input: Jobs[K]['in'] } }[JobName] | { id: number; job: 'cancel' };
export type Reply =
  | { id: number; type: 'progress'; message: string }
  | { id: number; type: 'candidate'; points: LL[] }
  | { id: number; type: 'found'; alternative: Alternative }
  | { id: number; type: 'done'; result: unknown }
  | { id: number; type: 'failed'; code: string; message: string; suggest?: LL };

/** Where a runner finds maps before turning to Overpass. */
export interface MapSource {
  /** A map covering `reach`; up to `margin` more helps later requests reuse it. */
  find(center: LL, reach: number, margin: number): Promise<Extract | null>;
  save(e: Extract): Promise<void>;
  /** Another place to download from first. */
  fetch?(center: LL, reach: number, margin: number, signal: AbortSignal, progress: (m: string) => void): Promise<Extract | null>;
}
type Handlers = { [K in JobName]?: (input: Jobs[K]['in'], id: number) => Promise<Jobs[K]['out']> };

export const covers = (a: { center: LL; radius: number }, center: LL, radius: number) =>
  haversine(...a.center, ...center) + radius <= a.radius + 0.1;

function around(points: (Pt | LL)[]): { center: LL; radius: number } {
  let s = 90, n = -90, w = 180, e = -180;
  for (const [lat, lon] of points) { s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon); }
  const center: LL = [(s + n) / 2, (w + e) / 2];
  const radius = haversine(center[0], center[1], n, e);
  if (radius > 15_000) throw new RouteError('too-far', 'These points are more than 30 km apart, too far for one map. Use straight lines or closer points.');
  return { center, radius };
}

export function createRunner(post: (r: Reply) => void, source: MapSource, extra: Handlers = {}): (request: Request) => void {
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
  async function mapFor(id: number, center: LL, reach: number, margin: number): Promise<Graph> {
    let extract = graph && covers(graph.extract, center, reach) ? graph.extract : await source.find(center, reach, margin);
    if (!extract) {
      const abort = new AbortController();
      aborts.set(id, abort);
      const progress = (message: string) => post({ id, type: 'progress', message });
      try {
        extract = (await source.fetch?.(center, reach, margin, abort.signal, progress)) ?? null;
        if (abort.signal.aborted) throw new RouteError('cancelled', 'Cancelled');
        extract ??= await download(center, reach + margin, abort.signal, progress);
      } finally { aborts.delete(id); }
      if (extract.ways.length) await source.save(extract);
    }
    if (!extract.ways.length) throw new RouteError('no-map', 'OpenStreetMap has no walking paths mapped around here. Try another place.');
    if (graph?.extract !== extract) {
      post({ id, type: 'progress', message: 'Reading paths and sidewalks' });
      await breathe();
      graph = new Graph(extract);
    }
    return graph;
  }

  const run: Handlers = {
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
    ...extra,
  };

  let queue = Promise.resolve();
  return (data) => {
    if (data.job === 'cancel') { cancelled.add(data.id); aborts.get(data.id)?.abort(); return; }
    const { id, job, input } = data;
    queue = queue.then(async () => {
      try {
        if (cancelled.has(id)) throw new RouteError('cancelled', 'Cancelled');
        const work = Object.hasOwn(run, job) ? (run[job] as (i: unknown, id: number) => Promise<unknown>) : null;
        if (!work) throw new RouteError('invalid', 'Unknown request.');
        post({ id, type: 'done', result: await work(input, id) });
      } catch (e) {
        const known = e instanceof RouteError;
        if (!known) console.error(e);
        post({ id, type: 'failed', code: known ? e.code : 'invalid', message: known ? e.message : 'Something went wrong while working on the map. Please try again.', suggest: known ? e.suggest : undefined });
      } finally { cancelled.delete(id); }
    });
  };
}
