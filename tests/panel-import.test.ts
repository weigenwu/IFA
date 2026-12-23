import assert from 'node:assert/strict';
import test from 'node:test';
import { writeArrayBuffer } from 'geotiff';
import { groupPanelFiles, loadPanelGroup } from '../lib/panel-import.ts';

function file(name: string, folder = '') {
  const f = new File([], name);
  if (folder) Object.defineProperty(f, 'webkitRelativePath', { value: folder + '/' + name });
  return f;
}

function tiff(name: string, pixels: number[], rgb = true) {
  const samples = rgb ? 3 : 1;
  const buf = writeArrayBuffer(new Uint8Array(pixels), {
    width: pixels.length / samples, height: 1, PhotometricInterpretation: rgb ? 2 : 1,
    PlanarConfiguration: 1, SamplesPerPixel: samples, BitsPerSample: Array(samples).fill(8),
    RowsPerStrip: 1, Compression: 1,
  });
  return new File([buf], name, { type: 'image/tiff' });
}

test('Olympus channels combine only within a given directory, field, Z plane and time point', () => {
  const files = ['a', 'b'].flatMap(folder => [
    'GZMA_0006_C002T001.tif', 'GZMA_0006_C001T001.tif', 'GZMA_0006_T001.tif',
    'GZMA_0006_C002T002.tif', 'GZMA_0006_C001T002.tif', 'GZMA_0006_T002.tif',
    'GZMA_0006_C002Z001T002.tif', 'GZMA_0006_C001Z001T002.tif',
    'GZMA_0007_C001T001.tif', 'Composite.tif', 'contact-sheet.png', '._GZMA_0006_C004T001.tif',
  ].map(name => file(name, folder)));
  const { groups, warnings } = groupPanelFiles(files);
  assert.equal(groups.length, 8);
  assert.deepEqual(groups.find(g => g.label === 'a/GZMA_0006_T001')?.files.map(f => f.name), [
    'GZMA_0006_C001T001.tif', 'GZMA_0006_C002T001.tif',
  ]);
  assert.ok(groups.every(g => g.files.every(f => f.webkitRelativePath.startsWith(g.label[0] + '/'))));
  assert.equal(groups.filter(g => g.files.length === 2).length, 6);
  assert.ok(warnings.some(w => w.includes('合并图')));
});

test('folder copies with a matching numbered Olympus merge are recognized without losing arbitrary numeric field prefixes', () => {
  const names = ['04_GZMA_0006_C003T001.tif', '02_GZMA_0006_C001T001.tif', '03_GZMA_0006_C002T001.tif',
    '05_GZMA_0006_T001.tif', '06_Composite.tif', '01_Field_C001T001.tif', '02_Field_C002T001.tif'];
  const { groups } = groupPanelFiles(names.map(n => file(n)));
  assert.equal(groups.length, 3);
  assert.equal(groups.find(g => g.label === 'GZMA_0006_T001')?.files.length, 3);
});

test('recognize numbered and common color or marker suffixes, retain unmatched composites and entire raw files', () => {
  const files = ['NAC-1_CH5-2.tif', 'NAC-1_CH5-1.tif', 'NAC-1_Overlay.tif', 'NAC-2_Overlay.tif',
    'WT_DAPI.png', 'WT_Alexa Fluor 488.png', 'WT_BF.jpg', 'WT_GFP.ome.tiff', 'WT_Merge.jpg',
    'another_GFP.oir', 'another_DAPI.oir', 'field3.jpg', 'field4.jpeg', 'untouched.lif', 'x.czi', 'other.txt',
  ].map(n => file(n));
  const { groups } = groupPanelFiles(files);
  assert.equal(groups.length, 7);
  assert.equal(groups.find(g => g.label === 'WT')?.files.length, 4);
  assert.deepEqual(groups.find(g => g.label === 'NAC-1')?.files.map(f => f.name), ['NAC-1_CH5-1.tif', 'NAC-1_CH5-2.tif']);
  assert.ok(groups.some(g => g.label === 'NAC-2_Overlay'));
  assert.ok(groups.some(g => g.label === 'another_GFP'));
});

test('duplicate channel names do not silently mix different records', () => {
  const { groups, warnings } = groupPanelFiles(['sample_DAPI.png', 'sample_DAPI.tif', 'sample_GFP.png'].map(n => file(n)));
  assert.ok(groups.every(g => g.files.length === 1));
  assert.ok(warnings.some(w => w.includes('同名通道')));
});

test('mixed grayscale and pre-colored TIFFs keep raw pixels and inferred color in one aligned row', async () => {
  const files = [
    tiff('f_C001T001.tif', [0, 0, 0, 0, 0, 127, 0, 0, 255]),
    tiff('f_C002T001.tif', [0, 0, 0, 34, 0, 34, 112, 0, 112]),
    tiff('f_C003T001.tif', [0, 0, 0, 30, 120, 0, 51, 204, 0]),
    tiff('f_C004T001.tif', [30, 10, 45], false),
    tiff('f_C005T001.tif', Array(9).fill(0)),
  ];
  const image = await loadPanelGroup(groupPanelFiles(files).groups[0]);
  assert.equal(image.displayOnly, true);
  assert.equal(image.width, 3);
  assert.equal(image.height, 1);
  assert.deepEqual(image.channels.map(c => c.label), ['C001', 'C002', 'C003', 'C004', 'C005']);
  assert.deepEqual(image.channels.map(c => c.sourceColor || null), ['blue', 'magenta', '#40ff00', null, null]);
  assert.deepEqual(image.channels.map(c => [...c.data]), [[0, 127, 255], [0, 34, 112], [0, 120, 204], [30, 10, 45], [0, 0, 0]]);
  assert.equal(new Set(image.channels.map(c => c.id)).size, 5);
  assert.equal(image.pixelSizeUm, null);
});

test('correlation alone cannot justify a custom linear color when the second plane has an offset', async () => {
  const input = tiff('signal.tif', [0, 20, 0, 20, 100, 0, 40, 180, 0]);
  const image = await loadPanelGroup({ label: 'signal', files: [input] });
  assert.equal(image.channels[0].sourceColor, 'green');
});

test('RGB display photographs stay display-only and mismatched channel files are rejected', async () => {
  const rgb = tiff('f_C001.tif', [0, 0, 255, 255, 0, 0, 0, 255, 0]);
  const gray = tiff('f_C002.tif', [1, 2, 3], false);
  const photo = await loadPanelGroup({ label: 'f', files: [rgb] });
  assert.ok(photo.displayOnly);
  assert.deepEqual(photo.channels.map(c => c.id), ['red', 'green', 'blue']);
  await assert.rejects(loadPanelGroup({ label: 'f', files: [rgb, gray] }), /单独导入/);
  await assert.rejects(loadPanelGroup({ label: 'f', files: [gray, tiff('f_C003.tif', [3], false)] }), /尺寸不一致/);
});

test('Olympus sidecar calibrates only matching dimensions and identical X/Y pitches', async () => {
  const image = tiff('sample_C001T001.tif', [1, 2, 3], false);
  const sidecar = (width: number, y: number, name = 'sample.txt') => new File([
    `"X Dimension"\t"${width}, 0.0 - 0.621 [um], 0.207 [um/pixel]"\r\n`,
    `"Y Dimension"\t"1, 0.0 - 0.207 [um], ${y} [um/pixel]"\r\n`,
  ], name);
  const load = (txt: File) => loadPanelGroup(groupPanelFiles([image, txt]).groups[0]);
  assert.equal((await load(sidecar(3, .207))).pixelSizeUm, .207);
  assert.equal((await load(sidecar(4, .207))).pixelSizeUm, null);
  assert.equal((await load(sidecar(3, .3))).pixelSizeUm, null);
  assert.equal((await load(sidecar(3, .207, 'another.txt'))).pixelSizeUm, null);
});
