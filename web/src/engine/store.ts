/** Downloaded maps, kept in this browser so an area works offline later. */
import type { Extract, LL } from './types.ts';
import { haversine } from './geo.ts';

export interface AreaInfo { id: string; center: LL; radius: number; fetchedAt: number; source: string; paths: number }

const KEEP = 12;
const wrap = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });

let opening: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  return (opening ??= (() => {
    const r = indexedDB.open('parkloop', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('info', { keyPath: 'id' }); r.result.createObjectStore('extract', { keyPath: 'id' }); };
    return wrap(r);
  })());
}
const infos = async () => wrap((await open()).transaction('info').objectStore('info').getAll()) as Promise<AreaInfo[]>;

export async function listAreas(): Promise<AreaInfo[]> {
  try { return (await infos()).sort((a, b) => b.fetchedAt - a.fetchedAt); } catch { return []; }
}

const covers = (a: { center: LL; radius: number }, center: LL, radius: number) =>
  haversine(...a.center, ...center) + radius <= a.radius + 0.1;

let current: Extract | null = null;

/** A saved area that fully covers the request: the one in memory, or the newest on disk. */
export async function findArea(center: LL, radius: number): Promise<Extract | null> {
  if (current && covers(current, center, radius)) return current;
  try {
    const hit = (await listAreas()).find((a) => covers(a, center, radius));
    if (hit) return (current = (await wrap((await open()).transaction('extract').objectStore('extract').get(hit.id))) ?? null);
  } catch { /* storage unavailable: download instead */ }
  return null;
}

export async function saveArea(e: Extract): Promise<void> {
  current = e;
  try {
    const old = (await listAreas()).filter((a) => a.id !== e.id).slice(KEEP - 1);
    const t = (await open()).transaction(['info', 'extract'], 'readwrite');
    const info: AreaInfo = { id: e.id, center: e.center, radius: e.radius, fetchedAt: e.fetchedAt, source: e.source, paths: e.ways.length };
    t.objectStore('info').put(info);
    t.objectStore('extract').put(e);
    for (const a of old) { t.objectStore('info').delete(a.id); t.objectStore('extract').delete(a.id); }
    await new Promise<void>((ok, no) => { t.oncomplete = () => ok(); t.onabort = t.onerror = () => no(t.error); });
  } catch { /* private window or full disk: this session still has it in memory */ }
}

export async function deleteArea(id: string): Promise<void> {
  if (current?.id === id) current = null;
  const t = (await open()).transaction(['info', 'extract'], 'readwrite');
  t.objectStore('info').delete(id);
  t.objectStore('extract').delete(id);
  await new Promise<void>((ok, no) => { t.oncomplete = () => ok(); t.onerror = () => no(t.error); });
}
