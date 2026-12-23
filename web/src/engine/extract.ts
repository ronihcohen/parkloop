/** Turns Overpass elements into the compact form that routing and storage use. */
import type { Extract, Green, LL, Tags, Way } from './types.ts';

const LEISURE = new Set(['park', 'garden', 'nature_reserve']);
const LANDUSE = new Set(['forest', 'recreation_ground', 'grass', 'village_green', 'meadow']);
const NATURAL = new Set(['wood', 'grassland', 'heath', 'scrub']);

/** Road and path types worth loading. */
export const HIGHWAYS = ['footway', 'pedestrian', 'path', 'steps', 'cycleway', 'primary', 'primary_link', 'secondary', 'secondary_link',
  'tertiary', 'tertiary_link', 'residential', 'unclassified', 'service', 'living_street'];

export const isGreen = (t: Tags) => LEISURE.has(t.leisure) || LANDUSE.has(t.landuse) || NATURAL.has(t.natural);

const KEEP = /^(highway|motorroad|construction|crossing|motor_vehicle|motorcar|oneway:foot|name|name:en)$|^(foot|access|sidewalk)/;

type Geometry = ({ lat: number; lon: number } | null)[];
export interface OsmElement {
  type: string;
  id?: number;
  tags?: Tags;
  nodes?: number[];
  geometry?: Geometry;
  members?: { role?: string; geometry?: Geometry }[];
}

const flat = (g: Geometry | undefined): number[] => {
  const out: number[] = [];
  for (const p of g ?? []) if (p) out.push(p.lat, p.lon);
  return out;
};
const closed = (r: number[]) => r.length >= 8 && r[0] === r[r.length - 2] && r[1] === r[r.length - 1];

/** Joins relation members end to end; anything that never closes is dropped. */
export function assembleRings(lines: number[][]): number[][] {
  const rings: number[][] = [];
  const open = new Map<string, Set<number[]>>();
  const ends = (l: number[]) => [`${l[0]},${l[1]}`, `${l[l.length - 2]},${l[l.length - 1]}`];
  const add = (l: number[]) => { for (const e of ends(l)) (open.get(e) ?? open.set(e, new Set()).get(e)!).add(l); };
  const remove = (l: number[]) => { for (const e of ends(l)) open.get(e)?.delete(l); };
  const reverse = (l: number[]) => { const r: number[] = []; for (let i = l.length - 2; i >= 0; i -= 2) r.push(l[i], l[i + 1]); return r; };
  for (const l of lines) if (closed(l)) rings.push(l); else if (l.length >= 4) add(l);
  for (const first of lines) {
    if (closed(first) || first.length < 4 || !open.get(ends(first)[0])?.has(first)) continue;
    remove(first);
    let line = first.slice();
    while (!closed(line)) {
      const end = ends(line)[1];
      const next = open.get(end)?.values().next().value;
      if (!next) break;
      remove(next);
      line = line.concat((ends(next)[0] === end ? next : reverse(next)).slice(2));
    }
    if (closed(line)) rings.push(line);
  }
  return rings;
}

/** Collects paths and green areas from elements, one at a time. */
export class Packer {
  readonly ways: Way[] = [];
  readonly greens: Green[] = [];

  add(el: OsmElement) {
    const { ways, greens } = this, tags = el.tags;
    if (!tags) return;
    if (el.type === 'way' && tags.highway) {
      const pts = flat(el.geometry);
      if (pts.length >= 4 && el.nodes && el.nodes.length * 2 === pts.length) {
        const kept: Tags = {};
        for (const k in tags) if (KEEP.test(k)) kept[k] = tags[k];
        ways.push({ id: el.id ?? 0, nodes: el.nodes, pts, tags: kept });
      }
    }
    if (!isGreen(tags)) return;
    if (el.type === 'way') {
      const ring = flat(el.geometry);
      if (closed(ring)) greens.push({ outer: [ring], inner: [] });
    } else if (el.type === 'relation') {
      const role = (want: string) => assembleRings((el.members ?? [])
        .filter((m) => (m.role || 'outer') === want).map((m) => flat(m.geometry)).filter((l) => l.length > 2));
      const outer = role('outer');
      if (outer.length) greens.push({ outer, inner: role('inner') });
    }
  }
}

export function toExtract(elements: OsmElement[], meta: { id: string; center: LL; radius: number; source: string; fetchedAt?: number }): Extract {
  const packer = new Packer();
  for (const el of elements) packer.add(el);
  return { ...meta, fetchedAt: meta.fetchedAt ?? Date.now(), ways: packer.ways, greens: packer.greens };
}

/** A box around everything in a map file that carries no centre of its own. */
export function coverageOf(elements: OsmElement[]): { center: LL; radius: number } | null {
  let s = 90, n = -90, w = 180, e = -180;
  for (const el of elements) {
    if (el.type !== 'way' || !el.tags?.highway) continue;
    for (const p of el.geometry ?? []) if (p) {
      s = Math.min(s, p.lat); n = Math.max(n, p.lat); w = Math.min(w, p.lon); e = Math.max(e, p.lon);
    }
  }
  if (n < s) return null;
  const center: LL = [(s + n) / 2, (w + e) / 2];
  const radius = Math.min((n - s) * 111320, (e - w) * 111320 * Math.cos(center[0] * Math.PI / 180)) / 2;
  return { center, radius };
}
