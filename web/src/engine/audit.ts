/** Matches any route to mapped edges and reports what the map says about each. */
import type { Pt, LL, Profile } from './types.ts';
import { Status } from './types.ts';
import { dist, pointSegment } from './geo.ts';
import type { Graph } from './graph.ts';
import { Level } from './safety.ts';

/** GPX files round coordinates; allow that much and never a "nearby sidewalk" match. */
const TOLERANCE_M = 0.2;

export function profileOf(g: Graph, points: readonly (Pt | LL)[], maxLevel: Level = Level.Major): Profile {
  const p: Profile = { length: 0, greenM: 0, checkedM: 0, unverifiedM: 0, excludedM: 0, len: [], green: [], status: [], name: [], names: [], reasons: {} };
  const names = new Map<string, number>();
  const { segs, plane } = g;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], length = dist(a, b);
    const ax = plane.x(a[1]), ay = plane.y(a[0]), bx = plane.x(b[1]), by = plane.y(b[0]);
    const exact: number[] = [], covering: number[] = [];
    if (length > 0) for (const s of segs.query(Math.min(ax, bx) - TOLERANCE_M, Math.min(ay, by) - TOLERANCE_M, Math.max(ax, bx) + TOLERANCE_M, Math.max(ay, by) + TOLERANCE_M)) {
      const x1 = segs.x1[s], y1 = segs.y1[s], x2 = segs.x2[s], y2 = segs.y2[s];
      if (pointSegment(ax, ay, x1, y1, x2, y2)[0] > TOLERANCE_M || pointSegment(bx, by, x1, y1, x2, y2)[0] > TOLERANCE_M) continue;
      covering.push(s);
      const same = (px: number, py: number, qx: number, qy: number) => Math.hypot(ax - px, ay - py) <= TOLERANCE_M && Math.hypot(bx - qx, by - qy) <= TOLERANCE_M;
      if (same(x1, y1, x2, y2) || same(x2, y2, x1, y1)) exact.push(s);
    }
    const matches = exact.length ? exact : covering;
    let pick = -1;
    for (const s of matches) if (pick < 0 || g.verdicts[g.segWay[s]].level < g.verdicts[g.segWay[pick]].level) pick = s;
    const verdict = pick < 0 ? null : g.verdicts[g.segWay[pick]];
    const status = !verdict ? Status.Unmatched
      : verdict.level === Level.Verified ? Status.Checked
        : verdict.level <= maxLevel ? Status.Unverified : Status.Excluded;
    const green = length > 0 ? g.greens.fraction(a[0], a[1], b[0], b[1]) : 0;
    if (length > 0) {
      if (status === Status.Checked) p.checkedM += length;
      else if (status === Status.Excluded) p.excludedM += length;
      else p.unverifiedM += length;
      if (status !== Status.Checked) p.reasons[i - 1] = verdict?.reason ?? 'Not on a mapped path';
    }
    const tags = pick < 0 ? undefined : g.extract.ways[g.segWay[pick]].tags;
    const name = tags?.['name:en'] ?? tags?.name;
    if (name && !names.has(name)) { names.set(name, p.names.length); p.names.push(name); }
    p.name.push(name ? names.get(name)! : -1);
    p.len.push(length); p.green.push(green); p.status.push(status);
    p.length += length; p.greenM += length * green;
  }
  return p;
}
