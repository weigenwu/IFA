import assert from 'node:assert/strict';
import test from 'node:test';
import { adjustDisplay, appendFields, bindChannel, displayedColumn, emptySheet, moveItem, panelCaption, restoreSheet, serializeSheet, validCrop } from '../lib/panel-model.ts';
import { createPreviewRenderer, renderPlane } from '../lib/panel-render.ts';

function sample(name: string, labels = ['DAPI', 'FITC', 'TD']) {
  return { name, image: {
    fileName: name + '.tif', sourceFiles: [name + '.tif'], format: 'TIFF', hash: name + '-signature', width: 3, height: 2,
    displayOnly: false, pageCount: labels.length, warnings: [], pixelSizeUm: .25,
    channels: labels.map(label => ({ label, id: label, bitDepth: 8, integer: true, maxValue: 255, data: Uint8Array.of(0, 64, 128, 255, 128, 192) })),
  } };
}
test('captions follow their fields when reordered, and shared notes round-trip without pixel data', () => {
  const sheet = appendFields(emptySheet, [sample('A'), sample('B')]);
  const edited = { ...sheet, options: { ...sheet.options, header: '整组标题', footer: '时间 & 条件', hideFieldNames: true },
    fields: [{ ...sheet.fields[1], above: '组乙', below: '处理 2\n24 h' }, { ...sheet.fields[0], below: '' }] };
  const saved = serializeSheet(edited);
  assert.deepEqual(restoreSheet(saved, sheet), edited);
  assert.throws(() => restoreSheet(saved.replace('组乙', 'x'.repeat(101)), sheet));
  assert.throws(() => restoreSheet(saved.replace('"整组标题"', '[]'), sheet));
  assert.equal(panelCaption('A\r\nB\nC'), 'A\nB C');
});
test('typing captions reuses the page preview but editing a crop or channel invalidates its pixels', t => {
  const before = { document: globalThis.document, ImageData: globalThis.ImageData };
  Object.assign(globalThis, {
    document: { createElement: () => {
      const canvas = { width: 0, height: 0, getContext: () => ({ canvas, putImageData() {}, drawImage() {} }) };
      return canvas;
    } },
    ImageData: class { data = new Uint8ClampedArray(24); },
  });
  t.after(() => { Object.assign(globalThis, before); });
  const sheet = appendFields(emptySheet, [sample('A'), sample('B')]);
  const render = createPreviewRenderer();
  const first = render(sheet);
  const captioned = { ...sheet, fields: sheet.fields.map(f => ({ ...f, above: 'A', pixelSizeUm: .3 })) };
  const second = render(captioned);
  assert.equal(first.rows[0].cells, second.rows[0].cells);
  assert.equal(second.rows[0].above, 'A');
  assert.equal(second.rows[0].pixelSizeUm, .3);
  const cropped = render({ ...sheet, fields: [{ ...sheet.fields[0], roi: { x: 0, y: 0, side: 2 } }, sheet.fields[1]] });
  assert.notEqual(cropped.rows[0].cells, first.rows[0].cells);
  assert.equal(cropped.rows[1].cells, first.rows[1].cells);
  assert.notEqual(render(adjustDisplay(sheet, 1, 0, { color: '#ffff00' }, true)).rows[1].cells, first.rows[1].cells);
});
test('labels determine field mapping regardless of acquisition order and display color', () => {
  const s = appendFields(emptySheet, [sample('a'), sample('b', ['FITC','DAPI','GFP'])]);
  assert.deepEqual(s.columns.map(c => c.key), ['dapi', 'fitc', 'td', 'gfp']);
  assert.deepEqual(s.columns.map(c => c.enabled), [true, true, false, true]);
  assert.equal(s.fields[1].bindings.indexOf('dapi'), 1);
  assert.equal(s.fields[0].bindings.indexOf('gfp'), -1);
  assert.deepEqual(bindChannel(s.fields[1], 'dapi', 0).bindings, ['dapi','fitc','gfp']);
  assert.deepEqual(s.fields[1].bindings, ['fitc','dapi','gfp']);
  assert.equal(moveItem(s.columns, 0, 1)[0].key, 'fitc');
});
test('per-field pseudo-color and black/white levels can be broadcast, without altering source pixels', () => {
  const s = appendFields(emptySheet, [sample('a'), sample('b')]);
  const local = adjustDisplay(s, 1, 0, { color:'#ffff00', low: .2, high:.85, gamma: 1.5 }, true);
  const color = (i: number) => displayedColumn(local.fields[i],local.columns[0]).color;
  assert.equal(color(0), '#0000ff');
  assert.equal(color(1), '#ffff00');
  const sync = adjustDisplay(local, 1, 0, {}, false);
  assert.deepEqual(sync.fields.map(f => displayedColumn(f, sync.columns[0]).color), ['#ffff00', '#ffff00']);
  assert.equal(sync.columns[0].gamma, 1.5);
  assert.equal(sync.columns[0].low,.2);
  assert.equal(sync.columns[1].color,'#00ff00');
  assert.deepEqual([...s.fields[0].image.channels[0].data], [0,64,128,255,128,192]);
});
test('pixel-centred crops map a nonzero origin in the source, and gamma affects only the rendered tile', () => {
  const s = appendFields(emptySheet, [sample('a')]);
  const bytes = new Uint8ClampedArray(8);
  const source = s.fields[0].image.channels[0];
  const region = { x:1, y:1, width:2, height:1 };
  const column = { ...s.columns[0], color:'#ff00ff', low:0, high:1 };
  renderPlane(bytes, 2, 1, source, column, 3, region);
  assert.deepEqual([...bytes], [128,0,128,255,192,0,192,255]);
  renderPlane(bytes, 2, 1, source, { ...column, gamma: 2 }, 3, region);
  assert.deepEqual([...bytes], [181,0,181,255,221,0,221,255]);
  assert.equal(source.data[4], 128);
});
test('layout stores settings, verifies source identities, and refuses mismatched images or out-of-bounds crops', () => {
  const s = appendFields(emptySheet, [sample('a'), sample('b')]);
  const changed = adjustDisplay(s, 1, 1, { color: '#40ff00', high: .65 }, true);
  changed.fields[1].roi = { x:1, y:0, side:2 };
  changed.fields.reverse();
  const json = serializeSheet(changed);
  assert.ok(!json.includes('"data"'));
  const restored = restoreSheet(json,s);
  assert.deepEqual(restored, changed);
  assert.equal(restored.fields[0].image, s.fields[1].image);
  assert.throws(() => restoreSheet(json.replace('a-signature','wrong'),s));
  assert.throws(() => restoreSheet(json.replace('"side": 2','"side": 3'),s));
  assert.throws(() => restoreSheet(json.replace('#40ff00','other'),s));
  assert.equal(validCrop(s.fields[0].image, { x:0,y:1,side:2 }), false);
});
