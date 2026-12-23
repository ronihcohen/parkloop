/** Geometric checks for repeated path, independent of OSM ids and sampling. */
import type { LL } from './types.ts';
import { Plane, SegGrid } from './geo.ts';

/** Numerical tolerance only, never permission to repeat a short stretch. */
const REPEAT_EPSILON_M = 1e-4;
/** Two lines count as the same path when this close along a shared stretch. */
const SAME_LINE_M = 1e-3;
/** Each offered loop must differ from every earlier one by at least 30%. */
export const MAX_SHARED = 0.7;

function gridOf(points: LL[], plane: Plane): SegGrid {
  const n = Math.max(0, points.length - 1);
  const c = [0, 1, 2, 3].map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    c[0][i] = plane.x(points[i][1]); c[1][i] = plane.y(points[i][0]);
    c[2][i] = plane.x(points[i + 1][1]); c[3][i] = plane.y(points[i + 1][0]);
  }
  return new SegGrid(c[0], c[1], c[2], c[3], 50);
}

/** The stretch (in metres along a) that segment j of `b` shares with segment i of `a`. */
function shared(a: SegGrid, i: number, b: SegGrid, j: number): [number, number] | null {
  const ax = a.x1[i], ay = a.y1[i], dx = a.x2[i] - ax, dy = a.y2[i] - ay, len = Math.hypot(dx, dy);
  if (!len) return null;
  const ux = dx / len, uy = dy / len;
  const px = b.x1[j] - ax, py = b.y1[j] - ay, qx = b.x2[j] - ax, qy = b.y2[j] - ay;
  const p = px * ux + py * uy, q = qx * ux + qy * uy;
  const from = Math.max(0, Math.min(p, q)), to = Math.min(len, Math.max(p, q));
  if (to - from <= REPEAT_EPSILON_M) return null;
  const op = px * uy - py * ux, oq = qx * uy - qy * ux;
  const at = (s: number) => op + ((oq - op) * (s - p)) / (q - p);
  return Math.abs(at(from)) <= SAME_LINE_M && Math.abs(at(to)) <= SAME_LINE_M ? [from, to] : null;
}

const near = (g: SegGrid, a: SegGrid, i: number) => g.query(
  Math.min(a.x1[i], a.x2[i]) - 0.01, Math.min(a.y1[i], a.y2[i]) - 0.01,
  Math.max(a.x1[i], a.x2[i]) + 0.01, Math.max(a.y1[i], a.y2[i]) + 0.01);

/** True when any stretch is used twice, in either direction. Crossing at a point is fine. */
export function hasRepeat(points: LL[]): boolean {
  if (points.length < 3) return false;
  const g = gridOf(points, new Plane(points[0]));
  for (let i = 0; i < g.x1.length; i++)
    for (const j of near(g, g, i)) if (j > i && shared(g, i, g, j)) return true;
  return false;
}

/** Fraction of the first route that also belongs to the second. */
export function sharedFraction(points: LL[], other: LL[]): number {
  if (points.length < 2 || other.length < 2) return 0;
  const plane = new Plane(points[0]), a = gridOf(points, plane), b = gridOf(other, plane);
  let total = 0, common = 0;
  for (let i = 0; i < a.x1.length; i++) {
    total += Math.hypot(a.x2[i] - a.x1[i], a.y2[i] - a.y1[i]);
    const spans = near(b, a, i).map((j) => shared(a, i, b, j)).filter((s) => s !== null).sort((p, q) => p[0] - q[0]);
    let end = 0;
    for (const [from, to] of spans) if (to > end) { common += to - Math.max(from, end); end = to; }
  }
  return total ? Math.min(1, common / total) : 0;
}
