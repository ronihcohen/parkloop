import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import '@fontsource-variable/sofia-sans';
import '@fontsource-variable/sofia-sans-extra-condensed';
import './app/style.css';
import * as app from './app/state.ts';
import { mapFailed, mountMap } from './app/map.ts';
import { DrawPanel, LaneDock, PlanResults, PlanSetup } from './app/panels.tsx';
import { Icon } from './app/icons.tsx';

function MapPane() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => mountMap(box.current!), []);
  const a = app.mode.value === 'draw' ? app.selectedAnchor.value : null;
  return (
    <main class="stage" aria-label="Map">
      <div ref={box} class="map" />
      {mapFailed.value && <p class="map-failed">The map needs WebGL, which this browser has turned off. Loops can still be found and exported from the panel.</p>}
      {a && (
        <div class="point-tools" role="toolbar" aria-label="Selected point">
          <button type="button" onClick={() => app.deletePoint(a.section, a.anchor)}><Icon name="trash" />Delete point</button>
          <button type="button" onClick={() => (app.selectedAnchor.value = null)} aria-label="Deselect"><Icon name="close" /></button>
        </div>
      )}
      {app.toast.value && <p class="toast" role={app.toast.value.bad ? 'alert' : 'status'} data-bad={app.toast.value.bad || undefined}>{app.toast.value.text}</p>}
      <LaneDock />
    </main>
  );
}

function FileButton({ label, accept, onFile }: { label: string; accept: string; onFile(f: File): void }) {
  return <label class="file"><input type="file" accept={accept} onChange={(e) => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) onFile(f); }} />{label}</label>;
}

function Menu({ close }: { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current!.showModal(); void app.refreshAreas(); }, []);
  const done = <A extends unknown[]>(fn: (...a: A) => unknown) => (...a: A) => { void fn(...a); dialog.current!.close(); };
  const areas = app.areas.value;
  return (
    <dialog ref={dialog} class="menu" aria-labelledby="menu-title" onClose={close} onClick={(e) => { if (e.target === dialog.current) dialog.current!.close(); }}>
      <header><h2 id="menu-title">Files and maps</h2><button type="button" class="quiet" aria-label="Close" onClick={() => dialog.current!.close()}><Icon name="close" /></button></header>
      <section>
        <FileButton label="Open a GPX to edit" accept=".gpx,application/gpx+xml" onFile={done((f: File) => app.openGpx(f, 'route'))} />
        {app.reference.value
          ? <button type="button" class="file" onClick={done(() => (app.reference.value = null))}>Hide “{app.reference.value.name}”</button>
          : <FileButton label="Show a GPX for comparison" accept=".gpx,application/gpx+xml" onFile={done((f: File) => app.openGpx(f, 'reference'))} />}
      </section>
      <section>
        <h3>Map colours</h3>
        <div class="segments">
          {(['light', 'dark'] as const).map((t) => <label key={t}><input type="radio" name="theme" checked={app.mapTheme.value === t} onChange={() => (app.mapTheme.value = t)} /><span>{t === 'light' ? 'Day' : 'Night'}</span></label>)}
        </div>
      </section>
      <section>
        <h3>Saved areas</h3>
        <p class="hint">Areas you have used are kept in this browser, so loops there can be found again without a connection.</p>
        {areas?.length ? (
          <ul class="areas">{areas.map((a) => (
            <li key={a.id}>
              <span><b><bdi>{a.id.startsWith('file:') ? a.source : app.places.value.find((p) => app.coords(p.at) === app.coords(a.center))?.label ?? app.coords(a.center)}</bdi></b><small>{app.km(a.radius, 1)} km around, {new Date(a.fetchedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</small></span>
              <button type="button" class="quiet" aria-label={`Delete the area around ${app.coords(a.center)}`} onClick={() => app.deleteArea(a.id)}><Icon name="trash" /></button>
            </li>))}</ul>
        ) : areas && <p class="hint">None yet.</p>}
        <FileButton label="Add an Overpass map file" accept=".json,application/json" onFile={(f) => void app.importArea(f)} />
      </section>
      <footer>
        {!app.home.value
          ? 'Routes are worked out in this browser. Your start is sent to OpenStreetMap’s Overpass service to download paths.'
          : app.home.value.maps.length
            ? `Routes are worked out on your ParkLoop server. It has its own maps of ${app.home.value.maps.map((m) => `${m.name} (${new Date(m.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })})`).join(', ')}. For other places it downloads paths from OpenStreetMap’s Overpass service once, then keeps them.`
            : 'Routes are worked out on your ParkLoop server. It downloads paths from OpenStreetMap’s Overpass service once per area, then keeps them.'}
        {' '}Searches go to Photon, and the map picture comes from OpenFreeMap. Map data from OpenStreetMap contributors.
      </footer>
    </dialog>
  );
}

function App() {
  const [menu, setMenu] = useState(false);
  const [tucked, setTucked] = useState(false);
  const mode = app.mode.value;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (app.mode.peek() !== 'draw' || (e.target as HTMLElement).closest?.('input[type=text], input[type=search], input[type=number], dialog')) return;
      const a = app.selectedAnchor.peek();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) app.redo(); else app.undo(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); app.redo(); }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && a) { e.preventDefault(); void app.deletePoint(a.section, a.anchor); }
      else if (e.key === 'Escape') app.selectedAnchor.value = null;
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  // A saved drawing gets its map check back when its area is still stored.
  useEffect(() => { if (mode === 'draw' && !app.drawingProfiles.peek() && app.hasDrawing.peek()) app.frame.value = { points: app.drawing.peek().sections.flatMap((s) => s.anchors) }; }, []);
  return (
    <div class="app" data-screen={mode === 'draw' ? 'draw' : app.view.value} data-tucked={tucked || undefined}>
      <div class="panel">
        <button type="button" class="grip" aria-label={tucked ? 'Show the panel' : 'Hide the panel'} aria-expanded={!tucked} onClick={() => setTucked(!tucked)}><i /></button>
        <header class="top">
          <h1><svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true"><path class="tree" d="M16 6.500a6 6 0 0 1 5.400 8.600A5 5 0 0 1 19.500 24h-7a5 5 0 0 1-1.900-8.900A6 6 0 0 1 16 6.500Z" /><path class="track" d="M16 28.500A12.500 12.500 0 1 1 27.800 12" /></svg><span>ParkLoop</span></h1>
          <button type="button" class="quiet" aria-label="Files and maps" title="Files and maps" onClick={() => setMenu(true)}><Icon name="menu" /></button>
        </header>
        <nav class="tabs" aria-label="Mode">
          {(['plan', 'draw'] as const).map((m) => <button type="button" key={m} aria-pressed={mode === m} onClick={() => { app.job.value?.cancel(); app.scrub.value = null; app.mode.value = m; }}>{m === 'plan' ? 'Find a loop' : 'Draw'}</button>)}
        </nav>
        <div class="body" key={`${mode}${app.view.value}`}>{mode === 'draw' ? <DrawPanel /> : app.view.value === 'results' ? <PlanResults /> : <PlanSetup />}</div>
      </div>
      <MapPane />
      {menu && <Menu close={() => setMenu(false)} />}
    </div>
  );
}

render(<App />, document.getElementById('app')!);

if ('serviceWorker' in navigator && import.meta.env.PROD) void navigator.serviceWorker.register('sw.js').catch(() => {});
