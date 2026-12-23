/** Reads the parts of an OpenStreetMap .osm.pbf file that a map needs. */
import { openSync, readSync, closeSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

/** Minimal protocol-buffer reader. Numbers stay exact up to 2^53, enough for OSM ids. */
class Reader {
  at = 0;
  end: number;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; this.end = b.length; }
  varint(): number {
    let value = 0, scale = 1;
    for (;;) {
      if (this.at >= this.end) throw new Error('The map file is damaged. Download it again.');
      const byte = this.b[this.at++];
      value += (byte & 127) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
  }
  signed(): number { const v = this.varint(); return v % 2 ? -(v + 1) / 2 : v / 2; }
  bytes(): Uint8Array { const n = this.varint(); return this.b.subarray(this.at, (this.at += n)); }
  skip(wire: number) { if (wire === 0) this.varint(); else if (wire === 2) { const n = this.varint(); this.at += n; } else this.at += wire === 1 ? 8 : 4; }
  /** Calls back for each field; the callback returns false for fields it ignores. */
  fields(fn: (field: number) => boolean) {
    while (this.at < this.end) { const key = this.varint(); if (!fn(key >>> 3)) this.skip(key & 7); }
  }
}
const packed = (b: Uint8Array): number[] => { const r = new Reader(b), out: number[] = []; while (r.at < r.end) out.push(r.varint()); return out; };
const deltas = (b: Uint8Array): number[] => { const r = new Reader(b), out: number[] = []; let v = 0; while (r.at < r.end) out.push((v += r.signed())); return out; };

export interface RawWay { id: number; tags: Record<string, string>; refs: number[] }
export interface RawRelation { id: number; tags: Record<string, string>; members: { type: number; ref: number; role: string }[] }
export interface Visitor {
  node?(id: number, lat: number, lon: number): void;
  way?(w: RawWay): void;
  relation?(r: RawRelation): void;
  /** The moment the data describes, in milliseconds. */
  timestamp?(ms: number): void;
}

export function readPbf(path: string, visit: Visitor) {
  const file = openSync(path, 'r');
  const take = (n: number) => {
    const b = Buffer.allocUnsafe(n);
    let got = 0;
    while (got < n) { const r = readSync(file, b, got, n - got, null); if (!r) break; got += r; }
    if (got && got < n) throw new Error('The map file is cut short. Download it again.');
    return got ? b : null;
  };
  try {
    for (let size = take(4); size; size = take(4)) {
      let type = '', length = 0;
      const header = new Reader(take(size.readUInt32BE(0))!);
      header.fields((f) => { if (f === 1) type = Buffer.from(header.bytes()).toString(); else if (f === 3) length = header.varint(); else return false; return true; });
      const blob = new Reader(take(length)!);
      let data: Uint8Array | null = null;
      blob.fields((f) => { if (f === 1) data = blob.bytes(); else if (f === 3) data = inflateSync(blob.bytes()); else return false; return true; });
      if (!data) throw new Error('This map file uses a compression that is not supported.');
      if (type === 'OSMData') block(data, visit);
      else if (type === 'OSMHeader' && visit.timestamp) {
        const r = new Reader(data);
        r.fields((f) => { if (f !== 32) return false; visit.timestamp!(r.varint() * 1000); return true; });
      }
    }
  } finally { closeSync(file); }
}

function block(data: Uint8Array, visit: Visitor) {
  const r = new Reader(data), groups: Uint8Array[] = [];
  let table = new Uint8Array(), granularity = 100, latOff = 0, lonOff = 0;
  r.fields((f) => {
    if (f === 1) table = r.bytes() as Uint8Array<ArrayBuffer>; else if (f === 2) groups.push(r.bytes());
    else if (f === 17) granularity = r.varint(); else if (f === 19) latOff = r.varint(); else if (f === 20) lonOff = r.varint();
    else return false;
    return true;
  });
  const raw: Uint8Array[] = [], text: string[] = [];
  const strings = () => { if (!raw.length) { const s = new Reader(table); s.fields((f) => { if (f !== 1) return false; raw.push(s.bytes()); return true; }); } };
  const str = (i: number) => (text[i] ??= Buffer.from(raw[i]).toString());
  // To 1e-7 degrees, the precision OSM stores and Overpass prints.
  const degrees = (v: number, offset: number) => Math.round((offset + granularity * v) / 100) / 1e7;

  const element = (b: Uint8Array, more: (f: number, e: Reader) => boolean) => {
    const e = new Reader(b), tags: Record<string, string> = {};
    let id = 0, keys: number[] = [], values: number[] = [];
    e.fields((f) => { if (f === 1) id = e.varint(); else if (f === 2) keys = packed(e.bytes()); else if (f === 3) values = packed(e.bytes()); else return more(f, e); return true; });
    keys.forEach((k, i) => (tags[str(k)] = str(values[i])));
    return { id, tags };
  };
  for (const group of groups) {
    const g = new Reader(group);
    g.fields((f) => {
      if (f === 2 && visit.node) {
        const d = new Reader(g.bytes());
        let ids: number[] = [], lats: number[] = [], lons: number[] = [];
        d.fields((k) => { if (k === 1) ids = deltas(d.bytes()); else if (k === 8) lats = deltas(d.bytes()); else if (k === 9) lons = deltas(d.bytes()); else return false; return true; });
        for (let i = 0; i < ids.length; i++) visit.node(ids[i], degrees(lats[i], latOff), degrees(lons[i], lonOff));
      } else if (f === 1 && visit.node) {
        const n = new Reader(g.bytes());
        let id = 0, lat = 0, lon = 0;
        n.fields((k) => { if (k === 1) id = n.signed(); else if (k === 8) lat = n.signed(); else if (k === 9) lon = n.signed(); else return false; return true; });
        visit.node(id, degrees(lat, latOff), degrees(lon, lonOff));
      } else if (f === 3 && visit.way) {
        strings();
        let refs: number[] = [];
        const e = element(g.bytes(), (k, w) => { if (k !== 8) return false; refs = deltas(w.bytes()); return true; });
        visit.way({ ...e, refs });
      } else if (f === 4 && visit.relation) {
        strings();
        let roles: number[] = [], refs: number[] = [], types: number[] = [];
        const e = element(g.bytes(), (k, w) => { if (k === 8) roles = packed(w.bytes()); else if (k === 9) refs = deltas(w.bytes()); else if (k === 10) types = packed(w.bytes()); else return false; return true; });
        visit.relation({ ...e, members: refs.map((ref, i) => ({ ref, type: types[i], role: str(roles[i]) })) });
      } else return false;
      return true;
    });
  }
}
