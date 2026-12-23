import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { buildRegion, Regions, inside, readPoly } from '../server/country.ts';
import { lineLength } from '../src/engine/geo.ts';

// ---- A tiny .osm.pbf writer, enough for one block of everything ----

const varint = (v: number): number[] => { const out = []; for (; v > 127; v = Math.floor(v / 128)) out.push((v % 128) + 128); return [...out, v]; };
const zig = (v: number) => varint(v < 0 ? -2 * v - 1 : 2 * v);
const num = (f: number, v: number) => [...varint(f * 8), ...varint(v)];
const len = (f: number, b: number[]) => [...varint(f * 8 + 2), ...varint(b.length), ...b];
const delta = (v: number[]) => v.flatMap((x, i) => zig(x - (i ? v[i - 1] : 0)));
const blobOf = (type: string, data: number[]) => {
  const blob = [...num(2, data.length), ...len(3, [...deflateSync(Uint8Array.from(data))])];
  const header = [...len(1, [...Buffer.from(type)]), ...num(3, blob.length)], size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return [...size, ...header, ...blob];
};
const BIG = 11_000_000_000; // real node ids no longer fit in 32 bits
/** A 1 km square of footpath around a park, the park as a relation, and an ordinary shop. */
function pbf(): Uint8Array {
  const words = [''], w = (s: string) => { const i = words.indexOf(s); return i < 0 ? words.push(s) - 1 : i; };
  const corners = [[32, 34.8], [32, 34.81], [32.009, 34.81], [32.009, 34.8]];
  const ids = [BIG, BIG + 1, BIG + 2, BIG + 3];
  const filler = len(5, new Array(300).fill(1)); // skipped field longer than 127 bytes
  const nodes = len(2, [...len(1, delta(ids)), ...filler, ...len(8, delta(corners.map((c) => Math.round(c[0] * 1e7)))), ...len(9, delta(corners.map((c) => Math.round(c[1] * 1e7))))]);
  const way = (id: number, refs: number[], tags: Record<string, string>) => len(3, [...num(1, id), ...len(2, Object.keys(tags).flatMap((k) => varint(w(k)))), ...len(3, Object.values(tags).flatMap((v) => varint(w(v)))), ...len(8, delta(refs))]);
  const ways = [way(1, [...ids, ids[0]], { highway: 'footway', name: 'שביל' }), way(2, ids.slice(0, 3), {}), way(3, [ids[2], ids[3], ids[0]], {}), way(4, ids, { shop: 'yes' })].flat();
  const relation = len(4, [...num(1, 9), ...len(2, varint(w('leisure'))), ...len(3, varint(w('park'))), ...len(8, [...varint(w('outer')), ...varint(w('outer'))]), ...len(9, delta([2, 3])), ...len(10, [1, 1])]);
  const groups = [nodes, ways, relation].flatMap((g) => len(2, g));
  const table = len(1, words.flatMap((s) => len(1, [...Buffer.from(s)])));
  return Uint8Array.from([...blobOf('OSMHeader', num(32, 1_790_000_000)), ...blobOf('OSMData', [...table, ...groups])]);
}
const POLY = 'none\n1\n 34 31\n 36 31\n 36 33\n 34 33\nEND\nEND\n';

const dir = mkdtempSync(join(tmpdir(), 'parkloop-'));
let base = '', close = () => {};
before(async () => {
  writeFileSync(join(dir, 'a.pbf'), pbf());
  writeFileSync(join(dir, 'a.poly'), POLY);
  buildRegion(join(dir, 'a.pbf'), join(dir, 'a.poly'), join(dir, 'maps/test.map'), 'Testland');
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist/index.html'), '<title>ParkLoop</title>');
  writeFileSync(join(dir, 'secret.txt'), 'secret');
  Object.assign(process.env, { PORT: '0', PARKLOOP_DATA: dir, PARKLOOP_DIST: join(dir, 'dist') });
  const { server } = await import('../server/main.ts');
  if (!server.listening) await new Promise((ok) => server.once('listening', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => { server.close(); server.closeAllConnections(); };
});
after(() => { close(); rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(), 50); });

const job = async (name: string, input: unknown, type = 'application/json') => {
  const r = await fetch(`${base}/api/job/${name}`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(input) });
  return { status: r.status, lines: r.status === 200 ? (await r.text()).trim().split('\n').map((l) => JSON.parse(l)) : [] };
};

test('a map file becomes paths and parks with exact ids and coordinates', () => {
  const c = new Regions(dir), e = c.around([32.004, 34.805], 2000)!;
  assert.deepEqual(c.info, [{ name: 'Testland', date: 1_790_000_000_000, paths: 1 }]);
  assert.equal(e.ways.length, 1);
  assert.deepEqual(e.ways[0].nodes, [BIG, BIG + 1, BIG + 2, BIG + 3, BIG]);
  assert.deepEqual(e.ways[0].pts.slice(0, 4), [32, 34.8, 32, 34.81]);
  assert.equal(e.ways[0].tags.name, 'שביל');
  assert.equal(e.greens.length, 1);
  assert.equal(e.greens[0].outer.length, 1);
  assert.equal(c.around([32.1, 34.805], 2000)!.ways.length, 0);
});

test('places outside or too near the border are left to Overpass', () => {
  const border = readPoly(POLY);
  assert.ok(inside(border, [32, 35], 5000));
  assert.ok(!inside(border, [32, 35.99], 5000));
  assert.ok(!inside(border, [51.5, -0.1], 5000));
  assert.equal(new Regions(dir).around([51.5, -0.1], 5000), null);
  // Not enough room for the margin, but enough for the request itself.
  assert.equal(new Regions(dir).around([32, 35.95], 4000, 2000)!.radius, 4000);
});

test('the server finds a loop and streams it', async () => {
  const { lines } = await job('generate', { start: [32, 34.8], targetM: 3900, preference: 'park' });
  assert.ok(lines.some((l) => l.type === 'progress') && lines.some((l) => l.type === 'found'));
  const last = lines.at(-1);
  assert.equal(last.type, 'done', JSON.stringify(last));
  assert.ok(Math.abs(lineLength(last.result[0].points) - 3900) < 195);
});

test('drawing and checking work on the server; problems keep their message', async () => {
  const legs = await job('legs', { pairs: [[[32, 34.802], [32, 34.808]]], verifiedOnly: false });
  assert.ok(Math.abs(lineLength(legs.lines.at(-1).result[0]) - 566) < 5);
  const profile = await job('profile', { segments: [legs.lines.at(-1).result[0]] });
  assert.equal(profile.lines.at(-1).result[0].names[0], 'שביל');
  const lost = (await job('generate', { start: [32.03, 34.805], targetM: 3900, preference: 'any' })).lines.at(-1);
  assert.equal(lost.type, 'failed');
});

test('bad requests are refused', async () => {
  assert.equal((await job('generate', { start: [320, 0], targetM: 5000, preference: 'park' })).status, 400);
  assert.equal((await job('deleteArea', 'x')).status, 400);
  assert.equal((await job('generate', { start: [32, 34.8], targetM: 3900, preference: 'park' }, 'text/plain')).status, 415);
  for (const path of ['/..%2fsecret.txt', '/../secret.txt', '/%2e%2e/secret.txt', '/nothing']) assert.equal((await fetch(base + path)).status, 404);
  assert.equal((await fetch(`${base}/api/area?lat=1`)).status, 400);
});

test('an area saved from Overpass is found again without a new download', async () => {
  // As the server stores it: away from every region it holds.
  const area = { id: 'x', center: [51.5, -0.1], radius: 3000, fetchedAt: 1, source: 'test', greens: [], ways: [{ id: 5, nodes: [1, 2, 3, 4, 1], pts: [51.5, -0.1, 51.5, -0.09, 51.507, -0.09, 51.507, -0.1, 51.5, -0.1], tags: { highway: 'footway' } }] };
  mkdirSync(join(dir, 'areas'), { recursive: true });
  writeFileSync(join(dir, 'areas/51.5_-0.1_3000.json.gz'), gzipSync(JSON.stringify(area)));
  const last = (await job('generate', { start: [51.5, -0.1], targetM: 2950, preference: 'any' })).lines.at(-1);
  assert.equal(last.type, 'done', JSON.stringify(last));
});

test('serves the app, its health and a copy of an area', async () => {
  assert.match(await (await fetch(base)).text(), /ParkLoop/);
  assert.equal((await (await fetch(`${base}/api/health`)).json()).maps[0].name, 'Testland');
  assert.equal((await (await fetch(`${base}/api/area?lat=32&lon=34.805&radius=2000`)).json()).ways.length, 1);
  assert.equal((await fetch(`${base}/api/area?lat=41&lon=0&radius=2000`)).status, 404);
});
