/**
 * Typed calls to the engine. Map jobs go to the ParkLoop server that served
 * the page. Without one, or when it cannot be reached, this browser does them.
 */
import type { Alternative, LL } from './types.ts';
import { RouteError, type ErrorCode } from './types.ts';
import type { JobName, Jobs, MapJob, Reply } from './jobs.ts';

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

export interface Hooks {
  onProgress?(message: string): void;
  onCandidate?(points: LL[]): void;
  onFound?(a: Alternative): void;
}
interface Pending extends Hooks { ok(v: unknown): void; no(e: Error): void }

/** Passes a message on. True once the job is over. */
function deliver(p: Pending, data: Reply): boolean {
  if (data.type === 'progress') p.onProgress?.(data.message);
  else if (data.type === 'candidate') p.onCandidate?.(data.points);
  else if (data.type === 'found') p.onFound?.(data.alternative);
  else if (data.type === 'done') { p.ok(data.result); return true; }
  else { p.no(new RouteError(data.code as ErrorCode, data.message, data.suggest)); return true; }
  return false;
}

// ---- In this browser ----

const pending = new Map<number, Pending>();
let next = 1;
worker.onmessage = ({ data }: MessageEvent<Reply>) => {
  const p = pending.get(data.id);
  if (p && deliver(p, data)) pending.delete(data.id);
};
function local(job: JobName, input: unknown, p: Pending): () => void {
  const id = next++;
  pending.set(id, p);
  worker.postMessage({ id, job, input });
  return () => worker.postMessage({ id, job: 'cancel' });
}

// ---- On the server ----

export interface ServerInfo { /** Regions it holds itself. */ maps: { name: string; date: number }[] }
let known: ServerInfo | false | undefined;

/** The server behind this page, or null. Asks again after a failed connection. */
export async function server(): Promise<ServerInfo | null> {
  if (known === undefined) {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 4000);
    try {
      const r = await fetch('api/health', { signal: abort.signal, cache: 'no-store' });
      const info = r.ok ? await r.json().catch(() => null) : null;
      known = info?.parkloop ? { maps: info.maps ?? [] } : false; // false: plain file hosting
    } catch { /* offline: stay undecided */ } finally { clearTimeout(timer); }
  }
  return known || null;
}

/** Resolves to false when the server never took the job, so the browser can. */
async function remote(job: MapJob, input: unknown, p: Pending, signal: AbortSignal): Promise<boolean> {
  let begun = false;
  try {
    const r = await fetch(`api/job/${job}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal });
    if (!r.ok || !r.body) return false;
    const reader = r.body.getReader(), decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('cut off');
      begun = true;
      const lines = (text + decoder.decode(value, { stream: true })).split('\n');
      text = lines.pop()!;
      for (const line of lines) if (deliver(p, JSON.parse(line))) return true;
    }
  } catch {
    if (signal.aborted) { p.no(new RouteError('cancelled', 'Cancelled')); return true; }
    known = undefined;
    if (!begun) return false;
    p.no(new RouteError('network', 'The connection to the ParkLoop server was lost. Please try again.'));
    return true;
  }
}

const REMOTE: JobName[] = ['generate', 'legs', 'profile'] satisfies MapJob[];

export function call<K extends JobName>(job: K, input: Jobs[K]['in'], hooks: Hooks = {}): { result: Promise<Jobs[K]['out']>; cancel(): void } {
  let stop = () => {};
  const result = new Promise<Jobs[K]['out']>((ok, no) => {
    const p: Pending = { ...hooks, ok: ok as (v: unknown) => void, no };
    if (!REMOTE.includes(job)) { stop = local(job, input, p); return; }
    const abort = new AbortController();
    stop = () => abort.abort();
    void (async () => {
      if ((await server()) && (await remote(job as MapJob, input, p, abort.signal))) return;
      if (abort.signal.aborted) { no(new RouteError('cancelled', 'Cancelled')); return; }
      stop = local(job, input, p);
    })();
  });
  return { result, cancel: () => stop() };
}
