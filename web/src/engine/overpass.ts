/** Downloads map extracts from public Overpass servers. */
import type { Extract, LL } from './types.ts';
import { RouteError } from './types.ts';
import { HIGHWAYS, Packer } from './extract.ts';
import { ElementReader } from './stream.ts';

/**
 * overpass-api.de sends each request to one of two machines, z or lz4, and
 * either can be full while the other is idle. Naming them gives real fallbacks.
 */
const SERVERS = ['https://z.overpass-api.de', 'https://lz4.overpass-api.de', 'https://overpass.private.coffee'];

/** Extra request headers, set by the server. */
export const REQUEST: { headers: Record<string, string> } = { headers: {} };

export const TIMING = {
  /** Ask the next server too when one has sent nothing for this long. */
  hedge: 7000,
  /** Give up on a server that never starts answering… */
  first: 60_000,
  /** …or that stops part-way. A slow download that keeps moving is left alone. */
  stall: 20_000,
  /** Pause before trying everyone a second time. */
  retry: 4000,
};

/**
 * How far from the start a loop could reach. Half the distance is the hard
 * limit. Past 14 km, real loops stay well inside that, so growth slows down to
 * keep downloads usable on a phone.
 */
export const reachFor = (targetM: number) => (targetM <= 14_000 ? targetM / 2 : 7000 + (targetM - 14_000) * 0.2);

export function query([lat, lon]: LL, radius: number): string {
  const near = `(around:${Math.ceil(radius)},${lat.toFixed(6)},${lon.toFixed(6)})`;
  const green = ['[leisure~"^(park|garden|nature_reserve)$"]', '[landuse~"^(forest|recreation_ground|grass|village_green|meadow)$"]', '[natural~"^(wood|grassland|heath|scrub)$"]'];
  return `[out:json][timeout:50];(${green.map((f) => `way${f}${near};relation${f}${near};`).join('')}`
    + `way[highway~"^(${HIGHWAYS.join('|')})$"]${near};);out geom;`;
}

type Reason = 'busy' | 'slow' | 'broken' | 'unreachable';
const REASONS: Record<Reason, string> = {
  busy: 'The free OpenStreetMap servers are full right now. Try again in a minute.',
  slow: 'The map servers are answering too slowly right now. Try again in a minute, or choose a shorter distance.',
  broken: 'The map servers have a fault right now. Try again in a few minutes.',
  unreachable: 'The public map servers could not be reached. Check the connection, or try again later.',
};
class Failed extends Error {
  reason: Reason;
  constructor(reason: Reason) { super(reason); this.reason = reason; }
}

/** One request to one server. Reports bytes as they arrive. */
async function ask(server: string, body: string, abort: AbortController, onBytes: (n: number) => void): Promise<Packer> {
  let timer: ReturnType<typeof setTimeout> | undefined, slow = false;
  const allow = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => { slow = true; abort.abort(); }, ms); };
  try {
    allow(TIMING.first);
    const response = await fetch(`${server}/api/interpreter`, { method: 'POST', headers: REQUEST.headers, body: new URLSearchParams({ data: body }), signal: abort.signal });
    if (!response.ok) throw new Failed([429, 502, 503, 504].includes(response.status) ? 'busy' : 'broken');
    // A server in trouble can answer "200 OK" with an HTML page, or with a
    // partial map and a remark. Neither may pass for a map.
    const packer = new Packer(), reader = new ElementReader((e) => packer.add(e));
    const parse = <T>(work: () => T): T => { try { return work(); } catch { throw new Failed('broken'); } };
    if (!response.body) throw new Failed('broken');
    const stream = response.body.getReader();
    for (let bytes = 0; ;) {
      const { done, value } = await stream.read();
      if (done) break;
      allow(TIMING.stall);
      parse(() => reader.push(value));
      onBytes((bytes += value.length));
    }
    const rest = parse(() => reader.end());
    if (rest.remark || !Array.isArray(rest.elements)) throw new Failed('slow');
    return packer;
  } catch (error) {
    if (error instanceof Failed) throw error;
    throw new Failed(slow ? 'slow' : 'unreachable');
  } finally { clearTimeout(timer); }
}

/** Asks servers in turn, overlapping when one is slow. The first full answer wins. */
function race(body: string, signal: AbortSignal, progress: (m: string) => void): Promise<{ packer: Packer; server: string }> {
  return new Promise((ok, no) => {
    const running = new Set<AbortController>(), reasons: Reason[] = [];
    let next = 0, most = 0, settled = false, hedge: ReturnType<typeof setTimeout> | undefined;
    const finish = (then: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedge);
      signal.removeEventListener('abort', cancel);
      for (const other of running) other.abort();
      then();
    };
    const cancel = () => finish(() => no(new RouteError('cancelled', 'Cancelled')));
    const start = () => {
      clearTimeout(hedge);
      if (settled || next >= SERVERS.length) return;
      const server = SERVERS[next++], abort = new AbortController();
      if (next > 1) progress('Trying another map server');
      running.add(abort);
      let started = false;
      hedge = setTimeout(start, TIMING.hedge);
      ask(server, body, abort, (bytes) => {
        if (settled) return;
        if (!started) { started = true; clearTimeout(hedge); }
        if (bytes > most) { most = bytes; progress(`Downloading the map, ${(bytes / 1e6).toFixed(1)} MB`); }
      }).then(
        (packer) => { running.delete(abort); finish(() => ok({ packer, server })); },
        (error: Failed) => {
          running.delete(abort);
          reasons.push(error.reason);
          if (next < SERVERS.length) start();
          else if (!running.size) finish(() => no(new Failed((['busy', 'slow', 'unreachable', 'broken'] as const).find((r) => reasons.includes(r))!)));
        },
      );
    };
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel);
    start();
  });
}

export async function download(center: LL, radius: number, signal: AbortSignal, progress: (m: string) => void): Promise<Extract> {
  const body = query(center, radius);
  for (let attempt = 0; ; attempt++) {
    try {
      progress('Downloading the map around your start');
      const { packer, server } = await race(body, signal, progress);
      return { id: `${center[0].toFixed(4)},${center[1].toFixed(4)},${Math.round(radius)}`, center, radius, source: new URL(server).host, fetchedAt: Date.now(), ways: packer.ways, greens: packer.greens };
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      if (attempt || error.reason !== 'busy') throw new RouteError('network', REASONS[error.reason]);
      progress('Map servers are full, trying once more');
      await new Promise((ok) => setTimeout(ok, TIMING.retry));
      if (signal.aborted) throw new RouteError('cancelled', 'Cancelled');
    }
  }
}
