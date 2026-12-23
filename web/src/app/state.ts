import { batch, computed, effect, signal, type Signal } from '@preact/signals';
import type { Alternative, LL, Preference, Profile, Pt } from '../engine/types.ts';
import { RouteError } from '../engine/types.ts';
import { call, server, type ServerInfo } from '../engine/client.ts';
import { reachFor } from '../engine/overpass.ts';
import { compare } from '../engine/generate.ts';
import { dist, lineLength } from '../engine/geo.ts';
import { readGpx, writeGpx, type Gpx } from '../engine/gpx.ts';
import type { AreaInfo } from '../engine/store.ts';
import { attach, emptyDrawing, isClosed, pointsOf, sectionFrom, type Drawing, type Section } from './draw.ts';

// ---- Saved settings ----

function saved<T>(key: string, initial: T): Signal<T> {
  let value = initial;
  try { const raw = localStorage.getItem(`parkloop.${key}`); if (raw) value = JSON.parse(raw); } catch { /* start fresh */ }
  const s = signal(value);
  effect(() => { const v = s.value; try { localStorage.setItem(`parkloop.${key}`, JSON.stringify(v)); } catch { /* storage full or blocked */ } });
  return s;
}

export interface Place { at: LL; label: string }

export const mode = saved<'plan' | 'draw'>('mode', 'plan');
export const start = saved<Place>('start', { at: [32.1044, 34.8103], label: '' });
export const targetKm = saved('km', 5);
export const preference = saved<Preference>('preference', 'park');
/** Named places stay pinned; recents roll over. */
export const places = saved<Place[]>('places', []);
export const recents = saved<Place[]>('recents', []);
export const snapping = saved<'walk' | 'verified' | 'straight'>('snapping', 'walk');
export const mapTheme = saved<'light' | 'dark'>('theme', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

// ---- What is on screen now ----

export const view = signal<'setup' | 'results'>('setup');
export const alternatives = signal<Alternative[]>([]);
export const selectedId = signal<string | null>(null);
export const selected = computed(() => alternatives.value.find((a) => a.id === selectedId.value) ?? null);
export const ghosts = signal<LL[][]>([]);
export const job = signal<{ kind: 'plan' | 'draw'; message: string; cancel(): void } | null>(null);
export const planError = signal<{ message: string; suggest?: LL } | null>(null);
export const reference = signal<Gpx | null>(null);
/** Distance along the active route being pointed at, in metres. */
export const scrub = signal<number | null>(null);
export const areas = signal<AreaInfo[] | null>(null);
export const toast = signal<{ text: string; bad?: boolean } | null>(null);
/** Asks the map to frame something. */
export const frame = signal<{ points: (LL | Pt)[] } | null>(null);

let toastTimer = 0;
export function say(text: string, bad = false) {
  toast.value = { text, bad };
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = null), bad ? 7000 : 3500);
}
const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');
const wasCancelled = (e: unknown) => e instanceof RouteError && e.code === 'cancelled';

export const coords = ([lat, lon]: LL) => `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
export const km = (m: number, digits = 2) => (m / 1000).toFixed(digits);
export const metres = (m: number) => (m >= 1000 ? `${km(m)} km` : `${Math.round(m)} m`);

/** The server doing the routing, when there is one. */
export const home = signal<ServerInfo | null>(null);
void server().then((s) => (home.value = s));

// ---- Planning ----

const samePlace = (a: LL, b: LL) => dist(a, b) < 15;
export const savedPlace = computed(() => places.value.find((p) => samePlace(p.at, start.value.at)));

export function setStart(at: LL, label = '') {
  batch(() => {
    start.value = { at: [+at[0].toFixed(6), +at[1].toFixed(6)], label: places.value.find((p) => samePlace(p.at, at))?.label ?? label };
    planError.value = null;
    if (view.value === 'results') backToSetup();
  });
}
export function savePlace(label: string) {
  const at = start.value.at;
  places.value = [...places.value.filter((p) => !samePlace(p.at, at)), { at, label }].sort((a, b) => a.label.localeCompare(b.label));
  recents.value = recents.value.filter((p) => !samePlace(p.at, at));
  start.value = { at, label };
}
export function removePlace(p: Place) { places.value = places.value.filter((q) => q !== p); }

export function backToSetup() {
  batch(() => { view.value = 'setup'; alternatives.value = []; selectedId.value = null; scrub.value = null; });
}

let run = 0;
export async function findLoops() {
  job.value?.cancel();
  const mine = ++run;
  batch(() => { backToSetup(); planError.value = null; ghosts.value = []; });
  const from = start.value;
  if (!savedPlace.value) recents.value = [from, ...recents.value.filter((p) => !samePlace(p.at, from.at))].slice(0, 5);
  const { result, cancel } = call('generate', { start: from.at, targetM: targetKm.value * 1000, preference: preference.value }, {
    onProgress: (message) => { if (mine === run) job.value = { kind: 'plan', message, cancel }; },
    onCandidate: (points) => { if (mine === run) ghosts.value = [...ghosts.value.slice(-9), points]; },
    onFound: (a) => {
      if (mine !== run) return;
      batch(() => {
        view.value = 'results';
        alternatives.value = [...alternatives.value, a].sort(compare);
        selectedId.value ??= a.id;
        if (alternatives.value.length === 1) frame.value = { points: a.points };
      });
    },
  });
  job.value = { kind: 'plan', message: 'Starting', cancel };
  try {
    const found = await result;
    if (mine !== run) return;
    // The server had the map, so fetch a copy for running this again offline.
    if (await server()) void call('keep', { center: from.at, radius: reachFor(targetKm.value * 1000) }).result.catch(() => {});
    batch(() => { alternatives.value = found; selectedId.value = found[0].id; frame.value = { points: found.flatMap((a) => a.points) }; });
  } catch (e) {
    if (mine !== run || wasCancelled(e)) return;
    batch(() => { backToSetup(); planError.value = { message: messageOf(e), suggest: e instanceof RouteError ? e.suggest : undefined }; });
  } finally {
    if (mine === run) batch(() => { job.value = null; ghosts.value = []; });
  }
}

// ---- Drawing ----

export const drawing = saved<Drawing>('draft', emptyDrawing);
export const drawingProfiles = signal<Profile[] | null>(null);
export const selectedAnchor = signal<{ section: number; anchor: number } | null>(null);
/** Straight preview of legs still being worked out. */
export const pendingLine = signal<Pt[] | null>(null);
const past = signal<Drawing[]>([]), future = signal<Drawing[]>([]);
export const canUndo = computed(() => past.value.length > 0);
export const canRedo = computed(() => future.value.length > 0);
export const hasDrawing = computed(() => drawing.value.sections.some((s) => s.legs.length));

function commit(next: Drawing) {
  batch(() => {
    past.value = [...past.value.slice(-99), drawing.value];
    future.value = [];
    drawing.value = next;
    selectedAnchor.value = null;
    drawingProfiles.value = null;
    scrub.value = null;
  });
}
export function undo() { step(past, future); }
export function redo() { step(future, past); }
function step(from: Signal<Drawing[]>, to: Signal<Drawing[]>) {
  const next = from.value.at(-1);
  if (!next || job.value) return;
  batch(() => {
    to.value = [...to.value, drawing.value];
    from.value = from.value.slice(0, -1);
    drawing.value = next;
    selectedAnchor.value = null; drawingProfiles.value = null; scrub.value = null;
  });
  refreshProfile();
}

let profileRun = 0;
/** Checks the drawing against the map. Automatic only where the map is already loaded. */
export async function checkDrawing(): Promise<void> {
  const mine = ++profileRun, sections = drawing.value.sections.filter((s) => s.legs.length);
  if (!sections.length) return;
  const { result, cancel } = call('profile', { segments: sections.map(pointsOf) }, {
    onProgress: (message) => { if (mine === profileRun && message.startsWith('Downl')) job.value = { kind: 'draw', message, cancel }; },
  });
  try {
    const profiles = await result;
    if (mine === profileRun) drawingProfiles.value = profiles;
  } catch (e) { if (mine === profileRun && !wasCancelled(e)) say(messageOf(e), true); }
  finally { if (mine === profileRun && job.value?.cancel === cancel) job.value = null; }
}
const refreshProfile = () => { if (snapping.value !== 'straight' && hasDrawing.value) void checkDrawing(); };

/** New legs through the given points; the points in `loose` may snap to the path. */
async function route(points: Pt[], loose: Set<number>): Promise<{ anchors: Pt[]; legs: Pt[][] }> {
  const pairs = points.slice(1).map((p, i) => [points[i], p] as [Pt, Pt]);
  if (snapping.value === 'straight') return { anchors: points, legs: pairs };
  const bare = (p: Pt): LL => [p[0], p[1]];
  const { result, cancel } = call('legs', { pairs: pairs.map(([a, b]) => [bare(a), bare(b)]), verifiedOnly: snapping.value === 'verified' }, {
    onProgress: (message) => (job.value = { kind: 'draw', message, cancel }),
  });
  job.value = { kind: 'draw', message: 'Finding the way', cancel };
  try {
    const paths = await result;
    const anchors = points.map((p, i): Pt => (!loose.has(i) ? p : i ? paths[i - 1].at(-1)! : paths[0][0]));
    return { anchors, legs: paths.map((path, i) => attach(anchors[i], path, anchors[i + 1])) };
  } finally { job.value = null; }
}

// Edits run one after another, so quick clicks are never lost.
let edits = Promise.resolve();
function edit(work: () => Promise<Drawing | null>) {
  edits = edits.then(async () => {
    try { const next = await work(); if (next) { commit(next); refreshProfile(); } } catch (e) { if (!wasCancelled(e)) say(messageOf(e), true); } finally { pendingLine.value = null; }
  });
  return edits;
}
const withSection = (d: Drawing, i: number, s: Section): Drawing => ({ ...d, sections: d.sections.map((old, j) => (j === i ? s : old)) });

export const addPoint = (p: LL) => edit(async () => {
  const d = drawing.value, i = d.sections.length - 1, s = d.sections[i];
  if (!s) return { ...d, sections: [{ anchors: [p], legs: [] }] };
  pendingLine.value = [s.anchors.at(-1)!, p];
  const { anchors, legs } = await route([s.anchors.at(-1)!, p], new Set(s.legs.length ? [1] : [0, 1]));
  return withSection(d, i, { anchors: [...s.anchors.slice(0, -1), ...anchors], legs: [...s.legs, ...legs] });
});

/** Replaces waypoints a…b of a section with new ones and reroutes the legs around them. */
const splice = (section: number, from: number, to: number, replacement: LL[]) => edit(async () => {
  const d = drawing.value, s = d.sections[section];
  if (!s) return null;
  // The two ends of a closed loop are one point: move them together.
  if (isClosed(s) && replacement.length === 1 && to === from + 1 && (from === 0 || to === s.anchors.length)) {
    const last = s.anchors.length - 1;
    pendingLine.value = [s.anchors[last - 1], replacement[0], s.anchors[1]];
    const r = await route([s.anchors[last - 1], replacement[0], s.anchors[1]], new Set([1]));
    return withSection(d, section, { anchors: [r.anchors[1], ...s.anchors.slice(1, last), r.anchors[1]], legs: [r.legs[1], ...s.legs.slice(1, -1), r.legs[0]] });
  }
  const before = s.anchors.slice(Math.max(0, from - 1), from), after = s.anchors.slice(to, to + 1);
  const points: Pt[] = [...before, ...replacement, ...after];
  const keepLegs = [s.legs.slice(0, Math.max(0, from - 1)), s.legs.slice(to)];
  if (!points.length) return { ...d, sections: d.sections.filter((_, i) => i !== section) };
  pendingLine.value = replacement.length ? points : null;
  const r = points.length > 1 ? await route(points, new Set(replacement.map((_, i) => before.length + i))) : { anchors: points, legs: [] };
  return withSection(d, section, {
    anchors: [...s.anchors.slice(0, Math.max(0, from - 1)), ...r.anchors, ...s.anchors.slice(to + 1)],
    legs: [...keepLegs[0], ...r.legs, ...keepLegs[1]],
  });
});
export const movePoint = (section: number, anchor: number, to: LL) => splice(section, anchor, anchor + 1, [to]);
export const insertPoint = (section: number, leg: number, at: LL) => splice(section, leg + 1, leg + 1, [at]);
export const deletePoint = (section: number, anchor: number) => splice(section, anchor, anchor + 1, []);

export const closeLoop = () => edit(async () => {
  const d = drawing.value, i = d.sections.length - 1, s = d.sections[i];
  if (!s || s.anchors.length < 2 || isClosed(s)) return null;
  pendingLine.value = [s.anchors.at(-1)!, s.anchors[0]];
  const r = await route([s.anchors.at(-1)!, s.anchors[0]], new Set());
  return withSection(d, i, { anchors: [...s.anchors, s.anchors[0]], legs: [...s.legs, ...r.legs] });
});
export const reverseDrawing = () => edit(async () => {
  const d = drawing.value;
  return { ...d, sections: d.sections.map((s) => ({ anchors: s.anchors.toReversed(), legs: s.legs.toReversed().map((l) => l.toReversed()) })).toReversed() };
});
export const clearDrawing = () => edit(async () => emptyDrawing);

export function load(gpx: Gpx, profile: Profile[] | null = null) {
  commit({ name: gpx.name, description: gpx.description, sections: gpx.segments.map((s) => sectionFrom(s)) });
  batch(() => { drawingProfiles.value = profile; mode.value = 'draw'; frame.value = { points: gpx.segments.flat() }; });
}
export function editLoop(a: Alternative) {
  load(gpxOf(a), [a.profile]);
  say('Loop opened for editing. Drag the line or a point to change it.');
}

// ---- Files ----

export const loopName = (a: Alternative) => `${km(a.profile.length, 1)} km loop${start.value.label ? ` ${/^near /i.test(start.value.label) ? '' : 'from '}${start.value.label}` : ''}`;

function describe(p: Profile): string {
  const missing = p.unverifiedM ? `, ${Math.round(p.unverifiedM)} m without sidewalk information` : '';
  const excluded = p.excludedM ? `, ${Math.round(p.excludedM)} m on excluded roads` : '';
  return `${Math.round(p.checkedM)} m checked against OpenStreetMap${missing}${excluded}. ${Math.round((100 * p.greenM) / p.length)}% in green areas. Check conditions on the ground.`;
}
const gpxOf = (a: Alternative): Gpx => ({ name: loopName(a), description: `${describe(a.profile)} ${a.turns} turns, no repeated path.`, segments: [a.points] });

export async function exportGpx() {
  const a = mode.value === 'plan' ? selected.value : null;
  const d = drawing.value;
  const profiles = drawingProfiles.value;
  const gpx = a ? gpxOf(a) : { name: d.name.trim() || 'My run', description: profiles?.length === 1 ? describe(profiles[0]) : d.description, segments: d.sections.map(pointsOf) };
  try {
    const file = new File([writeGpx(gpx)], `${gpx.name.replace(/[^\p{L}\p{N}.]+/gu, '-').replace(/^-|-$/g, '').toLowerCase()}.gpx`, { type: 'application/gpx+xml' });
    // On phones the share sheet hands the file straight to a running app.
    if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: gpx.name }); return; } catch (e) { if ((e as Error).name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(file);
    Object.assign(document.createElement('a'), { href: url, download: file.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    say(`Saved ${file.name}`);
  } catch (e) { say(messageOf(e), true); }
}

export async function openGpx(file: File, as: 'route' | 'reference') {
  try {
    const gpx = readGpx(await file.text(), file.name.replace(/\.gpx$/i, ''));
    if (as === 'route') load(gpx);
    else { reference.value = gpx; frame.value = { points: gpx.segments.flat() }; }
  } catch (e) { say(messageOf(e), true); }
}

export async function refreshAreas() { areas.value = await call('areas', null).result; }
export async function deleteArea(id: string) { areas.value = await call('deleteArea', id).result; }
export async function importArea(file: File) {
  try { areas.value = await call('importArea', { text: await file.text(), name: file.name }).result; say(`${file.name} is ready to use offline.`); } catch (e) { say(messageOf(e), true); }
}

// ---- The route on show, whichever mode it came from ----

export interface Shown { sections: Pt[][]; profiles: Profile[] | null; length: number }
export const shown = computed<Shown | null>(() => {
  if (mode.value === 'plan') { const a = selected.value; return a && { sections: [a.points], profiles: [a.profile], length: a.profile.length }; }
  const sections = drawing.value.sections.filter((s) => s.legs.length).map(pointsOf);
  return sections.length ? { sections, profiles: drawingProfiles.value, length: sections.reduce((t, s) => t + lineLength(s), 0) } : null;
});

export function pointAt(s: Shown, metresAlong: number): LL | null {
  let left = metresAlong;
  for (const points of s.sections) for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], d = dist(a, b);
    if (left <= d && d > 0) { const t = Math.max(0, left / d); return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]; }
    left -= d;
  }
  const last = s.sections.at(-1)?.at(-1);
  return last ? [last[0], last[1]] : null;
}
