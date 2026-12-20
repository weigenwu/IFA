import assert from 'node:assert/strict';
import test from 'node:test';
import { FIT_VIEW, panBy, sourcePoint, zoomAt } from '../lib/preview-viewport.ts';
import { buildDisplayExclusionMask } from '../lib/roi-export.ts';

test('off-center wheel zoom preserves the pointer target on a wide image', () => {
  const initial = panBy(zoomAt(FIT_VIEW, 2), 0.1, -0.2);
  const focus = sourcePoint(initial, 0.28, 0.62, 2432, 2032);
  const closer = zoomAt(initial, 6, 0.28, 0.62);
  const after = sourcePoint(closer, 0.28, 0.62, 2432, 2032);
  assert.ok(Math.abs(after.x - focus.x) < 1e-9);
  assert.ok(Math.abs(after.y - focus.y) < 1e-9);
});

test('zoom and pan stop at image edges and fit restores the entire source', () => {
  const enlarged = zoomAt(FIT_VIEW, 40);
  assert.equal(enlarged.zoom, 16);
  const corner = panBy(enlarged, -20, 20);
  assert.deepEqual(sourcePoint(corner, 1, 0, 900, 500), { x: 900, y: 0 });
  assert.deepEqual(sourcePoint(panBy(corner, 30, -30), 0, 1, 900, 500), { x: 0, y: 500 });
  assert.deepEqual(zoomAt(corner, 0.5, 1, 0), FIT_VIEW);
  assert.deepEqual(panBy(FIT_VIEW, -0.5, 0.5), FIT_VIEW);
  assert.deepEqual(sourcePoint(corner, 2, -1, 1600, 800), { x: 1700, y: -50 });
});

test('a one-pixel brush after zoom and pan covers exactly the intended original pixel', () => {
  const view = panBy(zoomAt(FIT_VIEW, 4), 0.25, -0.5);
  const point = sourcePoint(view, 0.375, 0.25, 80, 40);
  assert.deepEqual(point, { x: 32.5, y: 22.5 });
  const mask = buildDisplayExclusionMask(80, 40, [{ channelId: 'dapi', points: [point], diameter: 1 }]);
  assert.ok(mask);
  assert.equal(mask[22 * 80 + 32], 1);
  assert.equal(mask.reduce((sum, value) => sum + value, 0), 1);
});
