/** The base map, drawn so parks come first and the route reads on top of both. */
import type { ExpressionSpecification, LayerSpecification, StyleSpecification } from 'maplibre-gl';

export const palettes = {
  light: {
    land: '#edf0ea', built: '#e6eae3', green: '#c5e3b8', wood: '#acd6a0', pitch: '#b5dcb4', sand: '#efe8d2', water: '#a5d3e3', waterText: '#2f7891',
    building: '#dbe0d7', road: '#ffffff', casing: '#d2d9ce', major: '#ffffff', path: '#7fa57c', rail: '#c4cbc1',
    text: '#43524a', halo: '#f6f8f4', park: '#256b3f', route: '#d8401f', routeCase: '#ffffff', alt: '#7b5147', reference: '#7a4fc0',
  },
  dark: {
    land: '#0e1c17', built: '#11211b', green: '#1a4531', wood: '#173d2b', pitch: '#1e4c3a', sand: '#2a2c20', water: '#123c4c', waterText: '#76b7cd',
    building: '#182a23', road: '#294036', casing: '#0e1c17', major: '#37544a', path: '#5d8d71', rail: '#2a3b34',
    text: '#a9beb2', halo: '#0e1c17', park: '#8dd3a4', route: '#ff6a45', routeCase: '#0b1511', alt: '#c99a8b', reference: '#b89bf0',
  },
} as const;
export type Theme = keyof typeof palettes;

const byZoom = (...stops: number[]): ExpressionSpecification => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops] as unknown as ExpressionSpecification;
const cls = (...names: string[]): ExpressionSpecification => ['match', ['get', 'class'], names, true, false];
const NAME: ExpressionSpecification = ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']];

export function baseStyle(theme: Theme): StyleSpecification {
  const c = palettes[theme];
  const src = { source: 'osm' } as const;
  const road = (id: string, classes: string[], minzoom: number, width: number[], color: string): LayerSpecification[] => [
    { id: `${id}-case`, type: 'line', ...src, 'source-layer': 'transportation', minzoom, filter: cls(...classes), layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': c.casing, 'line-width': byZoom(...width.map((v, i) => (i % 2 ? v + 1.6 : v))) } },
    { id, type: 'line', ...src, 'source-layer': 'transportation', minzoom, filter: cls(...classes), layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': byZoom(...width) } },
  ];
  const minor = road('minor', ['minor', 'service', 'track'], 12.5, [12, 0.3, 15, 2.6, 18, 12], c.road);
  const mid = road('mid', ['tertiary', 'secondary'], 10, [10, 0.5, 14, 3.2, 18, 18], c.major);
  const major = road('major', ['primary', 'trunk', 'motorway'], 7, [7, 0.5, 12, 2.2, 14, 4.5, 18, 24], c.major);
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: { osm: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' } },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': c.land } },
      { id: 'built', type: 'fill', ...src, 'source-layer': 'landuse', filter: cls('residential', 'commercial', 'industrial', 'retail'), paint: { 'fill-color': c.built } },
      { id: 'sand', type: 'fill', ...src, 'source-layer': 'landcover', filter: cls('sand'), paint: { 'fill-color': c.sand } },
      { id: 'reserve', type: 'fill', ...src, 'source-layer': 'park', paint: { 'fill-color': c.green, 'fill-opacity': 0.55 } },
      { id: 'grass', type: 'fill', ...src, 'source-layer': 'landcover', filter: cls('grass', 'farmland'), paint: { 'fill-color': c.green, 'fill-opacity': ['match', ['get', 'class'], 'farmland', 0.3, 1] } },
      { id: 'wood', type: 'fill', ...src, 'source-layer': 'landcover', filter: cls('wood'), paint: { 'fill-color': c.wood } },
      { id: 'pitch', type: 'fill', ...src, 'source-layer': 'landuse', minzoom: 13, filter: cls('pitch', 'track', 'playground'), paint: { 'fill-color': c.pitch } },
      { id: 'water', type: 'fill', ...src, 'source-layer': 'water', paint: { 'fill-color': c.water } },
      { id: 'stream', type: 'line', ...src, 'source-layer': 'waterway', paint: { 'line-color': c.water, 'line-width': byZoom(10, 0.6, 14, 2, 18, 8) } },
      { id: 'building', type: 'fill', ...src, 'source-layer': 'building', minzoom: 14, paint: { 'fill-color': c.building, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15, 1] } },
      { id: 'rail', type: 'line', ...src, 'source-layer': 'transportation', minzoom: 11, filter: cls('rail', 'transit'), paint: { 'line-color': c.rail, 'line-width': byZoom(11, 0.5, 16, 2) } },
      minor[0], mid[0], major[0], minor[1], mid[1], major[1],
      { id: 'path', type: 'line', ...src, 'source-layer': 'transportation', minzoom: 13, filter: cls('path', 'pedestrian'), layout: { 'line-join': 'round' }, paint: { 'line-color': c.path, 'line-width': byZoom(13, 0.6, 16, 1.6, 18, 3), 'line-dasharray': [3, 1.4] } },
      { id: 'water-name', type: 'symbol', ...src, 'source-layer': 'waterway', minzoom: 13, layout: { 'symbol-placement': 'line', 'text-field': NAME, 'text-font': ['Noto Sans Italic'], 'text-size': 12, 'text-letter-spacing': 0.1 }, paint: { 'text-color': c.waterText, 'text-halo-color': c.halo, 'text-halo-width': 1 } },
      { id: 'road-name', type: 'symbol', ...src, 'source-layer': 'transportation_name', minzoom: 14, layout: { 'symbol-placement': 'line', 'text-field': NAME, 'text-font': ['Noto Sans Regular'], 'text-size': byZoom(14, 10, 18, 14) }, paint: { 'text-color': c.text, 'text-halo-color': c.halo, 'text-halo-width': 1.4 } },
      { id: 'park-name', type: 'symbol', ...src, 'source-layer': 'poi', minzoom: 12.5, filter: cls('park', 'garden', 'zoo'), layout: { 'text-field': NAME, 'text-font': ['Noto Sans Bold'], 'text-size': byZoom(12, 11, 16, 14), 'text-max-width': 7, 'symbol-sort-key': ['get', 'rank'] }, paint: { 'text-color': c.park, 'text-halo-color': c.halo, 'text-halo-width': 1.4 } },
      { id: 'reserve-name', type: 'symbol', ...src, 'source-layer': 'park', minzoom: 11, layout: { 'text-field': NAME, 'text-font': ['Noto Sans Bold'], 'text-size': 12, 'text-max-width': 7 }, paint: { 'text-color': c.park, 'text-halo-color': c.halo, 'text-halo-width': 1.4 } },
      { id: 'place-name', type: 'symbol', ...src, 'source-layer': 'place', filter: cls('city', 'town', 'village', 'suburb', 'neighbourhood', 'quarter'), layout: { 'text-field': NAME, 'text-font': ['match', ['get', 'class'], ['city', 'town'], ['literal', ['Noto Sans Bold']], ['literal', ['Noto Sans Regular']]], 'text-size': ['match', ['get', 'class'], 'city', 17, 'town', 14, 12], 'text-max-width': 8, 'symbol-sort-key': ['get', 'rank'] }, paint: { 'text-color': c.text, 'text-halo-color': c.halo, 'text-halo-width': 1.6 } },
    ],
  };
}
