/**
 * A whole region's paths and green areas on disk: small compressed tiles in
 * one file, and an index that is kept in memory. A server can hold several.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Extract, Green, LL, Way } from '../src/engine/types.ts';
import { HIGHWAYS, isGreen, toExtract, type OsmElement } from '../src/engine/extract.ts';
import { M_PER_DEG, Plane, pointSegment } from '../src/engine/geo.ts';
import { readPbf } from './pbf.ts';

type Box = [south: number, west: number, north: number, east: number];
interface Index { name: string; date: number; border: LL[][]; tiles: { box: Box; at: number; size: number }[]; paths: number }
interface Tile { ways: Way[]; greens: Green[] }

const grow = (box: Box, pts: number[]) => {
  for (let i = 0; i < pts.length; i += 2) {
    box[0] = Math.min(box[0], pts[i]); box[1] = Math.min(box[1], pts[i + 1]); box[2] = Math.max(box[2], pts[i]); box[3] = Math.max(box[3], pts[i + 1]);
  }
  return box;
};
const empty = (): Box => [90, 180, -90, -180];

/** Border rings from an Osmosis .poly file. */
export function readPoly(text: string): LL[][] {
  const rings: LL[][] = [];
  let ring: LL[] | null = null;
  for (const line of text.split('\n').slice(1).map((l) => l.trim())) {
    if (line === 'END') { if (ring) rings.push(ring); ring = null; } else if (!ring) ring = []; else { const [lon, lat] = line.split(/\s+/).map(Number); ring.push([lat, lon]); }
  }
  return rings.filter((r) => r.length > 2);
}

/** Whether the whole circle lies inside the border. */
export function inside(border: LL[][], center: LL, radius: number): boolean {
  const plane = new Plane(center);
  let within = false;
  for (const ring of border) for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const ax = plane.x(a[1]), ay = plane.y(a[0]), bx = plane.x(b[1]), by = plane.y(b[0]);
    if (pointSegment(0, 0, ax, ay, bx, by)[0] < radius) return false;
    if (ay > 0 !== by > 0 && (ax * (by - ay) - ay * (bx - ax)) / (by - ay) > 0) within = !within;
  }
  return within;
}

export function buildRegion(pbf: string, poly: string, target: string, name: string, log: (m: string) => void = () => {}) {
  const wanted = new Set(HIGHWAYS), relations: { tags: Record<string, string>; members: { ref: number; role: string }[] }[] = [];
  const memberWays = new Map<number, number[]>(), ways: { id: number; tags: Record<string, string>; refs: number[] }[] = [], needed = new Set<number>();
  let date = statSync(pbf).mtimeMs;
  readPbf(pbf, {
    timestamp: (ms) => (date = ms),
    relation: (r) => {
      if (!isGreen(r.tags)) return;
      const members = r.members.filter((m) => m.type === 1);
      relations.push({ tags: r.tags, members });
      for (const m of members) memberWays.set(m.ref, []);
    },
  });
  log(`${relations.length} green relations`);
  readPbf(pbf, { way: (w) => {
    const keep = wanted.has(w.tags.highway) || isGreen(w.tags), member = memberWays.has(w.id);
    if (!keep && !member) return;
    for (const n of w.refs) needed.add(n);
    if (keep) ways.push(w);
    if (member) memberWays.set(w.id, w.refs);
  } });
  const ids = Float64Array.from(needed).sort();
  needed.clear();
  log(`${ways.length} ways, ${ids.length} nodes`);
  const lat = new Float64Array(ids.length).fill(NaN), lon = new Float64Array(ids.length);
  const find = (id: number) => {
    let lo = 0, hi = ids.length - 1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (ids[mid] === id) return mid; if (ids[mid] < id) lo = mid + 1; else hi = mid - 1; }
    return -1;
  };
  readPbf(pbf, { node: (id, y, x) => { const i = find(id); if (i >= 0) { lat[i] = y; lon[i] = x; } } });

  // Nodes past the edge of the file are missing: keep the part of a way that is there.
  const known = (refs: number[]) => refs.filter((n) => !Number.isNaN(lat[find(n)]));
  const geometry = (refs: number[]) => refs.map((n) => { const i = find(n); return { lat: lat[i], lon: lon[i] }; });
  const tiles = new Map<string, { box: Box; tile: Tile }>();
  let paths = 0, lone = 0;
  const place = (el: OsmElement) => {
    const { ways: w, greens: g } = toExtract([el], { id: '', center: [0, 0], radius: 0, source: '', fetchedAt: 0 });
    if (!w.length && !g.length) return;
    paths += w.length;
    const box = empty();
    for (const x of w) grow(box, x.pts);
    for (const x of g) for (const ring of x.outer) grow(box, ring);
    const key = Math.max(box[2] - box[0], box[3] - box[1]) > 0.03 ? `lone${lone++}` : `${Math.floor((box[0] + box[2]) / 0.04)},${Math.floor((box[1] + box[3]) / 0.04)}`;
    const t = tiles.get(key) ?? tiles.set(key, { box: empty(), tile: { ways: [], greens: [] } }).get(key)!;
    grow(t.box, box);
    t.tile.ways.push(...w); t.tile.greens.push(...g);
  };
  for (const w of ways) { const refs = known(w.refs); if (refs.length > 1) place({ type: 'way', id: w.id, nodes: refs, geometry: geometry(refs), tags: w.tags }); }
  for (const r of relations) place({ type: 'relation', tags: r.tags, members: r.members.map((m) => ({ role: m.role, geometry: geometry(known(memberWays.get(m.ref)!)) })) });

  mkdirSync(dirname(target), { recursive: true });
  // One file, index last, so an interrupted build never replaces a good map.
  const file = openSync(`${target}.new`, 'w');
  let at = 0;
  const index: Index = { name, date, border: readPoly(readFileSync(poly, 'utf8')), paths, tiles: [] };
  for (const { box, tile } of tiles.values()) { const b = gzipSync(JSON.stringify(tile)); writeSync(file, b); index.tiles.push({ box, at, size: b.length }); at += b.length; }
  const tail = gzipSync(JSON.stringify(index)), size = Buffer.alloc(4);
  size.writeUInt32BE(tail.length);
  writeSync(file, tail); writeSync(file, size);
  closeSync(file);
  renameSync(`${target}.new`, target);
  log(`${paths} paths in ${tiles.size} tiles, ${(at / 1e6).toFixed(0)} MB`);
}

class Region {
  private file = -1;
  private index: Index | null = null;
  private seen = 0;
  private readonly path: string;
  constructor(path: string) { this.path = path; }

  /** Opens the map, and picks up a newer one when the file is replaced. */
  private open(): Index | null {
    if (!existsSync(this.path)) return null;
    const { mtimeMs, size } = statSync(this.path);
    if (mtimeMs === this.seen) return this.index;
    const file = openSync(this.path, 'r');
    const read = (at: number, n: number) => { const b = Buffer.allocUnsafe(n); readSync(file, b, 0, n, at); return b; };
    const tail = read(size - 4, 4).readUInt32BE(0);
    this.index = JSON.parse(gunzipSync(read(size - 4 - tail, tail)).toString());
    if (this.file >= 0) closeSync(this.file);
    this.file = file; this.seen = mtimeMs;
    return this.index;
  }

  get info() { const i = this.open(); return i && { name: i.name, date: i.date, paths: i.paths }; }

  covers(center: LL, radius: number): boolean { const i = this.open(); return !!i && inside(i.border, center, radius); }

  around(center: LL, reach: number, margin = 0): Extract | null {
    const index = this.open();
    if (!index) return null;
    // Near the border, settle for less margin before giving up.
    const radius = [reach + margin, reach].find((r) => inside(index.border, center, r));
    if (radius === undefined) return null;
    const plane = new Plane(center), dy = radius / M_PER_DEG, dx = radius / plane.k;
    const near: Box = [center[0] - dy, center[1] - dx, center[0] + dy, center[1] + dx];
    const meets = (b: Box) => b[0] <= near[2] && b[2] >= near[0] && b[1] <= near[3] && b[3] >= near[1];
    const ways: Way[] = [], greens: Green[] = [];
    for (const t of index.tiles) {
      if (!meets(t.box)) continue;
      const b = Buffer.allocUnsafe(t.size);
      readSync(this.file, b, 0, t.size, t.at);
      const tile: Tile = JSON.parse(gunzipSync(b).toString());
      // Slightly wide, so rounding in the flat projection drops nothing at the rim.
      for (const w of tile.ways) for (let i = 2; i < w.pts.length; i += 2) {
        if (pointSegment(0, 0, plane.x(w.pts[i - 1]), plane.y(w.pts[i - 2]), plane.x(w.pts[i + 1]), plane.y(w.pts[i]))[0] <= radius * 1.003) { ways.push(w); break; }
      }
      for (const g of tile.greens) if (g.outer.some((ring) => meets(grow(empty(), ring)))) greens.push(g);
    }
    return { id: `${center[0].toFixed(4)},${center[1].toFixed(4)},${Math.round(radius)}`, center, radius, fetchedAt: index.date, source: index.name, ways, greens };
  }
}

/** Every region in the data folder. New files are picked up without a restart. */
export class Regions {
  private open = new Map<string, Region>();
  private readonly dir: string;
  constructor(data: string) { this.dir = join(data, 'maps'); }
  private all(): Region[] {
    let names: string[] = [];
    try { names = readdirSync(this.dir).filter((f) => f.endsWith('.map')).sort(); } catch { /* none yet */ }
    return names.map((f) => this.open.get(f) ?? this.open.set(f, new Region(join(this.dir, f))).get(f)!);
  }
  get info() { return this.all().map((r) => r.info).filter((i) => i !== null); }
  /** Whether some region holds this whole circle. */
  covers(center: LL, radius: number): boolean { return this.all().some((r) => r.covers(center, radius)); }
  around(center: LL, reach: number, margin = 0): Extract | null {
    for (const r of this.all()) { const e = r.around(center, reach, margin); if (e) return e; }
    return null;
  }
}
