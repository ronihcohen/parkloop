/** Typed calls into the worker. */
import type { Alternative, LL } from './types.ts';
import { RouteError, type ErrorCode } from './types.ts';
import type { JobName, Jobs, Reply } from './worker.ts';

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

export interface Hooks {
  onProgress?(message: string): void;
  onCandidate?(points: LL[]): void;
  onFound?(a: Alternative): void;
}
interface Pending extends Hooks { ok(v: unknown): void; no(e: Error): void }
const pending = new Map<number, Pending>();
let next = 1;

worker.onmessage = ({ data }: MessageEvent<Reply>) => {
  const p = pending.get(data.id);
  if (!p) return;
  if (data.type === 'progress') p.onProgress?.(data.message);
  else if (data.type === 'candidate') p.onCandidate?.(data.points);
  else if (data.type === 'found') p.onFound?.(data.alternative);
  else {
    pending.delete(data.id);
    if (data.type === 'done') p.ok(data.result);
    else p.no(new RouteError(data.code as ErrorCode, data.message, data.suggest));
  }
};

export function call<K extends JobName>(job: K, input: Jobs[K]['in'], hooks: Hooks = {}): { result: Promise<Jobs[K]['out']>; cancel(): void } {
  const id = next++;
  const result = new Promise<Jobs[K]['out']>((ok, no) => pending.set(id, { ...hooks, ok: ok as (v: unknown) => void, no }));
  worker.postMessage({ id, job, input });
  return { result, cancel: () => worker.postMessage({ id, job: 'cancel' }) };
}
