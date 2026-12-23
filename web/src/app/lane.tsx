/**
 * The loop unrolled into a straight lane. Tall green stretches are inside
 * parks, low grey ones are streets, and the line underneath is broken where
 * the map has no sidewalk information. Point at it to find the spot on the map.
 */
import { useMemo, useRef } from 'preact/hooks';
import type { LL, Profile, Pt } from '../engine/types.ts';
import { Status } from '../engine/types.ts';
import { Plane } from '../engine/geo.ts';
import { km, scrub } from './state.ts';

interface Stretch<T> { from: number; to: number; value: T }

/** Merges neighbouring edges that share a value into single stretches. */
export function stretches<T>(profiles: Profile[], value: (p: Profile, i: number) => T): Stretch<T>[] {
  const list: Stretch<T>[] = [];
  let at = 0;
  for (const p of profiles) for (let i = 0; i < p.len.length; i++) {
    if (!p.len[i]) continue;
    const v = value(p, i), last = list.at(-1);
    if (last && last.value === v) last.to += p.len[i]; else list.push({ from: at, to: at + p.len[i], value: v });
    at += p.len[i];
  }
  return list;
}

export function Bands({ profiles }: { profiles: Profile[] }) {
  const { places, evidence, length } = useMemo(() => ({
    places: stretches(profiles, (p, i) => p.green[i] >= 0.5),
    evidence: stretches(profiles, (p, i) => (p.status[i] === Status.Unmatched ? Status.Unverified : p.status[i])),
    length: profiles.reduce((t, p) => t + p.length, 0),
  }), [profiles]);
  const x = (m: number) => (1000 * m) / length;
  return (
    <svg class="bands" viewBox="0 0 1000 40" preserveAspectRatio="none" aria-hidden="true">
      {places.map((s) => <rect key={s.from} class={s.value ? 'in-park' : 'on-street'} x={x(s.from)} width={x(s.to - s.from)} y={s.value ? 0 : 17} height={s.value ? 32 : 15} />)}
      {evidence.map((s) => <line key={s.from} class={['checked', 'unverified', 'excluded'][s.value]} x1={x(s.from)} x2={x(s.to)} y1={38} y2={38} vector-effect="non-scaling-stroke" />)}
    </svg>
  );
}

function factsAt(profiles: Profile[], at: number) {
  let left = at;
  for (const p of profiles) for (let i = 0; i < p.len.length; i++) {
    if (left <= p.len[i]) return { green: p.green[i] >= 0.5, name: p.names[p.name[i]], reason: p.reasons[i] };
    left -= p.len[i];
  }
  return null;
}

export function Lane({ profiles }: { profiles: Profile[] }) {
  const box = useRef<HTMLDivElement>(null);
  const length = profiles.reduce((t, p) => t + p.length, 0);
  const at = scrub.value === null ? null : Math.min(length, Math.max(0, scrub.value));
  const facts = at === null ? null : factsAt(profiles, at);
  const move = (e: PointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    scrub.value = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * length;
  };
  const key = (e: KeyboardEvent) => {
    const step = { ArrowRight: 100, ArrowLeft: -100, PageUp: 1000, PageDown: -1000 }[e.key];
    if (step) scrub.value = Math.max(0, Math.min(length, (at ?? 0) + step));
    else if (e.key === 'Home') scrub.value = 0;
    else if (e.key === 'End') scrub.value = length;
    else return;
    e.preventDefault();
  };
  const every = length > 22_000 ? 5 : length > 11_000 ? 2 : 1;
  const ticks = [];
  for (let k = every; k * 1000 < length * 0.965; k += every) ticks.push(k);
  const text = facts && at !== null ? `${km(at)} km, ${facts.green ? 'in a park' : 'on streets'}${facts.name ? `, ${facts.name}` : ''}` : '';
  return (
    <div class="lane">
      <div ref={box} class="lane-track" role="slider" tabIndex={0} aria-label="Position along the route" aria-valuemin={0} aria-valuemax={Math.round(length)} aria-valuenow={Math.round(at ?? 0)} aria-valuetext={text || 'Start'}
        onPointerMove={move} onPointerDown={move} onPointerLeave={() => (scrub.value = null)} onBlur={() => (scrub.value = null)} onKeyDown={key}>
        <Bands profiles={profiles} />
        {at !== null && <i class="cursor" style={{ left: `${(100 * at) / length}%` }} />}
      </div>
      <div class="lane-scale" aria-hidden="true">
        <span style={{ left: 0 }}>0</span>
        {ticks.map((k) => <span key={k} style={{ left: `${(100_000 * k) / length}%` }}>{k}</span>)}
        <span class="end">{km(length, 1)} km</span>
      </div>
      <p class="lane-note" aria-live="off">
        {facts && at !== null
          ? <><b>{km(at)} km</b> {facts.green ? 'In a park' : 'On streets'}{facts.name && <> · <bdi>{facts.name}</bdi></>}{facts.reason && <em> · {facts.reason}</em>}</>
          : <Legend profiles={profiles} />}
      </p>
    </div>
  );
}

function Legend({ profiles }: { profiles: Profile[] }) {
  const missing = profiles.some((p) => p.unverifiedM > 0), excluded = profiles.some((p) => p.excludedM > 0);
  return (
    <span class="legend">
      <span><i class="k in-park" />Park</span>
      <span><i class="k on-street" />Street</span>
      <span><i class="k checked" />Checked</span>
      {missing && <span><i class="k unverified" />No sidewalk info</span>}
      {excluded && <span><i class="k excluded" />Not for walking</span>}
    </span>
  );
}

/** The loop's own outline, with its park stretches picked out. */
export function Outline({ points, profile }: { points: (LL | Pt)[]; profile: Profile }) {
  const { all, green, start } = useMemo(() => {
    const plane = new Plane([points[0][0], points[0][1]]);
    const xs = points.map((p) => plane.x(p[1])), ys = points.map((p) => -plane.y(p[0]));
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const k = 84 / Math.max(x1 - x0, y1 - y0, 1), ox = 50 - (k * (x0 + x1)) / 2, oy = 50 - (k * (y0 + y1)) / 2;
    const at = (i: number) => `${(xs[i] * k + ox).toFixed(1)} ${(ys[i] * k + oy).toFixed(1)}`;
    let greenPath = '', open = false;
    profile.green.forEach((g, i) => {
      if (g < 0.5) { open = false; return; }
      greenPath += `${open ? '' : `M${at(i)}`}L${at(i + 1)}`;
      open = true;
    });
    return { all: `M${points.map((_, i) => at(i)).join('L')}`, green: greenPath, start: at(0).split(' ') };
  }, [points, profile]);
  return (
    <svg class="outline" viewBox="0 0 100 100" aria-hidden="true">
      <path d={all} />
      <path class="in-park" d={green} />
      <circle cx={start[0]} cy={start[1]} r="5.5" />
    </svg>
  );
}
