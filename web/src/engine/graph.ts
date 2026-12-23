/** The walkable network of one map extract, in flat arrays. */
import type { Extract, LL } from './types.ts';
import { haversine, Plane, SegGrid } from './geo.ts';
import { GreenIndex } from './green.ts';
import { assessWay, Level, type Verdict } from './safety.ts';

export const FORWARD = 1, BACKWARD = 2;

export class Graph {
  readonly extract: Extract;
  readonly plane: Plane;
  readonly verdicts: Verdict[];
  readonly greens: GreenIndex;

  /** Nodes. */
  readonly lat: number[] = [];
  readonly lon: number[] = [];
  /** Edges: endpoints, length, owning way, evidence level, allowed directions. */
  readonly a: number[] = [];
  readonly b: number[] = [];
  readonly len: number[] = [];
  readonly way: number[] = [];
  readonly level: Level[] = [];
  readonly dir: number[] = [];
  /** Neighbour lists: node n owns adj[head[n] … head[n+1]), holding edge ids. */
  readonly head: Int32Array;
  readonly adj: Int32Array;

  /** Every mapped highway segment, walkable or not, for snapping and auditing. */
  readonly segs: SegGrid;
  readonly segWay: Int32Array;
  readonly segEdge: Int32Array;

  private greenCache: Float64Array;

  constructor(extract: Extract) {
    this.extract = extract;
    this.plane = new Plane(extract.center);
    this.greens = new GreenIndex(extract.greens);
    this.verdicts = extract.ways.map((w) => assessWay(w.tags));

    let count = 0;
    for (const w of extract.ways) count += w.nodes.length - 1;
    const c = [0, 1, 2, 3].map(() => new Float64Array(count));
    this.segWay = new Int32Array(count);
    this.segEdge = new Int32Array(count).fill(-1);

    const index = new Map<number, number>();
    const seen = new Map<number, number>();
    const node = (id: number, lat: number, lon: number) => {
      let i = index.get(id);
      if (i === undefined) { i = this.lat.length; index.set(id, i); this.lat.push(lat); this.lon.push(lon); }
      return i;
    };
    let s = 0;
    extract.ways.forEach((w, wi) => {
      const { level } = this.verdicts[wi];
      const oneway = w.tags['oneway:foot'] ?? 'no';
      const dir = oneway === '-1' ? BACKWARD : ['yes', '1', 'true'].includes(oneway) ? FORWARD : FORWARD | BACKWARD;
      for (let i = 0; i + 1 < w.nodes.length; i++, s++) {
        const [y1, x1, y2, x2] = [w.pts[2 * i], w.pts[2 * i + 1], w.pts[2 * i + 2], w.pts[2 * i + 3]];
        c[0][s] = this.plane.x(x1); c[1][s] = this.plane.y(y1); c[2][s] = this.plane.x(x2); c[3][s] = this.plane.y(y2);
        this.segWay[s] = wi;
        if (level === Level.Excluded || w.nodes[i] === w.nodes[i + 1]) continue;
        const d = haversine(y1, x1, y2, x2);
        if (d <= 0) continue;
        const p = node(w.nodes[i], y1, x1), q = node(w.nodes[i + 1], y2, x2);
        const key = Math.min(p, q) * 67108864 + Math.max(p, q);
        const known = seen.get(key);
        if (known !== undefined) {
          // Two ways over the same nodes: keep the better evidence.
          this.segEdge[s] = known;
          if (level < this.level[known]) {
            this.level[known] = level; this.way[known] = wi;
            this.dir[known] = this.a[known] === p ? dir : swap(dir);
          }
          continue;
        }
        const e = this.a.length;
        seen.set(key, e);
        this.segEdge[s] = e;
        this.a.push(p); this.b.push(q); this.len.push(d); this.way.push(wi); this.level.push(level); this.dir.push(dir);
      }
    });
    this.segs = new SegGrid(c[0], c[1], c[2], c[3], 60);
    this.greenCache = new Float64Array(this.a.length).fill(-1);

    const n = this.lat.length;
    this.head = new Int32Array(n + 1);
    for (let e = 0; e < this.a.length; e++) { this.head[this.a[e] + 1]++; this.head[this.b[e] + 1]++; }
    for (let i = 0; i < n; i++) this.head[i + 1] += this.head[i];
    this.adj = new Int32Array(this.a.length * 2);
    const at = this.head.slice();
    for (let e = 0; e < this.a.length; e++) { this.adj[at[this.a[e]]++] = e; this.adj[at[this.b[e]]++] = e; }
  }

  get nodeCount() { return this.lat.length; }
  get edgeCount() { return this.a.length; }
  point(n: number): LL { return [this.lat[n], this.lon[n]]; }
  other(e: number, n: number) { return this.a[e] === n ? this.b[e] : this.a[e]; }
  /** Whether edge e may be walked starting from node n. */
  open(e: number, from: number) { return (this.dir[e] & (this.a[e] === from ? FORWARD : BACKWARD)) !== 0; }

  /** Share of edge e inside green areas, worked out on first use. */
  green(e: number): number {
    const known = this.greenCache[e];
    if (known >= 0) return known;
    const p = this.a[e], q = this.b[e];
    return (this.greenCache[e] = this.greens.fraction(this.lat[p], this.lon[p], this.lat[q], this.lon[q]));
  }
}

const swap = (dir: number) => ((dir & FORWARD) ? BACKWARD : 0) | ((dir & BACKWARD) ? FORWARD : 0);

/**
 * The edges a no-repeat loop could use. Bridges (edges whose removal splits
 * the network) are cut first: every closed route would have to retrace them.
 */
export class LoopNet {
  readonly g: Graph;
  readonly on: Uint8Array;
  readonly degree: Int32Array;
  /** Total edge length of each node's connected part. */
  readonly capacity: Float64Array;

  constructor(g: Graph, maxLevel: Level, greenOnly: boolean) {
    this.g = g;
    this.on = new Uint8Array(g.edgeCount);
    for (let e = 0; e < g.edgeCount; e++) this.on[e] = g.level[e] <= maxLevel && (!greenOnly || g.green(e) === 1) ? 1 : 0;
    for (const e of bridges(g, this.on)) this.on[e] = 0;

    this.degree = new Int32Array(g.nodeCount);
    for (let e = 0; e < g.edgeCount; e++) if (this.on[e]) { this.degree[g.a[e]]++; this.degree[g.b[e]]++; }

    this.capacity = new Float64Array(g.nodeCount);
    const seen = new Uint8Array(g.nodeCount);
    for (let root = 0; root < g.nodeCount; root++) {
      if (seen[root] || !this.degree[root]) continue;
      const part = [root];
      let total = 0;
      seen[root] = 1;
      for (let i = 0; i < part.length; i++) for (let k = g.head[part[i]]; k < g.head[part[i] + 1]; k++) {
        const e = g.adj[k];
        if (!this.on[e]) continue;
        total += g.len[e] / 2; // seen from both ends
        const next = g.other(e, part[i]);
        if (!seen[next]) { seen[next] = 1; part.push(next); }
      }
      for (const n of part) this.capacity[n] = total;
    }
  }
}

/** Iterative Tarjan, safe on large maps. */
export function bridges(g: Graph, on: Uint8Array): number[] {
  const n = g.nodeCount, entered = new Int32Array(n), low = new Int32Array(n), via = new Int32Array(n).fill(-1);
  const at = g.head.slice(0, n), found: number[] = [];
  let clock = 0;
  for (let root = 0; root < n; root++) {
    if (entered[root]) continue;
    entered[root] = low[root] = ++clock;
    const stack = [root];
    while (stack.length) {
      const v = stack[stack.length - 1];
      if (at[v] < g.head[v + 1]) {
        const e = g.adj[at[v]++];
        if (!on[e] || e === via[v]) continue;
        const w = g.other(e, v);
        if (entered[w]) low[v] = Math.min(low[v], entered[w]);
        else { via[w] = e; entered[w] = low[w] = ++clock; stack.push(w); }
      } else {
        stack.pop();
        if (via[v] >= 0) {
          const p = g.other(via[v], v);
          low[p] = Math.min(low[p], low[v]);
          if (low[v] > entered[p]) found.push(via[v]);
        }
      }
    }
  }
  return found;
}
