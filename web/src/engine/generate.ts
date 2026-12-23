/** Up to three clearly different loops from one start. */
import type { Alternative, Ctx, LL, Preference } from './types.ts';
import { RouteError } from './types.ts';
import { haversine, validLL } from './geo.ts';
import { LoopNet, type Graph } from './graph.ts';
import { Level } from './safety.ts';
import { findLoop, LONG_M, TOLERANCE, type Limits } from './search.ts';
import { hasRepeat, sharedFraction, MAX_SHARED } from './quality.ts';
import { profileOf } from './audit.ts';

export const MIN_KM = 1, MAX_KM = 42.2;
/** How far the start may move to reach a mapped path; the wider step is for pins on big lawns. */
export const SNAP_M = 80, SNAP_WIDE_M = 250;

const nets = new WeakMap<Graph, Map<string, LoopNet>>();
export function netFor(g: Graph, level: Level, greenOnly: boolean): LoopNet {
  const cache = nets.get(g) ?? nets.set(g, new Map()).get(g)!;
  const key = `${level}${greenOnly}`;
  return cache.get(key) ?? cache.set(key, new LoopNet(g, level, greenOnly)).get(key)!;
}

export async function generate(
  g: Graph, start: LL, targetM: number, preference: Preference,
  ctx: Ctx, onFound?: (a: Alternative) => void, opts: { count?: number; limits?: Partial<Limits> } = {},
): Promise<Alternative[]> {
  if (!validLL(...start)) throw new RouteError('invalid', 'That start is not a valid coordinate.');
  if (!(targetM >= MIN_KM * 1000 && targetM <= MAX_KM * 1000)) throw new RouteError('invalid', `Choose a distance from ${MIN_KM} to ${MAX_KM} km.`);
  if (preference === 'strict' && !g.greens.has(...start))
    throw new RouteError('start-outside', 'This start is outside every mapped park. Move it into one, or choose “Mostly parks”.');

  const count = opts.count ?? 3;
  // Next to a long loop, starts a few metres apart are all the same.
  const starts = targetM >= LONG_M ? 2 : 8;
  const found: Alternative[] = [], offered: Set<number>[] = [];
  let failure: RouteError | null = null;

  // Reach further out only when nothing near the pin will do at either level.
  let usable = false;
  for (const [snap, level] of [[SNAP_M, Level.Verified], [SNAP_M, Level.Local], [SNAP_WIDE_M, Level.Verified], [SNAP_WIDE_M, Level.Local]] as const) {
    if (found.length >= count || (snap === SNAP_WIDE_M && usable)) break;
    ctx.progress?.(level === Level.Verified ? 'Reading paths and sidewalks' : 'Adding local streets');
    await ctx.tick();
    const net = netFor(g, level, preference === 'strict');
    const near: [number, number][] = [];
    for (let n = 0; n < g.nodeCount; n++) if (net.degree[n]) {
      const d = haversine(start[0], start[1], g.lat[n], g.lon[n]);
      if (d <= snap) near.push([d, n]);
    }
    near.sort((p, q) => p[0] - q[0]);
    let largest = 0;
    for (const [, n] of near) largest = Math.max(largest, net.capacity[n]);
    const roots = near.filter(([, n]) => net.capacity[n] >= targetM * (1 - TOLERANCE));
    if (!roots.length) {
      failure = new RouteError('too-small', near.length
        ? `Paths that can form a loop here add up to ${(largest / 1000).toFixed(1)} km, too short for ${targetM / 1000} km without repeating. Try a shorter distance or another start.`
        : `No path that can form a loop within ${SNAP_WIDE_M} m of this start.`, nearestStart(g, net, start, targetM));
      continue;
    }
    if (snap === SNAP_M) usable = true;

    for (let attempt = 0; attempt < 4 && found.length < count; attempt++) {
      let incomplete = roots.length > starts, hit = false;
      for (const [offset, root] of roots.slice(0, starts)) {
        await ctx.tick();
        const { loop, incomplete: partial } = await findLoop(net, root, targetM, { preferGreen: preference !== 'any', seed: attempt, offered, ctx, limits: opts.limits });
        incomplete ||= partial;
        if (!loop) continue;
        hit = true;
        const points = loop.nodes.map((n) => g.point(n));
        if (found.some((f) => sharedFraction(points, f.points) > MAX_SHARED)) break;
        // Independent final check against the source map, not the search's own books.
        const profile = profileOf(g, points, level);
        if (hasRepeat(points) || profile.excludedM > 0 || (level === Level.Verified && profile.unverifiedM > 0))
          throw new RouteError('no-loop', 'A loop failed its final map check, so it was discarded. Try again.');
        offered.push(new Set(loop.edges));
        const alternative: Alternative = { id: `${Date.now().toString(36)}-${found.length}`, points, targetM, turns: loop.turns, startOffsetM: offset, profile };
        found.push(alternative);
        onFound?.(alternative);
        break;
      }
      if (!hit) {
        failure = incomplete
          ? new RouteError('search-limit', 'No loop turned up within the search limit. One may still exist: try a slightly different distance or start.')
          : new RouteError('no-loop', `No loop near ${targetM / 1000} km exists here without repeating a path. Try another distance or start.`);
        if (!incomplete) break;
      }
    }
  }
  if (!found.length) throw failure ?? new RouteError('no-loop', 'No loop found here.');
  return found.sort(compare);
}

/** The closest place, within a short jog, whose paths are long enough for this loop. */
function nearestStart(g: Graph, net: LoopNet, start: LL, targetM: number): LL | undefined {
  let best = 1500, at = -1;
  for (let n = 0; n < g.nodeCount; n++) if (net.degree[n] && net.capacity[n] >= targetM) {
    const d = haversine(start[0], start[1], g.lat[n], g.lon[n]);
    if (d < best) { best = d; at = n; }
  }
  return at < 0 ? undefined : g.point(at);
}

/** Fully checked loops first, then the greenest. */
export const compare = (p: Alternative, q: Alternative) =>
  Number(p.profile.unverifiedM > 0) - Number(q.profile.unverifiedM > 0)
  || p.profile.unverifiedM - q.profile.unverifiedM
  || q.profile.greenM / q.profile.length - p.profile.greenM / p.profile.length
  || Math.abs(p.profile.length - p.targetM) - Math.abs(q.profile.length - q.targetM);
