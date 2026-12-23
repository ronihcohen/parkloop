/** Start picker: search a place, paste coordinates, use a saved place, or click the map. */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { LL } from '../engine/types.ts';
import { validLL } from '../engine/geo.ts';
import * as app from './state.ts';
import { Icon } from './icons.tsx';

interface Hit { at: LL; name: string; detail: string }

async function lookUp(q: string, signal: AbortSignal): Promise<Hit[]> {
  const [lat, lon] = app.start.peek().at;
  // Only a rough position is sent, enough to rank nearby places first.
  const url = `https://photon.komoot.io/api/?limit=6&lang=en&lat=${lat.toFixed(1)}&lon=${lon.toFixed(1)}&q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error('Place search is not answering. Click the map to set your start.');
  const { features } = (await r.json()) as { features: { geometry: { coordinates: [number, number] }; properties: Record<string, string> }[] };
  return features.map(({ geometry: { coordinates: [x, y] }, properties: p }) => ({
    at: [y, x], name: p.name ?? [p.street, p.housenumber].filter(Boolean).join(' '),
    detail: [...new Set([p.name && p.street, p.district, p.city, p.country].filter((v) => v && v !== p.name))].join(', '),
  }));
}

export function parseCoords(q: string): LL | null {
  const m = q.trim().match(/^(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)$/);
  return m && validLL(+m[1], +m[2]) ? [+m[1], +m[2]] : null;
}

export function StartPicker() {
  const { at, label } = app.start.value;
  const [text, setText] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [active, setActive] = useState(-1);
  const [note, setNote] = useState('');
  const [naming, setNaming] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setActive(-1); setNote('');
    const q = text.trim();
    if (q.length < 3 || parseCoords(q)) { setHits(null); return; }
    const abort = new AbortController();
    const timer = setTimeout(() => lookUp(q, abort.signal).then((found) => { setHits(found); if (!found.length) setNote('Nothing found by that name.'); })
      .catch((e) => { if (!abort.signal.aborted) { setHits(null); setNote(e instanceof TypeError ? 'Place search needs a connection. You can still click the map.' : e.message); } }), 300);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [text]);

  const choose = (p: LL, name: string) => { app.setStart(p, name); app.frame.value = { points: [p] }; setText(''); setHits(null); field.current?.blur(); };
  const submit = (e: Event) => {
    e.preventDefault();
    const c = parseCoords(text);
    if (c) choose(c, ''); else if (hits?.length) { const h = hits[Math.max(0, active)]; choose(h.at, h.name); }
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { setText(''); setHits(null); }
    if (!hits?.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length);
  };
  const locate = () => {
    if (!navigator.geolocation) { setNote('This browser cannot share your location.'); return; }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords: c }) => { setLocating(false); choose([c.latitude, c.longitude], 'my location'); },
      (e) => { setLocating(false); setNote(e.code === 1 ? 'Location is blocked for this site. Allow it in the browser, or click the map.' : 'Your location could not be found. Click the map instead.'); },
      { enableHighAccuracy: true, timeout: 12_000 },
    );
  };
  const known = app.savedPlace.value;
  const chips = [...app.places.value.map((p) => ({ ...p, pinned: true })), ...app.recents.value.map((p) => ({ ...p, pinned: false }))].filter((p) => p.at.join() !== at.join());

  return (
    <section class="field" aria-labelledby="start-title">
      <h2 id="start-title">Start</h2>
      <div class="start-now">
        <Icon name="pin" />
        <span class="start-name"><bdi>{label ? label[0].toUpperCase() + label.slice(1) : app.coords(at)}</bdi>{label && <small>{app.coords(at)}</small>}</span>
        {known
          ? <button type="button" class="quiet" onClick={() => app.removePlace(known)} aria-label={`Remove ${known.label} from saved places`} title="Remove from saved places"><Icon name="starred" /></button>
          : <button type="button" class="quiet" onClick={() => setNaming(naming === null ? label.replace(/^near /, '') : null)} aria-expanded={naming !== null} aria-label="Save this place" title="Save this place"><Icon name="star" /></button>}
      </div>
      {naming !== null && !known && (
        <form class="row" onSubmit={(e) => { e.preventDefault(); if (naming.trim()) { app.savePlace(naming.trim()); setNaming(null); } }}>
          <input id="place-name" type="text" value={naming} maxLength={40} placeholder="Name, such as Home" aria-label="Name for this place" ref={(el) => { if (el && document.activeElement !== el && !el.dataset.seen) { el.dataset.seen = '1'; el.select(); } }} onInput={(e) => setNaming(e.currentTarget.value)} />
          <button type="submit" class="solid">Save place</button>
        </form>
      )}
      <form class="search" role="search" onSubmit={submit}>
        <Icon name="search" />
        <input ref={field} id="start-search" type="text" inputMode="search" enterKeyHint="search" autocomplete="off" value={text} placeholder="Search a place or paste coordinates" aria-label="Search for a start" role="combobox" aria-expanded={!!hits?.length} aria-controls="start-hits" aria-activedescendant={active >= 0 ? `hit-${active}` : undefined}
          onInput={(e) => setText(e.currentTarget.value)} onKeyDown={key} />
        <button type="button" class="quiet" onClick={locate} aria-label="Use my location" title="Use my location" data-busy={locating || undefined}><Icon name="locate" /></button>
        {!!hits?.length && (
          <ul id="start-hits" role="listbox" aria-label="Places">
            {hits.map((h, i) => (
              <li key={i} id={`hit-${i}`} role="option" aria-selected={i === active} onPointerDown={(e) => { e.preventDefault(); choose(h.at, h.name); }}>
                <bdi>{h.name}</bdi><small><bdi>{h.detail}</bdi></small>
              </li>
            ))}
          </ul>
        )}
      </form>
      {note && <p class="hint" role="status">{note}</p>}
      {chips.length > 0 && (
        <div class="chips">
          {chips.map((p) => <button type="button" key={p.at.join()} class={p.pinned ? 'chip pinned' : 'chip'} onClick={() => choose(p.at, p.label)}>{p.pinned && <Icon name="starred" />}<bdi>{p.label || app.coords(p.at)}</bdi></button>)}
        </div>
      )}
    </section>
  );
}
