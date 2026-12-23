/**
 * The hand-drawn route: waypoints joined by legs. Moving a waypoint only
 * changes the legs that touch it, so everything else, including elevations
 * from an imported file, stays exactly as it was.
 */
import type { LL, Pt } from '../engine/types.ts';
import { dist, Plane, pointSegment } from '../engine/geo.ts';

export interface Section { anchors: Pt[]; legs: Pt[][] }
export interface Drawing { name: string; description: string; sections: Section[] }

export const emptyDrawing: Drawing = { name: 'My run', description: '', sections: [] };

export const pointsOf = (s: Section): Pt[] =>
  s.legs.length ? s.legs.flatMap((leg, i) => (i ? leg.slice(1) : leg)) : s.anchors;

export const isClosed = (s: Section | undefined) => !!s && s.anchors.length > 2 && dist(s.anchors[0], s.anchors.at(-1)!) < 1;

/** Indices of the points that keep a line's shape within `tolerance` metres. */
export function simplify(points: Pt[], tolerance: number): number[] {
  if (points.length < 3) return points.map((_, i) => i);
  const plane = new Plane([points[0][0], points[0][1]]);
  const x = points.map((p) => plane.x(p[1])), y = points.map((p) => plane.y(p[0]));
  const keep = new Set([0, points.length - 1]), stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let far = tolerance, at = -1;
    for (let i = a + 1; i < b; i++) {
      const [d] = pointSegment(x[i], y[i], x[a], y[a], x[b], y[b]);
      if (d > far) { far = d; at = i; }
    }
    if (at > 0) { keep.add(at); stack.push([a, at], [at, b]); }
  }
  return [...keep].sort((p, q) => p - q);
}

/** Makes an existing track editable: every point is kept, a few become handles. */
export function sectionFrom(points: Pt[], maxHandles = 24): Section {
  let tolerance = 25, at = simplify(points, tolerance);
  while (at.length > maxHandles) at = simplify(points, (tolerance *= 1.5));
  return { anchors: at.map((i) => points[i]), legs: at.slice(1).map((end, i) => points.slice(at[i], end + 1)) };
}

/** Joins a computed path to waypoints that sit slightly off it. */
export function attach(from: Pt, path: LL[], to: Pt): Pt[] {
  const leg: Pt[] = path.slice();
  if (dist(from, leg[0]) > 0.5) leg.unshift(from); else leg[0] = from;
  if (dist(to, leg.at(-1)!) > 0.5) leg.push(to); else if (leg.length > 1) leg[leg.length - 1] = to; else leg.push(to);
  return leg;
}

/** Which leg passes closest to a point. */
export function nearestLeg(sections: Section[], p: LL): { section: number; leg: number; off: number } | null {
  let best: { section: number; leg: number; off: number } | null = null;
  const plane = new Plane(p);
  sections.forEach((s, section) => s.legs.forEach((points, leg) => {
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      const [off] = pointSegment(0, 0, plane.x(a[1]), plane.y(a[0]), plane.x(b[1]), plane.y(b[0]));
      if (!best || off < best.off) best = { section, leg, off };
    }
  }));
  return best;
}
