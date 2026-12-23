/** Downloads map extracts from public Overpass servers. */
import type { Extract, LL } from './types.ts';
import { RouteError } from './types.ts';
import { toExtract, type OsmElement } from './extract.ts';

const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const TIMEOUT_MS = 60_000;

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
    + `way[highway~"^(footway|pedestrian|path|steps|cycleway|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|residential|unclassified|service|living_street)$"]${near};);out geom;`;
}

async function read(response: Response, onBytes: (n: number) => void): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = '', bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.length;
    text += decoder.decode(value, { stream: true });
    onBytes(bytes);
  }
}

export async function download(center: LL, radius: number, signal: AbortSignal, progress: (m: string) => void): Promise<Extract> {
  let reason = '';
  for (const server of SERVERS) {
    const timer = AbortSignal.timeout(TIMEOUT_MS);
    try {
      progress(reason ? 'First map server is busy, trying another' : 'Downloading the map around your start');
      const response = await fetch(server, { method: 'POST', body: new URLSearchParams({ data: query(center, radius) }), signal: AbortSignal.any([signal, timer]) });
      if (!response.ok) { reason = response.status === 429 || response.status === 504 ? 'The free map servers are busy.' : `The map server answered ${response.status}.`; continue; }
      const data = JSON.parse(await read(response, (n) => progress(`Downloading the map, ${(n / 1e6).toFixed(1)} MB`))) as { remark?: string; elements?: OsmElement[] };
      // Overpass reports timeouts inside an otherwise successful, partial answer.
      if (data.remark) { reason = 'The map server ran out of time.'; continue; }
      return toExtract(data.elements ?? [], { id: `${center[0].toFixed(4)},${center[1].toFixed(4)},${Math.round(radius)}`, center, radius, source: new URL(server).host });
    } catch (error) {
      if (signal.aborted) throw new RouteError('cancelled', 'Cancelled');
      reason = timer.aborted ? 'The map server took too long.' : 'The map server could not be reached.';
      void error;
    }
  }
  throw new RouteError('network', `${reason} Check your connection and try again in a minute.`);
}
