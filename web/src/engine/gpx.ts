import type { Pt } from './types.ts';
import { validLL } from './geo.ts';

export interface Gpx { name: string; description: string; segments: Pt[][] }

const escape = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function writeGpx({ name, description, segments }: Gpx): string {
  const track = segments.filter((s) => s.length > 1).map((s) => `    <trkseg>\n${s.map(([lat, lon, ele]) =>
    `      <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}"${ele == null ? '/>' : `><ele>${ele}</ele></trkpt>`}`).join('\n')}\n    </trkseg>`);
  if (!track.length) throw new Error('Add at least two points before exporting.');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="ParkLoop">
  <trk>
    <name>${escape(name)}</name>
    <desc>${escape(description)}</desc>
    <type>running</type>
${track.join('\n')}
  </trk>
</gpx>
`;
}

/** Reads tracks and routes. Separate segments stay separate. */
export function readGpx(text: string, fallbackName: string): Gpx {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'gpx') throw new Error('This file is not a GPX file.');
  const child = (el: Element, name: string) => [...el.children].find((c) => c.localName === name)?.textContent?.trim();
  const result: Gpx = { name: fallbackName, description: '', segments: [] };
  for (const el of doc.getElementsByTagNameNS('*', '*')) {
    if (el.localName === 'trk' || el.localName === 'rte') {
      result.name = child(el, 'name') || result.name;
      result.description = child(el, 'desc') || result.description;
    }
    if (el.localName !== 'trkseg' && el.localName !== 'rte') continue;
    const points: Pt[] = [];
    for (const p of el.children) {
      if (p.localName !== 'trkpt' && p.localName !== 'rtept') continue;
      const lat = parseFloat(p.getAttribute('lat') ?? ''), lon = parseFloat(p.getAttribute('lon') ?? '');
      if (!validLL(lat, lon)) throw new Error('This GPX file contains an invalid coordinate.');
      const ele = parseFloat(child(p, 'ele') ?? '');
      points.push(Number.isFinite(ele) ? [lat, lon, ele] : [lat, lon]);
    }
    if (points.length) result.segments.push(points);
  }
  if (!result.segments.length) throw new Error('This GPX file has no track or route in it.');
  return result;
}
