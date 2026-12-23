import type * as GeoJSON from 'geojson';
import maplibregl, { type GeoJSONSource, type MapMouseEvent, type MapTouchEvent, type PointLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { batch, effect, signal } from '@preact/signals';
import type { LL, Pt } from '../engine/types.ts';
import { Status } from '../engine/types.ts';
import { dist, Plane, pointSegment } from '../engine/geo.ts';
import { baseStyle, palettes, type Theme } from './mapstyle.ts';
import { isClosed, nearestLeg } from './draw.ts';
import * as app from './state.ts';

type Feature = GeoJSON.Feature<GeoJSON.LineString | GeoJSON.Point>;
const lngLat = (p: LL | Pt): [number, number] => [p[1], p[0]];
const line = (points: readonly (LL | Pt)[], properties = {}): Feature => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates: points.map(lngLat) } });
const dot = (p: LL | Pt, properties = {}): Feature => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: lngLat(p) } });
const calm = matchMedia('(prefers-reduced-motion: reduce)');

const SOURCES = ['reference', 'ghosts', 'others', 'route', 'gaps', 'marks', 'pending', 'anchors', 'scrub'] as const;
type SourceName = (typeof SOURCES)[number];
export const mapFailed = signal(false);

/** A chevron drawn at 2x, pointing along the line. */
function chevron(color: string): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = 28;
  const x = c.getContext('2d')!;
  x.strokeStyle = color; x.lineWidth = 5; x.lineCap = x.lineJoin = 'round';
  x.beginPath(); x.moveTo(10, 6); x.lineTo(18, 14); x.lineTo(10, 22); x.stroke();
  return x.getImageData(0, 0, 28, 28);
}

export function mountMap(container: HTMLElement): () => void {
  if (maplibregl.getRTLTextPluginStatus() === 'unavailable') void maplibregl.setRTLTextPlugin(new URL('rtl-text.js', document.baseURI).href, true).catch(() => {});
  let map: maplibregl.Map;
  const from = app.start.peek().at;
  try {
    map = new maplibregl.Map({
      container, style: baseStyle(app.mapTheme.peek()), center: lngLat(from), zoom: 14,
      attributionControl: false, dragRotate: false, pitchWithRotate: false, touchPitch: false, maxPitch: 0, fadeDuration: calm.matches ? 0 : 250,
    });
  } catch { mapFailed.value = true; return () => {}; }
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.AttributionControl({ compact: false }), 'bottom-right');
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: true, positionOptions: { enableHighAccuracy: true } }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 90 }), 'bottom-right');
  if (import.meta.env.DEV) Object.assign(window, { map });

  // ---- Layers ----

  const data = new Map<SourceName, Feature[]>();
  const put = (name: SourceName, features: Feature[]) => {
    data.set(name, features);
    (map.getSource(name) as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
  };

  function addLayers(theme: Theme) {
    const c = palettes[theme];
    if (map.hasImage('chevron')) map.removeImage('chevron');
    map.addImage('chevron', chevron(c.routeCase), { pixelRatio: 2 });
    for (const name of SOURCES) if (!map.getSource(name)) map.addSource(name, { type: 'geojson', data: { type: 'FeatureCollection', features: data.get(name) ?? [] } });
    const round = { 'line-cap': 'round', 'line-join': 'round' } as const;
    const width = (w: number) => ['interpolate', ['linear'], ['zoom'], 11, w * 0.6, 15, w] as unknown as number;
    map.addLayer({ id: 'reference', type: 'line', source: 'reference', layout: round, paint: { 'line-color': c.reference, 'line-width': width(4), 'line-opacity': 0.85 } });
    map.addLayer({ id: 'others-case', type: 'line', source: 'others', layout: round, paint: { 'line-color': c.routeCase, 'line-width': width(6) } });
    map.addLayer({ id: 'others', type: 'line', source: 'others', layout: round, paint: { 'line-color': c.alt, 'line-width': width(3), 'line-opacity': 0.75 } });
    map.addLayer({ id: 'ghosts', type: 'line', source: 'ghosts', layout: round, paint: { 'line-color': c.route, 'line-width': ['interpolate', ['linear'], ['get', 'fresh'], 0, 1, 1, 3.5], 'line-opacity': ['interpolate', ['linear'], ['get', 'fresh'], 0, 0.12, 1, 0.7] } });
    map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: round, paint: { 'line-color': c.routeCase, 'line-width': width(9.5) } });
    map.addLayer({ id: 'route', type: 'line', source: 'route', layout: round, paint: { 'line-color': c.route, 'line-width': width(6) } });
    // Stretches the map cannot vouch for show as a broken line.
    map.addLayer({ id: 'gaps', type: 'line', source: 'gaps', paint: { 'line-color': c.routeCase, 'line-width': width(2.6), 'line-dasharray': [1.6, 1.6] } });
    map.addLayer({ id: 'arrows', type: 'symbol', source: 'route', layout: { 'symbol-placement': 'line', 'symbol-spacing': 90, 'icon-image': 'chevron', 'icon-size': 0.72, 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
    map.addLayer({ id: 'pending', type: 'line', source: 'pending', layout: round, paint: { 'line-color': c.route, 'line-width': 2.5, 'line-dasharray': [1, 2], 'line-opacity': 0.8 } });
    map.addLayer({ id: 'marks', type: 'symbol', source: 'marks', minzoom: 11.5, layout: { 'text-field': ['get', 'km'], 'text-font': ['Noto Sans Bold'], 'text-size': 13, 'text-offset': [0, -1.05], 'text-padding': 4 }, paint: { 'text-color': c.route, 'text-halo-color': c.halo, 'text-halo-width': 2.2 } });
    map.addLayer({ id: 'anchors', type: 'circle', source: 'anchors', paint: { 'circle-radius': ['case', ['get', 'on'], 9, 6], 'circle-color': ['case', ['any', ['get', 'on'], ['get', 'first']], c.route, theme === 'light' ? '#ffffff' : c.land], 'circle-stroke-color': ['case', ['any', ['get', 'on'], ['get', 'first']], theme === 'light' ? '#ffffff' : c.land, c.route], 'circle-stroke-width': 3 } });
    map.addLayer({ id: 'scrub', type: 'circle', source: 'scrub', paint: { 'circle-radius': 8, 'circle-color': theme === 'light' ? '#12402f' : '#ffffff', 'circle-stroke-color': theme === 'light' ? '#ffffff' : '#12402f', 'circle-stroke-width': 3 } });
  }
  const disposers: (() => void)[] = [];
  const watch = (fn: () => void) => disposers.push(effect(fn));

  let theme = app.mapTheme.peek();
  map.on('style.load', () => addLayers(theme));
  watch(() => {
    const next = app.mapTheme.value;
    container.dataset.theme = next;
    if (next !== theme) { theme = next; map.setStyle(baseStyle(next), { diff: false }); }
  });

  // ---- What the map shows ----

  watch(() => put('reference', (app.reference.value?.segments ?? []).filter((s) => s.length > 1).map((s) => line(s))));
  watch(() => { const g = app.ghosts.value; put('ghosts', g.map((points, i) => line(points, { fresh: (i + 1) / g.length }))); });
  watch(() => put('others', app.mode.value === 'plan' ? app.alternatives.value.filter((a) => a.id !== app.selectedId.value).map((a) => line(a.points, { id: a.id })) : []));
  watch(() => put('pending', app.pendingLine.value ? [line(app.pendingLine.value)] : []));
  watch(() => {
    const s = app.shown.value;
    put('route', s?.sections.map((p) => line(p)) ?? []);
    const gaps: Feature[] = [], marks: Feature[] = [];
    s?.sections.forEach((points, i) => {
      const status = s.profiles?.[i]?.status;
      for (let a = 0; status && a < status.length;) {
        let b = a;
        while (b < status.length && (status[b] === Status.Checked) === (status[a] === Status.Checked)) b++;
        if (status[a] !== Status.Checked) gaps.push(line(points.slice(a, b + 1)));
        a = b;
      }
    });
    if (s) for (let k = 1000; k < s.length - 150; k += 1000) { const p = app.pointAt(s, k); if (p) marks.push(dot(p, { km: String(k / 1000) })); }
    put('gaps', gaps);
    put('marks', marks);
  });
  watch(() => {
    const at = app.scrub.value, s = app.shown.value, p = s && at !== null ? app.pointAt(s, at) : null;
    put('scrub', p ? [dot(p)] : []);
  });
  watch(() => {
    if (app.mode.value !== 'draw') return put('anchors', []);
    const on = app.selectedAnchor.value;
    put('anchors', app.drawing.value.sections.flatMap((s, section) => (isClosed(s) ? s.anchors.slice(0, -1) : s.anchors)
      .map((p, anchor) => dot(p, { section, anchor, first: section + anchor === 0, on: on?.section === section && on.anchor === anchor }))));
  });

  const pin = document.createElement('div');
  pin.className = 'pin';
  pin.innerHTML = '<svg viewBox="0 0 36 46" width="36" height="46" aria-hidden="true"><path d="M18 44.5C18 44.5 33 29 33 17A15 15 0 0 0 3 17C3 29 18 44.5 18 44.5Z"/><circle cx="18" cy="17" r="6"/></svg>';
  const marker = new maplibregl.Marker({ element: pin, anchor: 'bottom', draggable: true });
  marker.on('dragend', () => { const { lat, lng } = marker.getLngLat(); app.setStart([lat, lng], nameNear([lat, lng])); });
  watch(() => {
    const { at, label } = app.start.value;
    if (app.mode.value !== 'plan') { marker.remove(); return; }
    marker.setLngLat(lngLat(at)).addTo(map);
    // MapLibre labels every marker the same way, so name it after adding.
    pin.setAttribute('aria-label', `Start: ${label || app.coords(at)}. Drag to move it.`);
  });

  watch(() => {
    const f = app.frame.value;
    if (!f?.points.length) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const p of f.points) bounds.extend(lngLat(p));
    const wide = container.clientWidth > 760;
    // Wait for the panel and the lane to take their new size.
    requestAnimationFrame(() => {
      map.resize();
      map.fitBounds(bounds, { padding: wide ? { top: 60, left: 60, right: 70, bottom: 60 } : 36, maxZoom: 16, duration: calm.matches ? 0 : 900 });
    });
  });

  /** Closest named street or park already on the map, so no place lookup is sent anywhere. */
  function nameNear(p: LL): string {
    const plane = new Plane(p);
    let best = 140, name = '';
    for (const layer of ['transportation_name', 'poi'] as const) {
      for (const f of map.querySourceFeatures('osm', { sourceLayer: layer, filter: layer === 'poi' ? ['==', ['get', 'class'], 'park'] : undefined })) {
        const label = f.properties['name:en'] ?? f.properties['name:latin'] ?? f.properties.name;
        if (!label) continue;
        const parts = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : f.geometry.type === 'Point' ? [[f.geometry.coordinates, f.geometry.coordinates]] : [];
        for (const part of parts) for (let i = 1; i < part.length; i++) {
          const [d] = pointSegment(0, 0, plane.x(part[i - 1][0]), plane.y(part[i - 1][1]), plane.x(part[i][0]), plane.y(part[i][1]));
          if (d < best) { best = d; name = label; }
        }
      }
    }
    return name && `near ${name}`;
  }
  const nameStart = () => { const s = app.start.peek(); if (!s.label) { const label = nameNear(s.at); if (label) app.start.value = { ...s, label }; } };
  map.once('idle', nameStart);

  // ---- Pointing at things ----

  const box = (p: { x: number; y: number }, r: number): [PointLike, PointLike] => [[p.x - r, p.y - r], [p.x + r, p.y + r]];
  const hit = (p: { x: number; y: number }, layer: string, r: number) => (map.getLayer(layer) ? map.queryRenderedFeatures(box(p, r), { layers: [layer] })[0] : undefined);
  const ll = (e: { lngLat: maplibregl.LngLat }): LL => [e.lngLat.lat, e.lngLat.wrap().lng];
  const canvas = map.getCanvas();

  let drag: { kind: 'anchor' | 'line'; section: number; index: number; moved: boolean; from: { x: number; y: number } } | null = null;
  let swallow = false, touched = 0;
  /** Browsers replay a tap as mouse events; those must not count twice. */
  const replayed = (e: MapMouseEvent | MapTouchEvent) => { if ('points' in e) { touched = Date.now(); return false; } return Date.now() - touched < 800; };

  const grab = (e: MapMouseEvent | MapTouchEvent) => {
    if (replayed(e)) return;
    swallow = false;
    if (app.mode.value !== 'draw') return;
    if ('button' in e.originalEvent && e.originalEvent.button !== 0) return;
    if ('points' in e && e.points.length > 1) { drag = null; return; }
    const reach = 'points' in e ? 18 : 9, anchor = hit(e.point, 'anchors', reach);
    if (anchor) drag = { kind: 'anchor', section: anchor.properties.section, index: anchor.properties.anchor, moved: false, from: e.point };
    else if (hit(e.point, 'route-case', 'points' in e ? 8 : 3)) {
      const near = nearestLeg(app.drawing.value.sections, ll(e));
      if (near) drag = { kind: 'line', section: near.section, index: near.leg, moved: false, from: e.point };
    }
    if (drag) e.preventDefault(); // keeps the map still
  };
  const pull = (e: MapMouseEvent | MapTouchEvent) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.point.x - drag.from.x, e.point.y - drag.from.y) < 4) return;
    drag.moved = true;
    app.scrub.value = null;
    canvas.style.cursor = 'grabbing';
    const s = app.drawing.value.sections[drag.section], i = drag.index, last = s.anchors.length - 1;
    const before = drag.kind === 'line' ? s.anchors[i] : i > 0 ? s.anchors[i - 1] : isClosed(s) ? s.anchors[last - 1] : null;
    const after = i < last ? s.anchors[i + 1] : null;
    app.pendingLine.value = [before, ll(e) as Pt, after].filter((p) => p !== null);
  };
  const drop = (e: MapMouseEvent | MapTouchEvent) => {
    if (replayed(e) || !drag) return;
    const d = drag;
    drag = null;
    canvas.style.cursor = '';
    if (!d.moved) {
      // A tap on a point selects it; a tap on the line adds one there.
      if (d.kind === 'anchor') { swallow = true; const on = app.selectedAnchor.value; app.selectedAnchor.value = on?.section === d.section && on.anchor === d.index ? null : { section: d.section, anchor: d.index }; }
      return;
    }
    swallow = true;
    if (d.kind === 'anchor') void app.movePoint(d.section, d.index, ll(e)); else void app.insertPoint(d.section, d.index, ll(e));
  };
  map.on('mousedown', grab); map.on('touchstart', grab);
  map.on('mousemove', pull); map.on('touchmove', pull);
  map.on('mouseup', drop); map.on('touchend', drop);
  // Releasing outside the map abandons the drag.
  const abandon = () => { if (drag) { drag = null; app.pendingLine.value = null; canvas.style.cursor = ''; } };
  window.addEventListener('mouseup', abandon);
  disposers.push(() => window.removeEventListener('mouseup', abandon));

  map.on('contextmenu', (e) => {
    const a = app.mode.value === 'draw' ? hit(e.point, 'anchors', 9) : undefined;
    if (a) void app.deletePoint(a.properties.section, a.properties.anchor);
  });
  map.on('click', (e) => {
    if (swallow) { swallow = false; return; }
    if (app.mode.value === 'draw') {
      if (app.selectedAnchor.value) app.selectedAnchor.value = null;
      const near = hit(e.point, 'route-case', 3) && nearestLeg(app.drawing.value.sections, ll(e));
      if (near) void app.insertPoint(near.section, near.leg, ll(e)); else void app.addPoint(ll(e));
      return;
    }
    const other = hit(e.point, 'others-case', 6);
    if (other) app.selectedId.value = other.properties.id;
    else if (app.view.value === 'setup' && !app.job.value) app.setStart(ll(e), nameNear(ll(e)));
  });
  map.on('mousemove', (e) => {
    if (drag) return;
    const s = app.shown.value, onRoute = s && hit(e.point, 'route-case', 6);
    if (onRoute) app.scrub.value = distanceAlong(s, ll(e)); else if (app.scrub.value !== null) app.scrub.value = null;
    const draw = app.mode.value === 'draw';
    canvas.style.cursor = (draw && (hit(e.point, 'anchors', 9) || onRoute)) ? 'grab' : draw ? 'crosshair' : hit(e.point, 'others-case', 6) ? 'pointer' : app.view.value === 'setup' ? 'crosshair' : '';
  });
  map.on('mouseout', () => { if (!drag) app.scrub.value = null; });

  const resize = new ResizeObserver(() => map.resize());
  resize.observe(container);
  return () => batch(() => { resize.disconnect(); disposers.forEach((d) => d()); map.remove(); });
}

function distanceAlong(s: app.Shown, p: LL): number {
  const plane = new Plane(p);
  let best = Infinity, at = 0, along = 0;
  for (const points of s.sections) for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], d = dist(a, b);
    const [off, t] = pointSegment(0, 0, plane.x(a[1]), plane.y(a[0]), plane.x(b[1]), plane.y(b[0]));
    if (off < best) { best = off; at = along + t * d; }
    along += d;
  }
  return at;
}
