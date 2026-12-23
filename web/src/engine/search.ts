/**
 * Bounded search over complete edge-simple loops.
 *
 * Runs of degree-two nodes are compressed into chains for the search only;
 * one-way access, identity, green length and geometry are all retained.
 * Running out of budget is reported and never taken as proof that no loop exists.
 */
import type { Ctx } from './types.ts';
import { bearing, haversine, Heap, random, turnBetween } from './geo.ts';
import type { LoopNet } from './graph.ts';
import { hasRepeat, MAX_SHARED } from './quality.ts';

export const TOLERANCE = 0.05;
const TURN_DEGREES = 35;
const TURN_WEIGHT = 0.008;
const GREEN_WEIGHT = 0.8;
const LENGTH_WEIGHT = 0.15;
/** From here on, loops have too many junctions to grow one by one; rings of waypoints find them instead. */
export const LONG_M = 15_000;
const RINGS = 24, DETOURS = 60, ENOUGH = 8;

export interface Limits { beam: number; expansions: number; depth: number; pairs: number }
export const DEFAULT_LIMITS: Limits = { beam: 500, expansions: 300_000, depth: 256, pairs: 80 };

/** One direction of travel along a compressed chain. */
interface Arc {
  chain: number;
  from: number;
  to: number;
  len: number;
  green: number;
  nodes: number[];
  edges: number[];
  /** Direction changes inside the chain, and what is needed to judge its joints. */
  turns: number;
  startBearing: number;
  endBearing: number;
  startWay: number;
  endWay: number;
}

interface State { node: number; arc: Arc | null; prev: State | null; len: number; green: number; first: number; h1: number; h2: number }

export interface Loop { nodes: number[]; edges: number[]; len: number; green: number; turns: number; score: number }
export interface LoopResult { loop: Loop | null; incomplete: boolean; expanded: number }

/** Shortest walking distance from root over active edges, ignoring one-way rules. */
function reach(net: LoopNet, root: number, limit: number): Map<number, number> {
  const { g, on } = net, best = new Map([[root, 0]]), heap = new Heap();
  heap.push(0, root);
  while (heap.size) {
    const n = heap.pop(), d = heap.key;
    if (d > best.get(n)!) continue;
    for (let k = g.head[n]; k < g.head[n + 1]; k++) {
      const e = g.adj[k];
      if (!on[e]) continue;
      const m = g.other(e, n), nd = d + g.len[e];
      if (nd <= limit && nd < (best.get(m) ?? Infinity)) { best.set(m, nd); heap.push(nd, m); }
    }
  }
  return best;
}

/**
 * Chains between junctions near the root. A loop through a node is at least
 * twice as long as the way there, so anything beyond half the maximum length
 * can be left out without losing a loop.
 */
export function compress(net: LoopNet, root: number, maxLen: number): Map<number, Arc[]> {
  const { g, on, degree } = net;
  const near = reach(net, root, maxLen / 2);
  const out = new Map<number, Arc[]>();
  const seen = new Set<number>();
  const junction = (n: number) => n === root || degree[n] !== 2;
  let chain = 0;
  const add = (nodes: number[], edges: number[]) => {
    const arcs = out.get(nodes[0]) ?? out.set(nodes[0], []).get(nodes[0])!;
    let len = 0, green = 0, turns = 0, last = 0, first = 0;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i], b = bearing(g.lat[nodes[i]], g.lon[nodes[i]], g.lat[nodes[i + 1]], g.lon[nodes[i + 1]]);
      len += g.len[e]; green += g.len[e] * g.green(e);
      // A bend inside one mapped way is just curvature, not a turn to remember.
      if (i === 0) first = b;
      else if (turnBetween(last, b) >= TURN_DEGREES && g.way[edges[i - 1]] !== g.way[e]) turns++;
      last = b;
    }
    arcs.push({
      chain, from: nodes[0], to: nodes[nodes.length - 1], len, green, nodes, edges, turns,
      startBearing: first, endBearing: last, startWay: g.way[edges[0]], endWay: g.way[edges[edges.length - 1]],
    });
  };
  for (const start of near.keys()) {
    if (!junction(start)) continue;
    for (let k = g.head[start]; k < g.head[start + 1]; k++) {
      let e = g.adj[k];
      if (!on[e] || seen.has(e)) continue;
      const nodes = [start], edges: number[] = [];
      let node = start, forward = true, backward = true, inside = true;
      for (;;) {
        seen.add(e);
        const next = g.other(e, node);
        forward &&= g.open(e, node); backward &&= g.open(e, next);
        nodes.push(next); edges.push(e);
        node = next;
        if (!near.has(node)) { inside = false; break; }
        if (junction(node)) break;
        let following = -1;
        for (let j = g.head[node]; j < g.head[node + 1]; j++) if (on[g.adj[j]] && g.adj[j] !== e) following = g.adj[j];
        if (following < 0 || seen.has(following)) break;
        e = following;
      }
      if (!inside || !junction(node)) continue;
      if (forward) add(nodes, edges);
      if (backward) add(nodes.slice().reverse(), edges.slice().reverse());
      chain++;
    }
  }
  return out;
}

const cost = (arc: Arc, penalty: number) => arc.len + (arc.len - arc.green) * penalty;

export async function findLoop(
  net: LoopNet, root: number, target: number,
  opts: { preferGreen: boolean; seed: number; offered: Set<number>[]; ctx: Ctx; limits?: Partial<Limits> },
): Promise<LoopResult> {
  const { g, degree } = net, { preferGreen, offered, ctx } = opts;
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const min = target * (1 - TOLERANCE), max = target * (1 + TOLERANCE);
  const arcs = compress(net, root, max);
  const rng = random(opts.seed + 1);
  const heap = new Heap();

  // Shortest directed way back to the root with every chain still free.
  const home = new Map([[root, 0]]);
  const into = new Map<number, Arc[]>();
  for (const list of arcs.values()) for (const arc of list) (into.get(arc.to) ?? into.set(arc.to, []).get(arc.to)!).push(arc);
  heap.push(0, root);
  while (heap.size) {
    const n = heap.pop(), d = heap.key;
    if (d > home.get(n)!) continue;
    for (const arc of into.get(n) ?? []) {
      const nd = d + arc.len;
      if (nd < (home.get(arc.from) ?? Infinity)) { home.set(arc.from, nd); heap.push(nd, arc.from); }
    }
  }

  // Long loops collect turns with every kilometre, so count them per distance and hold the length closer.
  const long = target >= LONG_M;
  const turnWeight = long ? TURN_WEIGHT * 10_000 / target : TURN_WEIGHT;
  const lengthWeight = long ? 4 : LENGTH_WEIGHT;

  let best: Loop | null = null;
  let incomplete = false;

  const consider = (path: Arc[], len: number, green: number) => {
    let turns = 0;
    for (let i = 0; i < path.length; i++) {
      turns += path[i].turns;
      if (i && turnBetween(path[i - 1].endBearing, path[i].startBearing) >= TURN_DEGREES
        && (degree[path[i].from] !== 2 || path[i - 1].endWay !== path[i].startWay)) turns++;
    }
    const score = (preferGreen ? (1 - green / len) * GREEN_WEIGHT : 0)
      + (Math.abs(len - target) / target) * lengthWeight + turns * turnWeight;
    if (best && score >= best.score) return;
    const nodes = [root], edges: number[] = [];
    for (const arc of path) { for (let i = 1; i < arc.nodes.length; i++) nodes.push(arc.nodes[i]); for (const e of arc.edges) edges.push(e); }
    for (const other of offered) {
      let same = 0;
      for (const e of edges) if (other.has(e)) same += g.len[e];
      if (same / len > MAX_SHARED) return;
    }
    const points = nodes.map((n) => g.point(n));
    if (hasRepeat(points)) return;
    best = { nodes, edges, len, green, turns, score };
    ctx.candidate?.(points);
  };

  /** Cheapest chains from `from`, stopping at `to` when given. Heads home with A*. */
  const explore = (from: number, to: number | null, penalty: number, blocked: Set<number> | null) => {
    const d = new Map([[from, 0]]), via = new Map<number, Arc>();
    const guide = to === root ? (n: number) => home.get(n) ?? Infinity
      : to === null ? () => 0
        : (n: number) => haversine(g.lat[n], g.lon[n], g.lat[to], g.lon[to]) * 0.99;
    heap.clear();
    heap.push(guide(from), from);
    const done = new Set<number>();
    while (heap.size) {
      const n = heap.pop();
      if (done.has(n)) continue;
      done.add(n);
      if (n === to) break;
      for (const arc of arcs.get(n) ?? []) {
        if (blocked?.has(arc.chain)) continue;
        const nd = d.get(n)! + cost(arc, penalty);
        if (nd < (d.get(arc.to) ?? Infinity)) { d.set(arc.to, nd); via.set(arc.to, arc); heap.push(nd + guide(arc.to), arc.to); }
      }
    }
    return { d, via };
  };
  const trace = (via: Map<number, Arc>, from: number, to: number): Arc[] | null => {
    const path: Arc[] = [];
    for (let n = to; n !== from;) { const arc = via.get(n); if (!arc) return null; path.push(arc); n = arc.from; }
    return path.reverse();
  };

  // Quick first loops: out to somewhere, along a chain, then back another way.
  ctx.progress?.('Sketching first loops');
  const physical = explore(root, null, 0, null).d;
  const anchors: Arc[] = [];
  for (const [n, d] of physical) if (d < target * 0.55) for (const arc of arcs.get(n) ?? []) anchors.push(arc);
  if (anchors.length) for (const penalty of preferGreen ? [0.5, 2, 5] : [0]) {
    const { via } = explore(root, null, penalty, null);
    for (let i = 0; i < (long ? limits.pairs / 4 : limits.pairs); i++) {
      await ctx.tick();
      const wanted = target * (0.2 + 0.3 * rng());
      let anchor = anchors[0], gap = Infinity;
      for (let j = 0; j < 45; j++) {
        const pick = anchors[Math.floor(rng() * anchors.length)], miss = Math.abs(physical.get(pick.from)! + pick.len / 2 - wanted);
        if (miss < gap) { gap = miss; anchor = pick; }
      }
      const outward = trace(via, root, anchor.from);
      if (!outward) continue;
      const used = new Set(outward.map((a) => a.chain));
      if (used.has(anchor.chain)) continue;
      used.add(anchor.chain);
      const back = trace(explore(anchor.to, root, penalty, used).via, anchor.to, root);
      if (!back) continue;
      const path = [...outward, anchor, ...back];
      let len = 0, green = 0;
      for (const arc of path) { len += arc.len; green += arc.green; }
      if (len >= min && len <= max) consider(path, len, green);
    }
  }

  // Long loops: route around a ring of waypoints, then resize the ring until the length fits.
  if (long) {
    const spots = [...arcs.keys()].filter((n) => physical.has(n) && home.has(n));
    const lat0 = g.lat[root], lon0 = g.lon[root], perLat = 111_195, perLon = perLat * Math.cos(lat0 * Math.PI / 180);
    const closest = (x: number, y: number) => {
      let at = root, gap = Infinity;
      for (const n of spots) {
        const dx = (g.lon[n] - lon0) * perLon - x, dy = (g.lat[n] - lat0) * perLat - y, d = dx * dx + dy * dy;
        if (d < gap) { gap = d; at = n; }
      }
      return at;
    };
    const apart = (a: number, b: number) => haversine(g.lat[a], g.lon[a], g.lat[b], g.lon[b]);
    /** Where a town runs out of room for a bigger ring, detours through its unused streets add the rest. */
    const stretch = async (path: Arc[], penalty: number) => {
      const used = new Set(path.map((a) => a.chain));
      let len = path.reduce((sum, a) => sum + a.len, 0);
      for (let i = 0; i < DETOURS && target - len > target * 0.005; i++) {
        await ctx.tick();
        const at = Math.floor(rng() * path.length), cut = path.slice(at, at + 1 + Math.floor(rng() * 6));
        const a = cut[0].from, b = cut[cut.length - 1].to, old = cut.reduce((sum, arc) => sum + arc.len, 0);
        const wanted = (target - len) * (i % 2 ? 1 : 0.4) + old;
        let via = root, gap = Infinity;
        for (let j = 0; j < 40; j++) {
          const n = spots[Math.floor(rng() * spots.length)], miss = Math.abs((apart(a, n) + apart(n, b)) * 1.3 - wanted);
          if (miss < gap && n !== a && n !== b) { gap = miss; via = n; }
        }
        for (const arc of cut) used.delete(arc.chain);
        const detour: Arc[] = [];
        for (const [from, to] of [[a, via], [via, b]]) {
          const leg = from === to ? null : trace(explore(from, to, penalty, used).via, from, to);
          if (!leg) { detour.length = 0; break; }
          for (const arc of leg) { detour.push(arc); used.add(arc.chain); }
        }
        const longer = detour.reduce((sum, arc) => sum + arc.len, 0) - old;
        if (detour.length && longer > 0 && len + longer <= target * 1.005) { path.splice(at, cut.length, ...detour); len += longer; }
        else { for (const arc of detour) used.delete(arc.chain); for (const arc of cut) used.add(arc.chain); }
      }
      return path;
    };
    let fitting = 0;
    const offer = (path: Arc[]) => {
      let len = 0, green = 0;
      for (const arc of path) { len += arc.len; green += arc.green; }
      if (Math.abs(len - target) < target * 0.01) fitting++;
      if (len >= min && len <= max) consider(path, len, green);
    };
    const turned = rng() * 2 * Math.PI;
    for (let ring = 0; ring < RINGS && !(best && fitting >= ENOUGH); ring++) {
      ctx.progress?.(`Trying wide loops, ${ring + 1} of ${RINGS}`);
      const heading = turned + (ring / RINGS) * 2 * Math.PI * 5, corners = 3 + (ring % 3), side = ring % 2 ? 1 : -1;
      const penalty = preferGreen ? [0.5, 2, 5][Math.floor(ring / 3) % 3] : 0;
      let radius = target / (2 * Math.PI * 1.3), longest: Arc[] = [], reached = 0;
      for (let fit = 0; fit < 6; fit++) {
        await ctx.tick();
        const stops: number[] = [];
        for (let c = 1; c < corners; c++) {
          const a = heading + Math.PI + side * (c / corners) * 2 * Math.PI;
          const n = closest(radius * (Math.cos(heading) + Math.cos(a)), radius * (Math.sin(heading) + Math.sin(a)));
          if (n !== root && !stops.includes(n)) stops.push(n);
        }
        if (stops.length < 2) break;
        const path: Arc[] = [], used = new Set<number>();
        let from = root, whole = true;
        for (const to of [...stops, root]) {
          const leg = trace(explore(from, to, penalty, used).via, from, to);
          if (!leg) { whole = false; break; }
          for (const arc of leg) { path.push(arc); used.add(arc.chain); }
          from = to;
        }
        if (!whole) { radius *= 0.93; continue; }
        const len = path.reduce((sum, arc) => sum + arc.len, 0);
        offer(path);
        const stuck = Math.abs(len - reached) < target * 0.005;
        if (len <= target && len > reached) { longest = path; reached = len; }
        if (stuck || Math.abs(len - target) < target * 0.005) break;
        radius *= Math.min(1.5, Math.max(0.6, target / len));
      }
      if (reached > target * 0.25 && target - reached > target * 0.005) offer(await stretch(longest, penalty));
    }
    // Growing step by step is only worth trying where chains are long enough to get there.
    let total = 0, count = 0;
    for (const list of arcs.values()) for (const arc of list) { total += arc.len; count++; }
    if (best || (total / count) * limits.depth < target) return { loop: best, incomplete: true, expanded: 0 };
  }

  // Then grow whole loops chain by chain, keeping a varied set of prefixes.
  const zobrist = new Map<number, [number, number]>();
  const mark = (chain: number) => {
    let z = zobrist.get(chain);
    if (!z) zobrist.set(chain, (z = [(rng() * 4294967296) | 0, (rng() * 4294967296) | 0]));
    return z;
  };
  const usedBy = (s: State, chain: number) => {
    for (let p: State | null = s; p; p = p.prev) if (p.arc?.chain === chain) return true;
    return false;
  };
  let frontier: State[] = [{ node: root, arc: null, prev: null, len: 0, green: 0, first: -1, h1: 0, h2: 0 }];
  let expanded = 0, depth = 0;
  search: for (; depth < limits.depth && frontier.length; depth++) {
    await ctx.tick();
    if (depth % 8 === 0) ctx.progress?.(`Comparing loops, ${expanded.toLocaleString('en')} turns tried`);
    const following: State[] = [];
    const seen = new Set<string>();
    for (const s of frontier) for (const arc of arcs.get(s.node) ?? []) {
      if (expanded >= limits.expansions) { incomplete = true; break search; }
      expanded++;
      const len = s.len + arc.len;
      if (len + (home.get(arc.to) ?? Infinity) > max + 1e-6 || usedBy(s, arc.chain)) continue;
      const [z1, z2] = mark(arc.chain), h1 = s.h1 ^ z1, h2 = s.h2 ^ z2, key = `${arc.to},${h1},${h2}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const next: State = { node: arc.to, arc, prev: s, len, green: s.green + arc.green, first: s.first < 0 ? arc.chain : s.first, h1, h2 };
      if (arc.to === root && len >= min) {
        const path: Arc[] = [];
        for (let p: State | null = next; p?.arc; p = p.prev) path.push(p.arc);
        consider(path.reverse(), len, next.green);
      }
      // Passing through the start is allowed, so figure-eights stay possible.
      following.push(next);
    }
    const priority = new Map(following.map((s) => [s,
      Math.max(0, target - s.len - (home.get(s.node) ?? 0)) / target
      + (preferGreen ? ((s.len - s.green) / target) * 1.6 : 0) + rng() * 1e-9]));
    following.sort((p, q) => priority.get(p)! - priority.get(q)!);
    if (following.length > limits.beam) {
      incomplete = true;
      const buckets = new Set<string>(), selected: State[] = [], deferred: State[] = [];
      for (const s of following) {
        const bucket = `${s.node},${Math.floor((s.len / target) * 24)},${s.first}`;
        if (buckets.has(bucket)) deferred.push(s); else { buckets.add(bucket); selected.push(s); }
      }
      frontier = selected.concat(deferred).slice(0, limits.beam);
    } else frontier = following;
  }
  if (depth >= limits.depth && frontier.length) incomplete = true;
  return { loop: best, incomplete, expanded };
}
