import type { Alternative, Preference, Profile } from '../engine/types.ts';
import { dist } from '../engine/geo.ts';
import { MAX_KM, MIN_KM } from '../engine/generate.ts';
import { isClosed } from './draw.ts';
import { Icon } from './icons.tsx';
import { Bands, Lane, Outline } from './lane.tsx';
import { StartPicker } from './search.tsx';
import * as app from './state.ts';

const PREFERENCES: { id: Preference; label: string; about: string }[] = [
  { id: 'park', label: 'Mostly parks', about: 'As much green as possible, with short street links where needed.' },
  { id: 'strict', label: 'Only parks', about: 'Never leaves mapped green areas. The start must be inside one.' },
  { id: 'any', label: 'Anywhere', about: 'Any walkable paths and streets, green or not.' },
];
const PRESETS: [number, string][] = [[3, '3K'], [5, '5K'], [10, '10K'], [21.1, 'Half'], [MAX_KM, 'Full']];
/** The slider moves in half kilometres; its far end is the full marathon. */
const SLIDER_MAX = Math.floor(MAX_KM);

export function PlanSetup() {
  const km = app.targetKm.value, busy = app.job.value, error = app.planError.value;
  const pick = (v: number) => { if (Number.isFinite(v)) app.targetKm.value = Math.min(MAX_KM, Math.max(MIN_KM, Math.round(v * 10) / 10)); };
  return (
    <>
      <StartPicker />
      <section class="field" aria-labelledby="distance-title">
        <h2 id="distance-title">Distance</h2>
        <label class="big">
          {/* The hidden copy sets the width, so every browser fits the digits exactly. */}
          <span class="fit"><span aria-hidden="true">{km}</span>
            <input id="km" type="text" inputMode="decimal" autocomplete="off" value={km} aria-label={`Distance in kilometres, ${MIN_KM} to ${MAX_KM}`} onFocus={(e) => e.currentTarget.select()}
              onInput={(e) => (e.currentTarget.previousElementSibling!.textContent = e.currentTarget.value || '0')}
              onChange={(e) => { pick(parseFloat(e.currentTarget.value.replace(',', '.'))); e.currentTarget.value = e.currentTarget.previousElementSibling!.textContent = String(app.targetKm.value); }}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
          </span>
          <span class="unit">km</span>
        </label>
        <input class="slider" type="range" min={MIN_KM} max={SLIDER_MAX} step={0.5} value={Math.min(km, SLIDER_MAX)} aria-label="Distance slider" aria-valuetext={`${km} km`} style={{ '--at': `${((Math.min(km, SLIDER_MAX) - MIN_KM) / (SLIDER_MAX - MIN_KM)) * 100}%` }} onInput={(e) => { const v = e.currentTarget.valueAsNumber; pick(v >= SLIDER_MAX ? MAX_KM : v); }} />
        <div class="presets">{PRESETS.map(([v, label]) => <button type="button" key={v} class="chip" aria-pressed={km === v} onClick={() => pick(v)}>{label}</button>)}</div>
      </section>
      <fieldset class="field">
        <legend>Route</legend>
        <div class="segments">
          {PREFERENCES.map((p) => <label key={p.id}><input type="radio" name="preference" value={p.id} checked={app.preference.value === p.id} onChange={() => (app.preference.value = p.id)} /><span>{p.label}</span></label>)}
        </div>
        <p class="hint">{PREFERENCES.find((p) => p.id === app.preference.value)!.about}</p>
      </fieldset>
      {error && (
        <div class="problem" role="alert">
          <p>{error.message}</p>
          {error.suggest && <button type="button" class="line" onClick={() => { const p = error.suggest!; app.setStart(p, app.start.value.label); app.frame.value = { points: [p] }; void app.findLoops(); }}>Move the start {app.metres(dist(app.start.value.at, error.suggest))} and try again</button>}
        </div>
      )}
      {busy?.kind === 'plan'
        ? <Working />
        : <button type="button" class="primary" onClick={() => app.findLoops()}>Find loops</button>}
    </>
  );
}

export function Working() {
  const busy = app.job.value;
  if (!busy) return null;
  return (
    <div class="working" role="status">
      <span class="runner" aria-hidden="true" /><span>{busy.message}…</span>
      <button type="button" class="line" onClick={busy.cancel}>Stop</button>
    </div>
  );
}

const percent = (p: Profile) => Math.round((100 * p.greenM) / p.length);

function LoopCard({ a }: { a: Alternative }) {
  const p = a.profile, on = app.selectedId.value === a.id;
  return (
    <label class="loop" data-on={on || undefined}>
      <input type="radio" name="loop" checked={on} onChange={() => (app.selectedId.value = a.id)} />
      <Outline points={a.points} profile={p} />
      <span class="loop-text">
        <span class="loop-km">{app.km(p.length)}<small> km</small></span>
        <span class="loop-green">{percent(p)}% in parks</span>
        <span class="loop-more">{a.turns} turns, {p.unverifiedM ? `${app.metres(p.unverifiedM)} lack sidewalk info` : 'all checked on the map'}</span>
      </span>
      <Bands profiles={[p]} />
    </label>
  );
}

export function PlanResults() {
  const list = app.alternatives.value, a = app.selected.value, busy = app.job.value;
  return (
    <>
      <button type="button" class="summary" onClick={() => { app.job.value?.cancel(); app.backToSetup(); }}>
        <Icon name="back" />
        <span><b>{app.targetKm.value} km</b> {PREFERENCES.find((p) => p.id === app.preference.value)!.label.toLowerCase()}, <bdi>{app.start.value.label || app.coords(app.start.value.at)}</bdi></span>
      </button>
      <fieldset class="loops">
        <legend class="sr">Loops found</legend>
        {list.map((x) => <LoopCard key={x.id} a={x} />)}
        {busy?.kind === 'plan' && <Working />}
        {!busy && list.length < 3 && <p class="hint">{list.length === 1 ? 'Only one loop' : 'Only two loops'} here differ enough to be worth choosing between.</p>}
      </fieldset>
      {a && (
        <>
          <div class="actions">
            <button type="button" class="primary" onClick={app.exportGpx}><Icon name="download" />Export GPX</button>
            <button type="button" class="line" onClick={() => app.editLoop(a)}><Icon name="edit" />Edit</button>
          </div>
          <RoadCheck profiles={[a.profile]} sections={[a.points]} />
          {a.startOffsetM > 15 && <p class="hint">The loop starts {Math.round(a.startOffsetM)} m from your pin, at the nearest usable path.</p>}
        </>
      )}
    </>
  );
}

/** Totals from the map check, and each doubtful stretch with a link to it. */
export function RoadCheck({ profiles, sections }: { profiles: Profile[]; sections: app.Shown['sections'] }) {
  const sum = (k: 'checkedM' | 'unverifiedM' | 'excludedM') => profiles.reduce((t, p) => t + p[k], 0);
  const spots = new Map<string, { m: number; points: app.Shown['sections'][number]; bad: boolean }>();
  profiles.forEach((p, s) => p.status.forEach((status, i) => {
    if (!status || !p.len[i]) return;
    const reason = p.reasons[i], key = `${p.names[p.name[i]] ?? 'Unnamed street'}|${reason}`;
    const spot = spots.get(key) ?? spots.set(key, { m: 0, points: [], bad: status === 2 }).get(key)!;
    spot.m += p.len[i];
    spot.points.push(sections[s][i], sections[s][i + 1]);
  }));
  const list = [...spots].sort((x, y) => Number(y[1].bad) - Number(x[1].bad) || y[1].m - x[1].m);
  return (
    <details class="check">
      <summary><Icon name="chevron" />{list.length ? `Look at ${list.length === 1 ? 'one stretch' : `${list.length} stretches`} before you run` : 'Every stretch is checked on the map'}</summary>
      <dl>
        <div><dt>Footpaths and sidewalks</dt><dd>{app.metres(sum('checkedM'))}</dd></div>
        <div><dt>No sidewalk information</dt><dd>{app.metres(sum('unverifiedM'))}</dd></div>
        {sum('excludedM') > 0 && <div class="bad"><dt>Not for walking</dt><dd>{app.metres(sum('excludedM'))}</dd></div>}
      </dl>
      {list.length > 0 && <ul>{list.slice(0, 12).map(([key, s]) => {
        const [name, reason] = key.split('|');
        return <li key={key}><button type="button" class={s.bad ? 'spot bad' : 'spot'} onClick={() => (app.frame.value = { points: s.points })}><span><bdi>{name}</bdi><small>{reason}</small></span><b>{app.metres(s.m)}</b></button></li>;
      })}</ul>}
      <p class="hint">Based on OpenStreetMap tags, which can be missing or out of date. Closures, lighting and crossings are not covered.</p>
    </details>
  );
}

const SNAPPING = [
  { id: 'walk', label: 'Paths', about: 'Follows the shortest walkable way between points.' },
  { id: 'verified', label: 'Checked only', about: 'Only footpaths and streets with a mapped sidewalk.' },
  { id: 'straight', label: 'Straight', about: 'Straight lines, ignoring paths.' },
] as const;

export function DrawPanel() {
  const d = app.drawing.value, s = app.shown.value, last = d.sections.at(-1), busy = app.job.value?.kind === 'draw';
  const profiles = app.drawingProfiles.value;
  const canClose = !!last && last.anchors.length > 2 && !isClosed(last);
  return (
    <>
      <section class="field drawn">
        <label class="title"><span class="sr">Route name</span><input id="route-name" type="text" value={d.name} maxLength={80} onChange={(e) => (app.drawing.value = { ...app.drawing.peek(), name: e.currentTarget.value.trim() || 'My run' })} /></label>
        <p class="total">{app.km(s?.length ?? 0)}<small> km</small></p>
        {!s && <p class="hint">{last?.anchors.length ? 'Now click the next point.' : 'Click the map to place your first point.'}</p>}
      </section>
      <fieldset class="field">
        <legend>New points follow</legend>
        <div class="segments">
          {SNAPPING.map((o) => <label key={o.id}><input type="radio" name="snapping" checked={app.snapping.value === o.id} onChange={() => (app.snapping.value = o.id)} /><span>{o.label}</span></label>)}
        </div>
        <p class="hint">{SNAPPING.find((o) => o.id === app.snapping.value)!.about}</p>
      </fieldset>
      <div class="tools">
        <button type="button" class="line" disabled={!app.canUndo.value || busy} onClick={app.undo}><Icon name="undo" />Undo</button>
        <button type="button" class="line" disabled={!app.canRedo.value || busy} onClick={app.redo}><Icon name="redo" />Redo</button>
        <button type="button" class="line" disabled={!canClose || busy} onClick={app.closeLoop}><Icon name="loop" />Close loop</button>
        <button type="button" class="line" disabled={!s || busy} onClick={app.reverseDrawing}><Icon name="flip" />Reverse</button>
        <button type="button" class="line" disabled={!last || busy} onClick={app.clearDrawing}><Icon name="trash" />Clear</button>
      </div>
      {busy && <Working />}
      {s && <div class="actions"><button type="button" class="primary" onClick={app.exportGpx}><Icon name="download" />Export GPX</button></div>}
      {s && (profiles && profiles.length === s.sections.length
        ? <RoadCheck profiles={profiles} sections={s.sections} />
        : !busy && <button type="button" class="line wide" onClick={app.checkDrawing}>Check roads and sidewalks</button>)}
      <p class="hint">Drag a point or the line to reshape it. Tap a point to select and delete it.</p>
    </>
  );
}

export function LaneDock() {
  const s = app.shown.value;
  if (!s) return null;
  const profiles = s.profiles?.length === s.sections.length ? s.profiles : null;
  return profiles ? <aside class="dock" aria-label="Route from start to finish"><Lane profiles={profiles} /></aside> : null;
}
