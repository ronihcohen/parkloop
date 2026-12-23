import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { download, TIMING } from '../src/engine/overpass.ts';
import { RouteError } from '../src/engine/types.ts';
import { ElementReader } from '../src/engine/stream.ts';

Object.assign(TIMING, { hedge: 40, first: 300, stall: 60, retry: 10 });
const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });

const map = JSON.stringify({ elements: [{ type: 'way', id: 1, nodes: [1, 2], geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 1 }], tags: { highway: 'path' } }] });
type Answer = (signal: AbortSignal) => Promise<Response>;
/** Serves answers by host, recording who was asked. */
function serve(answers: Record<string, Answer>) {
  const asked: string[] = [];
  globalThis.fetch = ((url: string, init: RequestInit) => { const host = new URL(url).host.split('.')[0]; asked.push(host); return answers[host](init.signal!); }) as typeof fetch;
  return asked;
}
const good: Answer = async () => new Response(map);
const full: Answer = async () => new Response('at capacity', { status: 502 });
const html: Answer = async () => new Response('<html>Error: runtime error</html>');
const down: Answer = async () => { throw new TypeError('Failed to fetch'); };
const silent: Answer = (signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(new DOMException('', 'AbortError'))));
/** Sends the map in pieces, `gap` ms apart. */
const drip = (gap: number, pieces: number, upTo = pieces): Answer => async (signal) => new Response(new ReadableStream({
  async start(c) {
    signal.addEventListener('abort', () => { try { c.error(new DOMException('', 'AbortError')); } catch { /* closed */ } });
    const bytes = new TextEncoder().encode(map), size = Math.ceil(bytes.length / pieces);
    try { for (let i = 0; i < upTo; i++) { c.enqueue(bytes.slice(i * size, (i + 1) * size)); await new Promise((ok) => setTimeout(ok, gap)); } if (upTo === pieces) c.close(); } catch { /* aborted */ }
  },
}));
const get = (signal = new AbortController().signal) => download([0, 0], 1000, signal, () => {});
const says = (text: RegExp) => (e: unknown) => e instanceof RouteError && e.code === 'network' && text.test(e.message);

test('a healthy first server is the only one asked', async () => {
  const asked = serve({ z: good });
  assert.equal((await get()).ways.length, 1);
  assert.deepEqual(asked, ['z']);
});
test('a full server hands over to the next', async () => {
  serve({ z: full, lz4: good });
  assert.equal((await get()).source, 'lz4.overpass-api.de');
});
test('an HTML error page sent as 200 is not taken for a map', async () => {
  serve({ z: html, lz4: html, overpass: good });
  assert.equal((await get()).source, 'overpass.private.coffee');
});
test('a silent server is overtaken instead of waited out', async () => {
  serve({ z: silent, lz4: good });
  const t = Date.now();
  assert.equal((await get()).source, 'lz4.overpass-api.de');
  assert.ok(Date.now() - t < 200);
});
test('a slow download that keeps moving is allowed to finish', async () => {
  serve({ z: drip(30, 15), lz4: down, overpass: down });
  assert.equal((await get()).source, 'z.overpass-api.de');
});
test('a download that stalls is dropped for the next server', async () => {
  serve({ z: drip(5, 10, 3), lz4: good });
  assert.equal((await get()).source, 'lz4.overpass-api.de');
});
test('the message names the real problem', async () => {
  const asked = serve({ z: full, lz4: full, overpass: html });
  await assert.rejects(get(), says(/full right now/));
  assert.equal(asked.length, 6); // a full house is worth one more try
  serve({ z: down, lz4: down, overpass: down });
  await assert.rejects(get(), says(/could not be reached/));
  serve({ z: html, lz4: html, overpass: html });
  await assert.rejects(get(), says(/fault/));
});
test('stopping cancels at once', async () => {
  serve({ z: silent });
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 10);
  await assert.rejects(get(abort.signal), (e) => e instanceof RouteError && e.code === 'cancelled');
});

test('elements survive being cut anywhere, with braces and accents in names', () => {
  const elements = [{ type: 'way', id: 1, tags: { name: 'a } ] " \\\\ {', other: 'Straße 東京 פארק' } }, { type: 'relation', members: [{ geometry: [{ lat: 1 }] }] }];
  const bytes = new TextEncoder().encode(JSON.stringify({ osm3s: { note: '[x', list: [1, 2] }, elements, remark: 'end' }, null, 1));
  for (let size = 1; size < 40; size++) {
    const got: unknown[] = [], reader = new ElementReader((e) => got.push(e));
    for (let i = 0; i < bytes.length; i += size) reader.push(bytes.slice(i, i + size));
    assert.deepEqual(got, elements);
    assert.deepEqual(reader.end(), { osm3s: { note: '[x', list: [1, 2] }, elements: [], remark: 'end' });
  }
  const cut = new ElementReader(() => {});
  cut.push(bytes.slice(0, 200));
  assert.throws(() => cut.end());
});
