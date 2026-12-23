/** Shortest walking path between two points, for drawing by hand. */
import type { LL } from './types.ts';
import { RouteError } from './types.ts';
import { haversine, Heap, pointSegment } from './geo.ts';
import type { Graph } from './graph.ts';
import { Level } from './safety.ts';
import { SNAP_M } from './generate.ts';

interface Snap { edge: number; /** Fraction from the edge's a end. */ t: number; at: LL; off: number }

const partsCache = new WeakMap<Graph, Map<Level, Int32Array>>();
/** Which connected piece of the network each node belongs to. */
function parts(g: Graph, level: Level): Int32Array {
  const cache = partsCache.get(g) ?? partsCache.set(g, new Map()).get(g)!;
  const known = cache.get(level);
  if (known) return known;
  const part = new Int32Array(g.nodeCount).fill(-1);
  for (let root = 0; root < g.nodeCount; root++) {
    if (part[root] >= 0) continue;
    part[root] = root;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      for (let k = g.head[n]; k < g.head[n + 1]; k++) {
        const e = g.adj[k], m = g.other(e, n);
        if (g.level[e] <= level && part[m] < 0) { part[m] = root; stack.push(m); }
      }
    }
  }
  cache.set(level, part);
  return part;
}

/** The nearest spot on each separate piece of the network within reach. */
function snaps(g: Graph, p: LL, level: Level): Map<number, Snap> {
  const { segs, plane } = g, x = plane.x(p[1]), y = plane.y(p[0]), r = SNAP_M * 1.05, part = parts(g, level);
  const found = new Map<number, Snap>();
  for (const s of segs.query(x - r, y - r, x + r, y + r)) {
    const e = g.segEdge[s];
    if (e < 0 || g.level[e] > level) continue;
    const a = g.a[e], b = g.b[e];
    const [, t] = pointSegment(x, y, plane.x(g.lon[a]), plane.y(g.lat[a]), plane.x(g.lon[b]), plane.y(g.lat[b]));
    const at: LL = [g.lat[a] + t * (g.lat[b] - g.lat[a]), g.lon[a] + t * (g.lon[b] - g.lon[a])];
    const off = haversine(p[0], p[1], at[0], at[1]);
    if (off <= SNAP_M && off < (found.get(part[a])?.off ?? Infinity)) found.set(part[a], { edge: e, t, at, off });
  }
  return found;
}

export function walk(g: Graph, from: LL, to: LL, verifiedOnly: boolean): LL[] {
  const level = verifiedOnly ? Level.Verified : Level.Major;
  const starts = snaps(g, from, level), ends = snaps(g, to, level);
  if (!starts.size || !ends.size) throw new RouteError('too-far', `No ${verifiedOnly ? 'verified path' : 'walkable path'} within ${SNAP_M} m of that point. Pick a spot closer to one, or switch to straight lines.`);
  // Maps hold stray path fragments that lead nowhere. Snap both points to the
  // closest piece they share, not simply to the closest line.
  let s: Snap | undefined, t: Snap | undefined;
  for (const [part, p] of starts) {
    const q = ends.get(part);
    if (q && (!s || !t || p.off + q.off < s.off + t.off)) { s = p; t = q; }
  }
  if (!s || !t) throw new RouteError('no-connection', 'These points are not connected by mapped walking paths. The map may have a gap or a restriction there.');

  const goal = new Map<number, number>();
  if (g.open(t.edge, g.a[t.edge])) goal.set(g.a[t.edge], t.t * g.len[t.edge]);
  if (g.open(t.edge, g.b[t.edge])) goal.set(g.b[t.edge], (1 - t.t) * g.len[t.edge]);

  // Both ends on one edge: go straight along it when the direction allows.
  let best = Infinity, bestEnd = -1;
  if (s.edge === t.edge && (s.t === t.t || g.open(s.edge, s.t < t.t ? g.a[s.edge] : g.b[s.edge]))) best = Math.abs(s.t - t.t) * g.len[s.edge];

  const d = new Map<number, number>(), via = new Map<number, number>(), heap = new Heap(), done = new Set<number>();
  // Slightly under the true distance, so rounding can never overestimate.
  const guess = (n: number) => haversine(g.lat[n], g.lon[n], t.at[0], t.at[1]) * 0.999999;
  const seed = (n: number, cost: number) => { if (cost < (d.get(n) ?? Infinity)) { d.set(n, cost); heap.push(cost + guess(n), n); } };
  if (g.open(s.edge, g.b[s.edge])) seed(g.a[s.edge], s.t * g.len[s.edge]);
  if (g.open(s.edge, g.a[s.edge])) seed(g.b[s.edge], (1 - s.t) * g.len[s.edge]);
  while (heap.size) {
    const n = heap.pop();
    if (heap.key >= best) break;
    if (done.has(n)) continue;
    done.add(n);
    const last = goal.get(n);
    if (last !== undefined && d.get(n)! + last < best) { best = d.get(n)! + last; bestEnd = n; }
    for (let k = g.head[n]; k < g.head[n + 1]; k++) {
      const e = g.adj[k];
      if (g.level[e] > level || !g.open(e, n)) continue;
      const m = g.other(e, n), nd = d.get(n)! + g.len[e];
      if (nd < (d.get(m) ?? Infinity)) { d.set(m, nd); via.set(m, e); heap.push(nd + guess(m), m); }
    }
  }
  if (best === Infinity) throw new RouteError('no-connection', 'These points are not connected by mapped walking paths. The map may have a gap or a restriction there.');
  const middle: LL[] = [];
  for (let n = bestEnd; n >= 0;) { middle.push(g.point(n)); const e = via.get(n); n = e === undefined ? -1 : g.other(e, n); }
  const points = [s.at, ...middle.reverse(), t.at];
  return points.filter((p, i) => !i || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
}
