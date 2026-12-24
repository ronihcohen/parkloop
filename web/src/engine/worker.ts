/** The browser's own runner: used offline, and wherever there is no ParkLoop server. */
import { RouteError, type Extract } from './types.ts';
import { createRunner, type Request } from './jobs.ts';
import { coverageOf, toExtract } from './extract.ts';
import { fromService, SERVICE } from './mapservice.ts';
import { deleteArea, findArea, listAreas, saveArea } from './store.ts';

// Set when the app is built, for copies that are hosted without a server.
SERVICE.url = import.meta.env.VITE_PARKLOOP_MAPS ?? '';

const handle = createRunner((r) => self.postMessage(r), { find: findArea, save: saveArea, fetch: fromService }, {
  areas: () => listAreas(),
  async deleteArea(id) { await deleteArea(id); return listAreas(); },
  async keep({ center, radius }) {
    if (await findArea(center, radius)) return null;
    const r = await fetch(new URL(`api/area?lat=${center[0]}&lon=${center[1]}&radius=${Math.round(radius)}`, new URL('../', self.location.href)));
    if (r.ok) await saveArea((await r.json()) as Extract);
    return null;
  },
  async importArea({ text, name }) {
    let elements;
    try { const data = JSON.parse(text); elements = Array.isArray(data) ? data : data.elements; } catch { /* reported below */ }
    const covered = Array.isArray(elements) ? coverageOf(elements) : null;
    if (!covered) throw new RouteError('invalid', 'This is not an Overpass JSON map with paths. Export it with “out geom”.');
    const extract = toExtract(elements, { id: `file:${name}`, ...covered, source: name });
    if (!extract.ways.length) throw new RouteError('invalid', 'The paths in this map have no node ids. Export it with “out geom”.');
    await saveArea(extract);
    return listAreas();
  },
});
self.onmessage = ({ data }: MessageEvent<Request>) => handle(data);
