/** The optional ParkLoop map service, asked before the public Overpass servers. */
import type { Extract, LL } from './types.ts';

export const SERVICE = { url: '', answer: 6000, whole: 60_000 };

/** An area from the service, or null when it does not have it or is not well. */
export async function fromService(center: LL, reach: number, margin: number, signal: AbortSignal, progress: (m: string) => void): Promise<Extract | null> {
  if (!SERVICE.url) return null;
  // Near the edge of a region there may be room for the search but not the margin.
  for (const radius of margin ? [reach + margin, reach] : [reach]) {
    const abort = new AbortController(), stop = () => abort.abort();
    let timer = setTimeout(stop, SERVICE.answer);
    signal.addEventListener('abort', stop);
    try {
      progress('Downloading the map around your start');
      const r = await fetch(`${SERVICE.url}/area?lat=${center[0]}&lon=${center[1]}&radius=${Math.ceil(radius)}`, { signal: abort.signal });
      if (r.status === 404) continue;
      if (!r.ok) return null;
      clearTimeout(timer);
      timer = setTimeout(stop, SERVICE.whole);
      const e = (await r.json()) as Extract;
      return Array.isArray(e?.ways) && Array.isArray(e.greens) && e.ways.length ? e : null;
    } catch { return null; } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
  }
  return null;
}
