import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { toExtract, assembleRings, type OsmElement } from '../src/engine/extract.ts';
import { Graph, bridges } from '../src/engine/graph.ts';
import { assessWay, Level } from '../src/engine/safety.ts';
import { GreenIndex } from '../src/engine/green.ts';
import { hasRepeat, sharedFraction } from '../src/engine/quality.ts';
import { profileOf } from '../src/engine/audit.ts';
import { generate, netFor } from '../src/engine/generate.ts';
import { compress, findLoop } from '../src/engine/search.ts';
import { walk } from '../src/engine/manual.ts';
import { lineLength, haversine } from '../src/engine/geo.ts';
import { noCtx, RouteError, type LL, type Tags } from '../src/engine/types.ts';

const load = (name: string) => JSON.parse(gunzipSync(readFileSync(new URL(`./fixtures/${name}`, import.meta.url))).toString());
const golden = load('golden.json.gz');
const elements: OsmElement[] = load('yarkon.osm.json.gz').elements;
const graph = new Graph(toExtract(elements, { id: 't', center: golden.center, radius: golden.radius, source: 'test' }));
const close = (a: number, b: number, tolerance: number, what = '') => assert.ok(Math.abs(a - b) <= tolerance, `${what} ${a} is not ${b}`);
const code = (c: string) => (e: unknown) => e instanceof RouteError && e.code === c;

/** Rebuilds "node-node" names for edges, as the golden file uses OSM ids. */
const ids: number[] = [];
{
  const seen = new Map<string, number>();
  for (const w of graph.extract.ways) w.nodes.forEach((n, i) => seen.set(`${w.pts[2 * i]},${w.pts[2 * i + 1]}`, n));
  for (let n = 0; n < graph.nodeCount; n++) ids.push(seen.get(`${graph.lat[n]},${graph.lon[n]}`)!);
}
const edgeKey = (e: number) => { const p = ids[graph.a[e]], q = ids[graph.b[e]]; return p < q ? `${p}-${q}` : `${q}-${p}`; };

test('matches the desktop engine: every way gets the same verdict', () => {
  for (const w of graph.extract.ways) assert.equal(assessWay(w.tags).level, golden.levels[w.id], JSON.stringify(w.tags));
});

test('matches the desktop engine: edges, lengths and green share', () => {
  let count = 0, strict = 0;
  for (let e = 0; e < graph.edgeCount; e++) {
    if (graph.level[e] > Level.Local) continue;
    count++;
    if (graph.level[e] === Level.Verified) strict++;
    const [len, green] = golden.edges[edgeKey(e)];
    close(graph.len[e], len, 1e-6, 'length');
    close(graph.green(e), green, 1e-6, `green share of ${edgeKey(e)}`);
  }
  assert.equal(count, Object.keys(golden.edges).length);
  assert.equal(strict, golden.strict_edges);
});

test('matches the desktop engine: bridges', () => {
  for (const [level, want] of [[Level.Local, golden.bridges], [Level.Verified, golden.strict_bridges]] as const) {
    const on = Uint8Array.from({ length: graph.edgeCount }, (_, e) => (graph.level[e] <= level ? 1 : 0));
    assert.deepEqual(bridges(graph, on).map(edgeKey).sort(), [...want].sort());
  }
});

test('matches the desktop engine: route audit, green share and repeats', () => {
  for (const r of golden.routes) {
    const p = profileOf(graph, r.points, Level.Local);
    close(p.length, r.distance, 1e-3);
    close(p.greenM / p.length, r.green, 1e-6, 'green');
    close(p.checkedM, r.checked, 1e-3, 'checked');
    close(p.unverifiedM, r.unknown, 1e-3, 'unverified');
    close(p.excludedM, r.rejected, 1e-3, 'excluded');
    assert.equal(hasRepeat(r.points), r.repeated > 1e-4);
    assert.ok(r.doubled > 1 && hasRepeat([...r.points, ...r.points.slice(1, 4)]));
    const rough = profileOf(graph, r.rough);
    close(rough.checkedM, r.rough_checked, 0.5, 'rounded checked');
    close(rough.unverifiedM, r.rough_unknown, 0.5, 'rounded unverified');
    close(rough.excludedM, r.rough_rejected, 0.5, 'rounded excluded');
  }
  golden.routes.forEach((a: { points: LL[] }, i: number) => golden.routes.forEach((b: { points: LL[] }, j: number) =>
    close(sharedFraction(a.points, b.points), golden.shared[i][j], 1e-3, `shared ${i} ${j}`)));
});

test('loops are closed, on target, repeat nothing, differ, and rival the desktop ones', async () => {
  for (const want of golden.routes) {
    const found = await generate(graph, golden.center, want.km * 1000, 'park', noCtx);
    assert.ok(found.length >= 1);
    let best = 0;
    found.forEach((a, i) => {
      assert.deepEqual(a.points[0], a.points.at(-1));
      close(a.profile.length, want.km * 1000, want.km * 50, 'distance');
      assert.ok(!hasRepeat(a.points));
      assert.equal(a.profile.excludedM, 0);
      for (const b of found.slice(0, i)) assert.ok(Math.min(sharedFraction(a.points, b.points), sharedFraction(b.points, a.points)) <= 0.7 + 1e-6);
      best = Math.max(best, a.profile.greenM / a.profile.length);
    });
    assert.ok(best >= want.green - 0.1, `${want.km} km: ${best} green against ${want.green}`);
  }
});

test('parks-only loops never leave green areas; outside starts are explained', async () => {
  const nodes = [...Array(graph.nodeCount).keys()];
  const outside = graph.point(nodes.find((n) => !graph.greens.has(...graph.point(n)))!);
  await assert.rejects(generate(graph, outside, 2000, 'strict', noCtx), code('start-outside'));
  const net = netFor(graph, Level.Verified, true);
  const start = graph.point(nodes.find((n) => net.capacity[n] > 4000 && graph.greens.has(...graph.point(n)))!);
  const found = await generate(graph, start, 2000, 'strict', noCtx);
  assert.ok(found.length);
  for (const a of found) close(a.profile.greenM, a.profile.length, 0.01);
});

// ---- Synthetic maps ----

const way = (id: number, nodes: number[], at: (n: number) => LL, tags: Tags = { highway: 'footway' }): OsmElement =>
  ({ type: 'way', id, nodes, geometry: nodes.map((n) => ({ lat: at(n)[0], lon: at(n)[1] })), tags });
const build = (els: OsmElement[], center: LL = [0.04, 0.04]) => new Graph(toExtract(els, { id: 's', center, radius: 5000, source: 'test' }));

test('finds the rim of a wheel, which out-and-back searches miss', async () => {
  const at = (n: number): LL => n === 12 ? [0.04, 0.04] : [0.04 + 0.0143 * Math.sin(n * Math.PI / 6), 0.04 + 0.0143 * Math.cos(n * Math.PI / 6)];
  const els = [...Array(12).keys()].flatMap((i) => [way(i, [i, (i + 1) % 12], at), way(20 + i, [i, 12], at)]);
  const rim = [...Array(12).keys()].reduce((s, i) => s + haversine(...at(i), ...at((i + 1) % 12)), 0);
  const [a] = await generate(build(els), at(0), rim, 'any', noCtx);
  close(a.profile.length, rim, rim * 0.05);
  assert.ok(!hasRepeat(a.points));
});

const square = (n: number): LL => ([[0, 0], [0, 0.009], [0.009, 0.009], [0.009, 0], [0, -0.004]] as LL[])[n];
test('a dead-end start has no loop; its junction does', async () => {
  const g = build([way(1, [0, 1, 2, 3, 0], square), way(2, [4, 0], square)], [0, 0]);
  await assert.rejects(generate(g, square(4), 4000, 'any', noCtx), (e) => code('too-small')(e) && assert.deepEqual((e as RouteError).suggest, square(0)) === undefined);
  assert.equal((await generate(g, square(0), 4000, 'any', noCtx)).length, 1);
  await assert.rejects(generate(g, square(0), 9000, 'any', noCtx), code('too-small'));
});

test('one-way walking rules hold through compressed chains', async () => {
  const g = build([way(1, [0, 1, 2, 3, 0], square, { highway: 'footway', 'oneway:foot': 'yes' })], [0, 0]);
  const arcs = [...compress(netFor(g, Level.Verified, false), 0, 5000).values()].flat();
  assert.equal(arcs.length, 1);
  const [a] = await generate(g, square(0), 4000, 'any', noCtx);
  assert.deepEqual(a.points[1], square(1));
});

test('a used-up budget is reported as incomplete', async () => {
  const net = netFor(graph, Level.Local, false);
  const root = [...Array(graph.nodeCount).keys()].reduce((p, n) => (net.capacity[n] > net.capacity[p] ? n : p), 0);
  const r = await findLoop(net, root, 4000, { preferGreen: true, seed: 0, offered: [], ctx: noCtx, limits: { expansions: 50, pairs: 1 } });
  assert.ok(r.incomplete);
});

test('cancelling stops the search', async () => {
  const ctx = { tick() { throw new RouteError('cancelled', 'Cancelled'); } };
  await assert.rejects(generate(graph, golden.center, 4000, 'park', ctx), code('cancelled'));
});

test('green share handles holes, overlaps, boundaries and split relations', () => {
  const box = (s: number, w: number, n: number, e: number) => [s, w, s, e, n, e, n, w, s, w];
  const g = new GreenIndex([{ outer: [box(0, 0, 1, 1)], inner: [box(0.4, 0.4, 0.6, 0.6)] }, { outer: [box(0, 0.5, 1, 2)], inner: [] }]);
  close(g.fraction(0.5, 0, 0.5, 1), 0.9, 1e-9);
  close(g.fraction(0.5, -1, 0.5, 3), (0.4 + 1.5) / 4, 1e-9);
  assert.equal(g.fraction(0, 0.1, 0, 0.9), 1); // along the edge of the park
  assert.equal(g.fraction(-0.1, 0, -0.1, 1), 0);
  assert.ok(g.has(0.2, 0.2) && !g.has(0.45, 0.45));
  assert.equal(assembleRings([[0, 0, 0, 1], [1, 1, 0, 1], [1, 1, 1, 0, 0, 0], [5, 5, 6, 6]]).length, 1);
});

test('separate parallel paths and point crossings are not repeats; resampled overlaps are', () => {
  assert.ok(!hasRepeat([[0, 0], [0, 0.01], [0.00001, 0.01], [0.00001, 0]]));
  assert.ok(!hasRepeat([[0, 0], [0.01, 0.01], [0.01, 0], [0, 0.01]]));
  assert.ok(hasRepeat([[0, 0], [0, 0.01], [0.01, 0.01], [0, 0.007], [0, 0.003]]));
});

test('drawing follows the shortest walkable path and snaps mid-edge', () => {
  const g = build([way(1, [0, 1, 2, 3, 0], square)], [0, 0]);
  const path = walk(g, [0.0001, 0.003], [0.005, 0.0091], true);
  assert.deepEqual(path[1], square(1));
  assert.equal(path.length, 3);
  close(path[0][0], 0, 1e-9);
  assert.equal(walk(g, [0, 0.002], [0, 0.004], true).length, 2);
  assert.throws(() => walk(g, [0.0045, 0.0045], [0, 0.004], true), code('too-far'));
});

test('verified-only drawing refuses streets without sidewalk tags', () => {
  const g = build([way(1, [0, 1, 2, 3, 0], square, { highway: 'residential' })], [0, 0]);
  assert.throws(() => walk(g, square(0), square(1), true), code('too-far'));
  close(lineLength(walk(g, square(0), square(2), false)), 2002, 5);
});

test('a stray path fragment near a click does not trap the route', () => {
  const stray: LL[] = [[0.0002, 0.002], [0.0002, 0.0024]];
  const g = build([way(1, [0, 1, 2, 3, 0], square), way(2, [10, 11], (n) => stray[n - 10])], [0, 0]);
  const path = walk(g, [0.0002, 0.0022], [0, 0.006], false);
  close(path[0][0], 0, 1e-9);
  close(lineLength(path), 423, 5);
});

test('a full marathon fits in a small street grid, close to 42.2 km and without repeats', async () => {
  // 31 by 31 streets, 100 m apart: 186 km of street, but its outer ring is only 12 km.
  const size = 31, id = (r: number, c: number) => r * size + c + 1;
  const at = (r: number, c: number): LL => [32 + r * 0.0009, 34.8 + c * 0.00106];
  const line = (way: number, cells: [number, number][]) => ({
    type: 'way', id: way, tags: { highway: 'footway' },
    nodes: cells.map(([r, c]) => id(r, c)), geometry: cells.map(([r, c]) => ({ lat: at(r, c)[0], lon: at(r, c)[1] })),
  });
  const all = [...Array(size).keys()];
  const els = all.flatMap((k) => [line(1000 + k, all.map((c) => [k, c])), line(2000 + k, all.map((r) => [r, k]))]);
  const [a] = await generate(build(els), at(15, 15), 42_200, 'any', noCtx, undefined, { count: 1 });
  assert.ok(Math.abs(a.profile.length - 42_200) < 42_200 * 0.02, `${a.profile.length}`);
  assert.equal(hasRepeat(a.points), false);
});

test('a pin on a big lawn still reaches the paths around it', async () => {
  const g = build([way(1, [0, 1, 2, 3, 0], square)], [0, 0]);
  const [a] = await generate(g, [0.0012, 0.0012], 4000, 'any', noCtx); // 189 m from the nearest corner
  assert.ok(a.startOffsetM > 80 && a.startOffsetM < 250, `${a.startOffsetM}`);
});

test('a nearby street beats a checked path further away', async () => {
  const shift = (n: number): LL => [square(n)[0] + 0.0012, square(n)[1] + 0.0012];
  const g = build([way(1, [0, 1, 2, 3, 0], square), way(2, [10, 11, 12, 13, 10], (n) => shift(n - 10), { highway: 'residential' })], [0, 0]);
  const [a] = await generate(g, shift(0), 4000, 'any', noCtx);
  assert.ok(a.startOffsetM < 1, `${a.startOffsetM}`);
});
