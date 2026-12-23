import type { LL, Pt } from './types.ts';

const RAD = Math.PI / 180;
export const M_PER_DEG = 111320;

export function haversine(a: number, b: number, c: number, d: number): number {
  const x = a * RAD, y = c * RAD;
  const s = Math.sin((y - x) / 2), t = Math.sin(((d - b) * RAD) / 2);
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(s * s + Math.cos(x) * Math.cos(y) * t * t)));
}

export const dist = (p: Pt | LL, q: Pt | LL) => haversine(p[0], p[1], q[0], q[1]);

export function lineLength(points: readonly (Pt | LL)[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += dist(points[i - 1], points[i]);
  return total;
}

export const validLL = (lat: number, lon: number) =>
  Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

/** Compass-style planar bearing in degrees. */
export function bearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const x = (lon2 - lon1) * Math.cos(((lat1 + lat2) / 2) * RAD);
  return Math.atan2(x, lat2 - lat1) / RAD;
}

export const turnBetween = (a: number, b: number) =>
  Math.abs(((((b - a + 180) % 360) + 360) % 360) - 180);

/** Local flat projection in metres, good for the size of one running map. */
export class Plane {
  readonly lat0: number;
  readonly lon0: number;
  readonly k: number;
  constructor(origin: LL) {
    this.lat0 = origin[0];
    this.lon0 = origin[1];
    this.k = M_PER_DEG * Math.max(1e-9, Math.cos(origin[0] * RAD));
  }
  x(lon: number) { return (lon - this.lon0) * this.k; }
  y(lat: number) { return (lat - this.lat0) * M_PER_DEG; }
}

/** Distance from point to segment, and where along it (0–1). */
export function pointSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): [number, number] {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return [Math.hypot(px - ax - t * dx, py - ay - t * dy), t];
}

/** Uniform grid over line segments, for nearest and overlap queries. */
export class SegGrid {
  private cells = new Map<number, number[]>();
  readonly x1: Float64Array; readonly y1: Float64Array;
  readonly x2: Float64Array; readonly y2: Float64Array;
  readonly size: number;

  constructor(x1: Float64Array, y1: Float64Array, x2: Float64Array, y2: Float64Array, size: number) {
    this.x1 = x1; this.y1 = y1; this.x2 = x2; this.y2 = y2; this.size = size;
    for (let i = 0; i < x1.length; i++) {
      this.visit(Math.min(x1[i], x2[i]), Math.min(y1[i], y2[i]), Math.max(x1[i], x2[i]), Math.max(y1[i], y2[i]), (key) => {
        const cell = this.cells.get(key);
        if (cell) cell.push(i); else this.cells.set(key, [i]);
      });
    }
  }

  private visit(minX: number, minY: number, maxX: number, maxY: number, fn: (key: number) => void) {
    const s = this.size;
    for (let cx = Math.floor(minX / s); cx <= Math.floor(maxX / s); cx++)
      for (let cy = Math.floor(minY / s); cy <= Math.floor(maxY / s); cy++)
        fn((cx + 1e6) * 4e6 + cy + 1e6);
  }

  /** Segment indices whose cells touch the box. No duplicates. */
  query(minX: number, minY: number, maxX: number, maxY: number): number[] {
    const found: number[] = [];
    let cells = 0;
    this.visit(minX, minY, maxX, maxY, (key) => {
      const cell = this.cells.get(key);
      if (cell) { cells++; for (const i of cell) found.push(i); }
    });
    return cells > 1 ? [...new Set(found)] : found;
  }
}

/** Binary min-heap of (key, integer) pairs. */
export class Heap {
  private k: number[] = [];
  private v: number[] = [];
  key = 0;
  get size() { return this.k.length; }
  clear() { this.k.length = 0; this.v.length = 0; }
  push(key: number, value: number) {
    const { k, v } = this;
    let i = k.length;
    k.push(key); v.push(value);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = value;
  }
  /** Removes the smallest entry, returns its value and leaves its key in `key`. */
  pop(): number {
    const { k, v } = this;
    const top = v[0];
    this.key = k[0];
    const key = k.pop()!, value = v.pop()!;
    const n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= key) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = key; v[i] = value;
    }
    return top;
  }
}

/** Small seeded generator (mulberry32), so a request gives the same loops twice. */
export function random(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
