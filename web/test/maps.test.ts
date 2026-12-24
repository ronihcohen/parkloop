import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { fromService, SERVICE } from '../src/engine/mapservice.ts';
import type { LL } from '../src/engine/types.ts';

const dir = mkdtempSync(join(tmpdir(), 'parkloop-maps-')), page = 'https://good.example';
let base = '', close = () => {};
/** A region file with one path, written directly in the server's format. */
function region() {
  const tile = gzipSync(JSON.stringify({ ways: [{ id: 1, nodes: [1, 2], pts: [32, 34.8, 32, 34.81], tags: { highway: 'footway' } }], greens: [] }));
  const index = gzipSync(JSON.stringify({ name: 'Testland', date: 1, paths: 1, border: [[[31, 34.78], [31, 36], [33, 36], [33, 34.78]]], tiles: [{ box: [32, 34.8, 32, 34.81], at: 0, size: tile.length }] })), size = Buffer.alloc(4);
  size.writeUInt32BE(index.length);
  return Buffer.concat([tile, index, size]);
}
before(async () => {
  mkdirSync(join(dir, 'maps'));
  writeFileSync(join(dir, 'maps/test.map'), region());
  Object.assign(process.env, { PORT: '0', PARKLOOP_DATA: dir, PARKLOOP_ORIGINS: page, PARKLOOP_VISITOR_HEADER: 'cf-connecting-ip', PARKLOOP_LIMIT: '3' });
  const { server } = await import('../server/maps.ts');
  if (!server.listening) await new Promise((ok) => server.once('listening', ok));
  SERVICE.url = base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => { server.close(); server.closeAllConnections(); };
});
after(() => { close(); rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(), 50); });

const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => fetch(base + path, { method, headers });
const ask = (at: LL, reach = 1000, margin = 500) => fromService(at, reach, margin, new AbortController().signal, () => {});

test('hands out areas to the right page only', async () => {
  const r = await get('/area?lat=32&lon=34.805&radius=2000', { origin: page, 'cf-connecting-ip': 'a' });
  assert.equal(r.headers.get('access-control-allow-origin'), page);
  assert.equal((await r.json()).ways.length, 1);
  assert.equal((await get('/health', { origin: 'https://bad.example' })).status, 403);
});
test('does nothing else', async () => {
  for (const path of ['/', '/api/job/generate', '/maps/test.map', '/..%2fmaps/test.map']) assert.equal((await get(path)).status, 404);
  assert.equal((await get('/area', {}, 'POST')).status, 405);
  for (const q of ['', '?lat=32&lon=34.8', '?lat=32&lon=34.8&radius=99000', '?lat=x&lon=1&radius=5']) assert.equal((await get(`/area${q}`)).status, 400);
  assert.equal((await get('/area?lat=51.5&lon=0&radius=2000')).status, 404);
});
test('one visitor cannot take it all', async () => {
  const from = async (ip: string) => { const r = await get('/area?lat=32&lon=34.805&radius=900', { 'cf-connecting-ip': ip }); await r.arrayBuffer(); return r.status; };
  assert.deepEqual([await from('b'), await from('b'), await from('b'), await from('b'), await from('c')], [200, 200, 200, 429, 200]);
});
test('the app takes what it can get, and otherwise moves on', async () => {
  assert.equal((await ask([32, 34.805]))!.radius, 1500);
  assert.equal((await ask([32, 34.795]))!.radius, 1000); // no room for the margin
  assert.equal(await ask([51.5, 0]), null);
  SERVICE.url = 'http://127.0.0.1:1';
  assert.equal(await ask([32, 34.805]), null);
  SERVICE.url = '';
  assert.equal(await ask([32, 34.805]), null);
});
