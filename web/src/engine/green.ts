/**
 * How much of a straight edge lies inside mapped green areas.
 *
 * Works on the raw rings: each area contributes the stretches of the edge it
 * contains, and the stretches are merged. That gives the same answer as
 * intersecting with the union of all polygons without having to build it.
 * Edges that run exactly along a boundary count as inside.
 */
import type { Green } from './types.ts';

interface Banded { segs: Float64Array; bands: number[][]; minLat: number; step: number }
interface Area { outer: Banded; inner: Banded | null; box: [number, number, number, number] }

const EPS = 1e-12;

function band(rings: number[][]): Banded {
  let count = 0, minLat = Infinity, maxLat = -Infinity;
  for (const r of rings) { count += r.length / 2 - 1; for (let i = 0; i < r.length; i += 2) { minLat = Math.min(minLat, r[i]); maxLat = Math.max(maxLat, r[i]); } }
  const segs = new Float64Array(count * 4);
  const n = Math.max(1, Math.min(2048, count >> 2));
  const step = (maxLat - minLat) / n || 1;
  const bands: number[][] = Array.from({ length: n }, () => []);
  let s = 0;
  for (const r of rings) for (let i = 0; i + 3 < r.length; i += 2, s++) {
    segs.set([r[i], r[i + 1], r[i + 2], r[i + 3]], s * 4);
    const lo = Math.floor((Math.min(r[i], r[i + 2]) - minLat) / step), hi = Math.floor((Math.max(r[i], r[i + 2]) - minLat) / step);
    for (let b = Math.max(0, lo); b <= Math.min(n - 1, hi); b++) bands[b].push(s * 4);
  }
  return { segs, bands, minLat, step };
}

function contains(b: Banded, lat: number, lon: number): boolean {
  const i = Math.min(b.bands.length - 1, Math.floor((lat - b.minLat) / b.step));
  if (i < 0 || lat > b.minLat + b.step * b.bands.length + EPS) return false;
  let inside = false;
  const s = b.segs;
  for (const o of b.bands[i]) {
    const y1 = s[o], y2 = s[o + 2];
    if (y1 > lat !== y2 > lat && lon < ((s[o + 3] - s[o + 1]) * (lat - y1)) / (y2 - y1) + s[o + 1]) inside = !inside;
  }
  return inside;
}

/** Adds crossing parameters to `cuts` and boundary-hugging stretches to `along`. */
function crossings(b: Banded, y1: number, x1: number, y2: number, x2: number, cuts: number[], along: number[]) {
  const n = b.bands.length, dy = y2 - y1, dx = x2 - x1, len = Math.hypot(dx, dy);
  const lo = Math.max(0, Math.floor((Math.min(y1, y2) - b.minLat) / b.step)), hi = Math.min(n - 1, Math.floor((Math.max(y1, y2) - b.minLat) / b.step));
  const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
  for (let i = lo; i <= hi; i++) for (const o of b.bands[i]) {
    const s = b.segs, ay = s[o], ax = s[o + 1], by = s[o + 2], bx = s[o + 3];
    if ((ax < minX && bx < minX) || (ax > maxX && bx > maxX)) continue;
    const ey = by - ay, ex = bx - ax, cross = dx * ey - dy * ex, elen = Math.hypot(ex, ey);
    if (!elen) continue;
    const off = (ax - x1) * dy - (ay - y1) * dx;
    if (Math.abs(cross) <= 1e-9 * len * elen) {
      if (Math.abs(off) > 1e-9 * len) continue; // parallel, more than ~0.1 mm apart
      const ta = ((ax - x1) * dx + (ay - y1) * dy) / (len * len), tb = ((bx - x1) * dx + (by - y1) * dy) / (len * len);
      const from = Math.max(0, Math.min(ta, tb)), to = Math.min(1, Math.max(ta, tb));
      if (to - from > EPS) { along.push(from, to); cuts.push(from, to); }
      continue;
    }
    const t = ((ax - x1) * ey - (ay - y1) * ex) / cross, u = off / cross;
    if (t > 0 && t < 1 && u >= -1e-9 && u <= 1 + 1e-9) cuts.push(t);
  }
}

export class GreenIndex {
  private areas: Area[];
  private grid = new Map<number, number[]>();
  private static CELL = 0.002;

  constructor(greens: Green[]) {
    this.areas = greens.map((g) => {
      const box: Area['box'] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const r of g.outer) for (let i = 0; i < r.length; i += 2) {
        box[0] = Math.min(box[0], r[i]); box[1] = Math.min(box[1], r[i + 1]);
        box[2] = Math.max(box[2], r[i]); box[3] = Math.max(box[3], r[i + 1]);
      }
      return { outer: band(g.outer), inner: g.inner.length ? band(g.inner) : null, box };
    });
    this.areas.forEach((a, i) => this.cells(a.box[0], a.box[1], a.box[2], a.box[3], (key) => {
      const c = this.grid.get(key);
      if (c) c.push(i); else this.grid.set(key, [i]);
    }));
  }

  private cells(s: number, w: number, n: number, e: number, fn: (key: number) => void) {
    const c = GreenIndex.CELL;
    for (let y = Math.floor(s / c); y <= Math.floor(n / c); y++)
      for (let x = Math.floor(w / c); x <= Math.floor(e / c); x++) fn((y + 1e5) * 1e6 + x + 1e5);
  }

  private near(s: number, w: number, n: number, e: number): Set<number> {
    const found = new Set<number>();
    this.cells(s, w, n, e, (key) => {
      for (const i of this.grid.get(key) ?? []) {
        const b = this.areas[i].box;
        if (b[0] <= n && b[2] >= s && b[1] <= e && b[3] >= w) found.add(i);
      }
    });
    return found;
  }

  has(lat: number, lon: number): boolean {
    for (const i of this.near(lat, lon, lat, lon)) {
      const a = this.areas[i];
      if (contains(a.outer, lat, lon) && !(a.inner && contains(a.inner, lat, lon))) return true;
    }
    return false;
  }

  /** Fraction (0–1) of the edge inside any green area. */
  fraction(y1: number, x1: number, y2: number, x2: number): number {
    if (y1 === y2 && x1 === x2) return 0;
    const spans: number[][] = [];
    for (const i of this.near(Math.min(y1, y2), Math.min(x1, x2), Math.max(y1, y2), Math.max(x1, x2))) {
      const a = this.areas[i], cuts = [0, 1], along: number[] = [];
      crossings(a.outer, y1, x1, y2, x2, cuts, along);
      if (a.inner) crossings(a.inner, y1, x1, y2, x2, cuts, along);
      cuts.sort((p, q) => p - q);
      for (let c = 1; c < cuts.length; c++) {
        const from = cuts[c - 1], to = cuts[c];
        if (to - from <= EPS) continue;
        const m = (from + to) / 2, lat = y1 + (y2 - y1) * m, lon = x1 + (x2 - x1) * m;
        let inside = false;
        for (let k = 0; k < along.length && !inside; k += 2) inside = along[k] <= m && m <= along[k + 1];
        if (inside || (contains(a.outer, lat, lon) && !(a.inner && contains(a.inner, lat, lon)))) spans.push([from, to]);
      }
    }
    if (!spans.length) return 0;
    spans.sort((p, q) => p[0] - q[0]);
    let total = 0, end = 0;
    for (const [from, to] of spans) { if (to > end) { total += to - Math.max(from, end); end = to; } }
    return total > 1 - 1e-9 ? 1 : total;
  }
}
