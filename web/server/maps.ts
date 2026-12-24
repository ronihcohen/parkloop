/**
 * A public map service: hands out areas of its own regions and nothing else.
 * No routing, no downloads on request, no files. Safe to put on the internet
 * behind a proxy, for copies of the app that have no server of their own.
 */
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { validLL } from '../src/engine/geo.ts';
import { Regions } from './country.ts';

const port = Number(process.env.PORT ?? 8151), host = process.env.HOST ?? '127.0.0.1';
const data = process.env.PARKLOOP_DATA ?? join(import.meta.dirname, '../data');
/** Pages that may use this service from a browser. */
const origins = (process.env.PARKLOOP_ORIGINS ?? '').split(',').filter(Boolean);
/** Header in which a trusted proxy names the visitor, such as cf-connecting-ip. */
const visitorHeader = process.env.PARKLOOP_VISITOR_HEADER?.toLowerCase();
const LIMIT = Number(process.env.PARKLOOP_LIMIT ?? 40), WINDOW = 10 * 60_000, WAITING = 6, MAX_RADIUS = 14_000;

const regions = new Regions(data);
let visits = new Map<string, number>();
setInterval(() => { visits = new Map(); }, WINDOW).unref();

// One thread prepares areas in turn, so a burst can use one core at most.
let worker: Worker | null = null, nextId = 1;
const waiting = new Map<number, (area: Uint8Array | null) => void>();
function prepare(center: [number, number], radius: number): Promise<Uint8Array | null> {
  if (!worker) {
    const w = worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: { dir: data } });
    w.on('message', (r: { id: number; type: string; result?: Uint8Array | null }) => { const done = waiting.get(r.id); waiting.delete(r.id); done?.(r.result ?? null); });
    const gone = (why: unknown) => {
      if (worker !== w) return;
      worker = null;
      console.error('Map thread stopped:', why);
      for (const done of waiting.values()) done(null);
      waiting.clear();
    };
    w.on('error', gone);
    w.on('exit', gone);
  }
  const id = nextId++;
  return new Promise((ok) => { waiting.set(id, ok); worker!.postMessage({ id, job: 'area', input: { center, radius } }); });
}

const json = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value));

export const server = createServer(async (req, res) => {
  try {
    const { origin } = req.headers;
    res.setHeader('vary', 'origin');
    res.setHeader('x-content-type-options', 'nosniff');
    if (origin && !origins.includes(origin)) return json(res, 403, { error: 'Not open to this page.' });
    if (origin) res.setHeader('access-control-allow-origin', origin);
    if (req.method !== 'GET') return json(res, 405, { error: 'Not allowed.' });
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/health') return json(res, 200, { parkloop: true, maps: regions.info });
    if (url.pathname !== '/area') return json(res, 404, { error: 'Not found.' });
    const [lat, lon, radius] = ['lat', 'lon', 'radius'].map((k) => Number(url.searchParams.get(k) || NaN));
    if (!validLL(lat, lon) || !(radius > 0 && radius <= MAX_RADIUS)) return json(res, 400, { error: 'Unknown area.' });
    if (!regions.covers([lat, lon], radius)) return json(res, 404, { error: 'No map of this place here.' });
    const visitor = String((visitorHeader && req.headers[visitorHeader]) || req.socket.remoteAddress), count = (visits.get(visitor) ?? 0) + 1;
    visits.set(visitor, count);
    if (count > LIMIT || waiting.size >= WAITING) { res.setHeader('retry-after', '60'); return json(res, count > LIMIT ? 429 : 503, { error: 'Too busy. Try again soon.' }); }
    // The headers go first: they tell the browser at once that a map is coming.
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'cache-control': 'private, max-age=3600' });
    res.flushHeaders();
    const area = await prepare([lat, lon], radius);
    if (area) res.end(area); else res.destroy();
  } catch (error) {
    console.error(error);
    if (!res.headersSent) json(res, 500, { error: 'Server error.' }); else res.destroy();
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.listen(port, host, () => console.log(`Map service on http://${host}:${port}: ${regions.info.map((m) => m.name).join(', ') || 'no maps yet'}`));
