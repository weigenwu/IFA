import assert from 'node:assert/strict';
import test from 'node:test';
import { addIntensityField, type IntensityTransfer } from '../lib/panel-transfer.ts';
import { appendFields, displayedColumn, emptySheet, restoreSheet, serializeSheet } from '../lib/panel-model.ts';
import { renderPlane } from '../lib/panel-render.ts';
import { renderRoiPseudocolor, type DisplayExclusion } from '../lib/roi-export.ts';

function example(): IntensityTransfer {
  const channels = ['nuclei', 'TD', 'marker'].map((id, i) => ({
    id, label: ['DAPI', 'TD', 'Alexa Fluor 488'][i], maxValue: 4095, bitDepth: 12, integer: true,
    data: Uint16Array.of(0, 2, 4, 6, 70, 110, 80, 300, 60, 160, 255, 4095),
  }));
  return {
    image: {
      fileName: 'Field 1.oir', sourceFiles: ['Field 1.oir'], hash: 'field-1', width: 4, height: 3,
      format: 'Olympus OIR', pageCount: channels.length, channels, displayOnly: false, warnings: [], pixelSizeUm: .2,
    },
    channels: [
      { id: 'nuclei', name: 'DAPI', color: [0, 0, 1], displayMin: 10, displayMax: 260, displayFloor: 60 },
      { id: 'marker', name: 'E-cadherin', color: [1, 1, 0], displayMin: 60, displayMax: 260 },
    ],
    roi: { x: 1, y: 1, side: 2 }, blackPoint: 20, pixelSizeUm: .2, referencePixelSizeUm: .21,
    showScaleBar: true, scaleBarUm: 10, exclusions: [],
  };
}

test('intensity → panel retains original coordinates, selected channel buffers, names and display floor', () => {
  const input = example();
  const sheet = addIntensityField(emptySheet, input);
  const [field] = sheet.fields;
  assert.deepEqual(sheet.columns.map(c => c.name), ['DAPI', 'E-cadherin']);
  assert.equal(field.name, 'Field 1');
  assert.equal(field.image.channels.length, 2);
  assert.equal(field.image.channels[1].data, input.image.channels[2].data);
  assert.deepEqual(field.roi, { x: 1, y: 1, side: 2 });
  assert.equal(field.pixelSizeUm, .2);
  assert.equal(field.referencePixelSizeUm, undefined);
  assert.equal(sheet.options.barUm, 10);
  assert.equal(sheet.options.scaleBar, 'last');
  assert.equal(sheet.merge && sheet.singles, true);
  const display = displayedColumn(field, sheet.columns[0]);
  assert.equal(display.low, 100 / 4095);
  assert.equal(display.high, 260 / 4095);
  assert.equal(display.color, '#0000ff');
  assert.equal(displayedColumn(field, sheet.columns[1]).color, '#ffff00');
  assert.equal(input.image.channels[2].label, 'Alexa Fluor 488');
  assert.equal(input.image.channels[1].label, 'TD');
});

test('masked raw source pixels map to the same visible color and location as the intensity export', () => {
  const input = example();
  const exclusions: DisplayExclusion[] = [
    { channelId: 'nuclei', points: [{ x: 1.5, y: 1.5 }], diameter: 1 },
    { channelId: null, rect: { x: 2, y: 2, width: 1, height: 1 } },
    { channelId: 'TD', rect: { x: 0, y: 0, width: 4, height: 3 } },
  ];
  input.exclusions = exclusions;
  const sheet = addIntensityField(emptySheet, input);
  const [field] = sheet.fields;
  assert.deepEqual(field.exclusions, exclusions.slice(0, 2));
  const region = { x: 1, y: 1, width: 2, height: 2 };
  for (const [i, channel] of field.image.channels.entries()) {
    const rgba = new Uint8ClampedArray(16);
    renderPlane(rgba, 2, 2, channel, displayedColumn(field, sheet.columns[i]), 4, region, field.exclusions);
    const expected = renderRoiPseudocolor({
      image: input.image, channels: [input.channels[i]], blackPointPercent: input.blackPoint, roi: region,
      displayExclusions: input.exclusions,
    });
    assert.deepEqual([...rgba.filter((_, k) => k % 4 !== 3)], [...expected.rgb]);
    assert.equal(channel.data[10], 255);
  }
  exclusions[0].channelId = null;
  assert.equal(field.exclusions![0].channelId, 'nuclei');
  const unmasked = new Uint8ClampedArray(16);
  renderPlane(unmasked, 2, 2, field.image.channels[0], sheet.columns[0], 4, region);
  assert.ok(unmasked[14] > 0);
});

test('repeated crops from a single acquisition retain separate displays and restore from one original', () => {
  const input = example();
  input.exclusions = [{ channelId: 'marker', points: [{ x: 1.5, y: 1.5 }], diameter: 2 }];
  const first = addIntensityField(emptySheet, input);
  first.options.background = 'black';
  first.options.barUm = 5;
  input.roi!.x = 0;
  input.channels[1].color = [1, 0, 0];
  input.blackPoint = 0;
  input.exclusions = [];
  const second = addIntensityField(first, input);
  assert.equal(second.columns.length, 2);
  assert.equal(second.fields.length, 2);
  assert.equal(second.options.barUm, 5);
  assert.equal(second.options.background, 'black');
  assert.deepEqual(second.fields.map(f => f.roi?.x), [1, 0]);
  assert.deepEqual(second.fields.map(f => f.name), ['Field 1', 'Field 1 (2)']);
  assert.deepEqual(second.fields.map(f => displayedColumn(f, second.columns[1]).color), ['#ffff00', '#ff0000']);
  assert.deepEqual(second.fields.map(f => displayedColumn(f, second.columns[1]).low), [100 / 4095, 60 / 4095]);
  assert.equal(second.fields[0].image.channels[0].data, second.fields[1].image.channels[0].data);
  const json = serializeSheet(second);
  assert.ok(!json.includes('"data"'));
  const original = appendFields(emptySheet, [{ image: input.image, name: 'Original' }]);
  assert.deepEqual(restoreSheet(json, original), second);
  assert.deepEqual(restoreSheet(json, second), second);
  assert.throws(() => restoreSheet(json.replace('"diameter": 2', '"diameter": -5'), original));
  assert.throws(() => restoreSheet(json.replace('"index": 2', '"index": 8'), original));
  assert.throws(() => restoreSheet(json.replace('"channelId": "marker"', '"channelId": "TD"'), original));
});

test('image without calibration keeps its display reference separate, demo data is never mixed in', () => {
  const input = example();
  const demo = appendFields(emptySheet, [{ image: { ...input.image, format: '模拟荧光' }, name: 'Demo' }]);
  input.image.pixelSizeUm = null;
  input.pixelSizeUm = null;
  input.showScaleBar = false;
  input.roi = null;
  input.channels[0].displayFloor = 1000;
  const sheet = addIntensityField(demo, input);
  assert.equal(sheet.fields.length, 1);
  assert.equal(sheet.fields[0].name, 'Field 1');
  assert.equal(sheet.fields[0].roi, null);
  assert.equal(sheet.fields[0].pixelSizeUm, null);
  assert.equal(sheet.fields[0].image.pixelSizeUm, null);
  assert.equal(sheet.fields[0].referencePixelSizeUm, .21);
  assert.equal(sheet.options.scaleBar, 'none');
  assert.ok(sheet.columns[0].high > sheet.columns[0].low);
  assert.deepEqual(restoreSheet(serializeSheet(sheet), sheet), sheet);
  assert.throws(() => addIntensityField(sheet, { ...input, channels: [] }));
  assert.throws(() => addIntensityField(sheet, { ...input, roi: { x: 2, y: 2, side: 2 } }));
});

test('saved order can differ from the current order for two crops with different selected channels', () => {
  const input = example();
  const first = addIntensityField(emptySheet, input);
  const current = addIntensityField(first, { ...input, channels: [input.channels[1]] });
  const saved = { ...current, fields: [...current.fields].reverse() };
  assert.deepEqual(restoreSheet(serializeSheet(saved), current), saved);
  assert.deepEqual(restoreSheet(serializeSheet(saved), appendFields(emptySheet, [{ image: input.image, name: 'Original' }])), saved);
});

test('grouped TIFFs match corresponding marker names across fields and reopen from a panel import', () => {
  const tif = (name: string) => {
    const input = example();
    input.image.channels.splice(1, 1);
    const sourceFiles = [name + '_CH5-1.tif', name + '_CH5-2.tif'];
    input.image = { ...input.image, sourceFiles, fileName: sourceFiles.join(' + '), hash: name, format: 'TIFF' };
    input.image.channels.forEach((channel, i) => {
      channel.label = input.channels[i].name = sourceFiles[i].slice(0, -4);
    });
    return input;
  };
  const a = tif('NAC-1'), b = tif('NAC-2');
  const first = addIntensityField(emptySheet, a);
  const second = addIntensityField(first, b);
  assert.deepEqual(second.columns.map(c => c.name), ['CH5-1', 'CH5-2']);
  assert.deepEqual(second.fields.map(f => f.name), ['NAC-1', 'NAC-2']);
  const imported = appendFields(emptySheet, [{
    image: { ...a.image, fileName: 'NAC-1', channels: a.image.channels.map((c, i) => ({ ...c, id: 'panel-' + i })) },
    name: 'NAC-1',
  }]);
  assert.deepEqual(restoreSheet(serializeSheet(first), imported), first);
  b.channels[0].name = 'Nuclei';
  assert.equal(addIntensityField(emptySheet, b).columns[0].name, 'Nuclei');
});
