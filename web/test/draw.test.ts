import test from 'node:test';
import assert from 'node:assert/strict';
import { attach, isClosed, nearestLeg, pointsOf, sectionFrom, simplify } from '../src/app/draw.ts';
import { writeGpx } from '../src/engine/gpx.ts';
import type { Pt } from '../src/engine/types.ts';

const wave: Pt[] = Array.from({ length: 400 }, (_, i) => [32 + i * 1e-4, 34.8 + Math.sin(i / 15) * 0.002, i]);

test('an imported track keeps every point and elevation behind a few handles', () => {
  const s = sectionFrom(wave);
  assert.ok(s.anchors.length <= 24 && s.anchors.length > 4);
  assert.deepEqual(pointsOf(s), wave);
});

test('simplify keeps the far corner of a closed loop', () => {
  assert.deepEqual(simplify([[0, 0], [0, 0.01], [0.01, 0.01], [0.01, 0], [0, 0]], 25).length, 5);
});

test('attach bridges a gap but does not duplicate a point already on the path', () => {
  assert.equal(attach([0, 0], [[0, 0], [0, 1]], [0, 1]).length, 2);
  assert.equal(attach([0.001, 0], [[0, 0], [0, 1]], [0, 1]).length, 3);
  assert.deepEqual(attach([0, 0, 12], [[0, 0], [0, 1]], [0, 1])[0], [0, 0, 12]);
});

test('nearestLeg finds the leg under a click', () => {
  const s = { anchors: [[0, 0], [0, 0.01], [0.01, 0.01]] as Pt[], legs: [[[0, 0], [0, 0.01]], [[0, 0.01], [0.01, 0.01]]] as Pt[][] };
  assert.equal(nearestLeg([s], [0.005, 0.0099])?.leg, 1);
  assert.ok(!isClosed(s));
});

test('GPX output escapes text and keeps elevations and segments', () => {
  const xml = writeGpx({ name: 'A & <B>', description: '', segments: [[[1, 2, 30], [1, 3]], [[4, 5], [4, 6]], [[9, 9]]] });
  assert.match(xml, /<name>A &amp; &lt;B&gt;<\/name>/);
  assert.match(xml, /lat="1.0000000" lon="2.0000000"><ele>30<\/ele>/);
  assert.equal(xml.match(/<trkseg>/g)?.length, 2);
});
