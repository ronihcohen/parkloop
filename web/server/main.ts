/** Serves the app and does its routing: npm start */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import type { MapJob, Reply } from '../src/engine/jobs.ts';
import { validLL } from '../src/engine/geo.ts';
import { Regions } from './country.ts';

const port = Number(process.env.PORT ?? 8150), host = process.env.HOST ?? '127.0.0.1';
const data = process.env.PARKLOOP_DATA ?? join(import.meta.dirname, '../data');
const dist = process.env.PARKLOOP_DIST ?? join(import.meta.dirname, '../dist');
const THREADS = 2, MAX_BODY = 8e6;
const JOBS: MapJob[] = ['generate', 'legs', 'profile'];

// ---- Routing threads, started when first needed ----

interface Thread { worker: Worker; jobs: Map<number, (r: Reply) => void> }
const threads: Thread[] = [];
let nextId = 1;
function thread(): Thread {
  const free = threads.find((t) => !t.jobs.size);
  if (free) return free;
  if (threads.length >= THREADS) return threads.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
  const t: Thread = { worker: new Worker(new URL('./worker.ts', import.meta.url), { workerData: { dir: data } }), jobs: new Map() };
  t.worker.on('message', (r: Reply) => { const reply = t.jobs.get(r.id); if (r.type === 'done' || r.type === 'failed') t.jobs.delete(r.id); reply?.(r); });
  const gone = (why: unknown) => {
    if (!threads.includes(t)) return;
    threads.splice(threads.indexOf(t), 1);
    console.error('Routing thread stopped:', why);
    for (const [id, reply] of t.jobs) reply({ id, type: 'failed', code: 'invalid', message: 'The server stopped while working on this. Please try again.' });
  };
  t.worker.on('error', gone);
  t.worker.on('exit', gone);
  threads.push(t);
  return t;
}
function start(job: string, input: unknown, reply: (r: Reply) => void): () => void {
  const t = thread(), id = nextId++;
  t.jobs.set(id, reply);
  t.worker.postMessage({ id, job, input });
  return () => { if (t.jobs.has(id)) t.worker.postMessage({ id, job: 'cancel' }); };
}

// ---- API ----

async function body(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of req) { size += p.length; if (size > MAX_BODY) throw new Error('too large'); parts.push(p); }
  return JSON.parse(Buffer.concat(parts).toString());
}
const point = (p: unknown) => Array.isArray(p) && p.length >= 2 && validLL(p[0], p[1]);
const list = (a: unknown, each: (v: unknown) => boolean) => Array.isArray(a) && a.length > 0 && a.every(each);
function valid(job: MapJob, i: Record<string, unknown> | null): boolean {
  if (!i || typeof i !== 'object') return false;
  if (job === 'generate') return point(i.start) && typeof i.targetM === 'number' && ['park', 'strict', 'any'].includes(i.preference as string);
  if (job === 'legs') return list(i.pairs, (p) => Array.isArray(p) && p.length === 2 && p.every(point)) && (i.pairs as unknown[]).length <= 100;
  return list(i.segments, (s) => list(s, point));
}

const regions = new Regions(data);
const json = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value));

/** Streams progress, then the result, one JSON message per line. Closing the request cancels it. */
async function runJob(req: IncomingMessage, res: ServerResponse, job: string) {
  if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'Send JSON.' });
  let input: unknown;
  try { input = await body(req); } catch { return json(res, 400, { error: 'Unreadable request.' }); }
  if (!JOBS.includes(job as MapJob) || !valid(job as MapJob, input as Record<string, unknown>)) return json(res, 400, { error: 'Unknown or incomplete request.' });
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  const cancel = start(job, input, (r) => { if (res.writableEnded || res.destroyed) return; res.write(`${JSON.stringify(r)}\n`); if (r.type === 'done' || r.type === 'failed') res.end(); });
  res.on('close', cancel);
}

// ---- The built app, held in memory ----

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
let files = new Map<string, { raw: Buffer; gz: Buffer | null; type: string }>(), built = 0;
function load() {
  const page = join(dist, 'index.html');
  if (!existsSync(page) || statSync(page).mtimeMs === built) return;
  built = statSync(page).mtimeMs;
  files = new Map(readdirSync(dist, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => {
    const path = join(f.parentPath, f.name), raw = readFileSync(path), type = TYPES[extname(path)] ?? 'application/octet-stream';
    return [path.slice(dist.length).replaceAll('\\', '/'), { raw, type, gz: /text|svg|json/.test(type) ? gzipSync(raw) : null }];
  }));
}

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname.startsWith('/api/job/')) return await runJob(req, res, url.pathname.slice(9));
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Not allowed.' });
    if (url.pathname === '/api/health') return json(res, 200, { parkloop: true, maps: regions.info });
    if (url.pathname === '/api/area') {
      const [lat, lon, radius] = ['lat', 'lon', 'radius'].map((k) => parseFloat(url.searchParams.get(k) ?? ''));
      if (!validLL(lat, lon) || !(radius > 0 && radius <= 16_000)) return json(res, 400, { error: 'Unknown area.' });
      return void start('area', { center: [lat, lon], radius }, (r) => {
        const e = r.type === 'done' ? (r.result as Uint8Array | null) : null;
        if (e) res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'cache-control': 'no-store' }).end(e); else json(res, 404, { error: 'No map here yet.' });
      });
    }
    load();
    const path = url.pathname === '/' ? '/index.html' : url.pathname, file = files.get(path);
    if (!file) return json(res, 404, { error: 'Not found.' });
    const gz = file.gz && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
    res.writeHead(200, { 'content-type': file.type, 'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache', 'x-content-type-options': 'nosniff', ...(gz && { 'content-encoding': 'gzip' }), vary: 'accept-encoding' });
    res.end(req.method === 'HEAD' ? undefined : gz ? file.gz : file.raw);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) json(res, 500, { error: 'Server error.' }); else res.destroy();
  }
});
server.listen(port, host, () => {
  const maps = regions.info.map((m) => `${m.name} (${new Date(m.date).toISOString().slice(0, 10)})`);
  console.log(`ParkLoop on http://${host}:${port}, own maps: ${maps.join(', ') || 'none, see npm run map'}`);
});
