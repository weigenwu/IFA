import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { unzipSync } from 'fflate';
import { fromArrayBuffer } from 'geotiff';
import {
  drawPanelPreview, encodePanelTiff, exportPanel, layoutPanel, withPanelDpi,
  type PanelFigure, type PanelOptions,
} from '../lib/panel-export.ts';

const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAarVyFEAAAAASUVORK5CYII=';
const image = (width = 100, height = 100) => ({ width, height, toDataURL: () => dataUrl } as HTMLCanvasElement);
const figure = (options: Partial<PanelOptions> = {}): PanelFigure => ({
  columns: ['DAPI', '488', 'Merge'],
  rows: [
    { label: 'A&B', cells: [image(), image(), image()], sourceWidth: 1000, sourceHeight: 1000, pixelSizeUm: .2 },
    { label: '药物 <2>', cells: [image(100, 50), image(100, 50), null], sourceWidth: 800, sourceHeight: 400, pixelSizeUm: .5 },
  ],
  options,
});
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, a + ' != ' + b);

test('print geometry preserves aspect, original ROI calibration, null cells and the last available scale per field', () => {
  for (const transpose of [false, true]) {
    const l = layoutPanel(figure({ transpose }));
    assert.equal(l.width, Math.round(183 / 25.4 * 300));
    assert.equal(l.tiles.length, 6);
    assert.equal(l.labels.length, 5);
    assert.equal(l.warnings.length, 1);
    assert.match(l.warnings[0], /缺失通道/);
    assert.deepEqual(l.tiles.filter(t => t.bar).map(t => [t.row, t.column]).sort(), [[0, 2], [1, 1]]);
    for (const t of l.tiles) {
      assert.ok(t.x >= 0 && t.y >= 0 && t.x + t.width <= l.width && t.y + t.height <= l.height);
      near(t.width / t.height, t.row ? 2 : 1);
      if (t.bar) {
        near(t.bar.width / t.width, t.row ? .05 : .1);
        assert.ok(t.bar.x > t.x && t.bar.x + t.bar.width < t.x + t.width);
        assert.equal(t.bar.label.text, '20 µm');
      }
    }
    assert.equal(l.tiles[1].row, transpose ? 1 : 0);
    assert.equal(l.tiles[1].column, transpose ? 0 : 1);
    assert.equal(l.tiles[1].y, l.tiles[0].y);
  }
});

test('missing calibration, missing original ROI width, and oversized bars are never guessed or truncated', () => {
  const data = figure({ scaleBar: 'all' });
  data.rows[0].pixelSizeUm = null;
  data.rows[1].sourceWidth = undefined;
  const missing = layoutPanel(data);
  assert.equal(missing.tiles.filter(t => t.bar).length, 0);
  assert.equal(missing.warnings.filter(text => text.includes('缺少像素标定')).length, 2);
  const long = layoutPanel(figure({ barUm: 201, scaleBar: 'all' }));
  assert.equal(long.tiles.filter(t => t.bar).length, 2);
  assert.equal(long.warnings.filter(text => text.includes('标尺过长')).length, 1);
  const hidden = layoutPanel(figure({ labels: false, scaleBar: 'none', barUm: 0 }));
  assert.equal(hidden.labels.length, 0);
  assert.equal(hidden.tiles.some(t => t.bar), false);
});

test('invalid or unsafe layouts fail before attempting to allocate a raster canvas', async () => {
  assert.throws(() => layoutPanel(figure({ gapMm: -1 })), /尺寸/);
  assert.throws(() => layoutPanel(figure({ dpi: NaN })), /分辨率/);
  assert.throws(() => layoutPanel(figure({ widthMm: 1 })), /空间不足/);
  const bad = figure();
  bad.rows[0].cells[0] = image(80, 120);
  assert.throws(() => layoutPanel(bad), /宽高比/);
  await assert.rejects(exportPanel(figure({ widthMm: 5000 }), 'png'), /DPI/);
});

test('live preview draws images directly and skips missing cells, without serializing PNGs', () => {
  const input = figure();
  for (const row of input.rows) for (const cell of row.cells) if (cell) cell.toDataURL = () => assert.fail('encoded during preview');
  let draws = 0;
  const ctx = {
    fillRect() {}, fillText() {}, strokeRect() {}, strokeText() {}, scale() {},
    drawImage() { draws++; },
  };
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
  const layout = drawPanelPreview(input, canvas, 720);
  assert.equal(draws, 5);
  assert.equal(canvas.width, 720);
  assert.equal(canvas.height, Math.round(720 * layout.height / layout.width));
});

test('SVG contains editable, properly escaped labels, vector bars and five independent embedded images', async () => {
  const result = await exportPanel(figure({ background: 'black' }), 'svg');
  const svg = await result.text();
  assert.match(result.type, /image\/svg\+xml/);
  assert.match(svg, /width="183mm"/);
  assert.match(svg, />A&amp;B<\/text>/);
  assert.match(svg, />药物 &lt;2&gt;<\/text>/);
  assert.equal(svg.match(/<image /g)?.length, 5);
  assert.equal(svg.match(/xlink:href="data:image\/png;base64,/g)?.length, 5);
  assert.equal(svg.match(/>20 µm<\/text>/g)?.length, 2);
  assert.equal(svg.match(/<rect [^>]+paint-order="stroke fill"/g)?.length, 2);
});

test('PPTX places separate images, scale bars and editable text on one slide', async () => {
  const blob = await exportPanel(figure(), 'pptx');
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const xml = new TextDecoder().decode(files['ppt/slides/slide1.xml']);
  assert.equal(xml.match(/<p:pic>/g)?.length, 5);
  assert.match(xml, /<a:t>A&amp;B<\/a:t>/);
  assert.equal(xml.match(/<a:t>20 µm<\/a:t>/g)?.length, 2);
  assert.equal(xml.match(/ scale bar"/g)?.length, 2);
  assert.equal(files['ppt/slides/slide2.xml'], undefined);
});

test('PNG pHYs stores requested ppm with valid CRC, replaces previous density, and preserves IDAT', () => {
  const original = Buffer.from(dataUrl.split(',')[1], 'base64');
  const png = Buffer.from(withPanelDpi(withPanelDpi(original, 'png', 96), 'png', 300));
  assert.equal(png.length, original.length + 21);
  assert.equal(png.toString('ascii', 37, 41), 'pHYs');
  assert.equal(png.readUInt32BE(41), 11811);
  assert.equal(png.readUInt32BE(45), 11811);
  assert.equal(png[49], 1);
  assert.equal(png.readUInt32BE(50), crc32(png.subarray(37, 50)));
  assert.deepEqual(png.subarray(54), original.subarray(33));
});

test('JPEG adds or replaces a JFIF density without duplicating the marker', () => {
  const original = new Uint8Array([255, 216, 255, 217]);
  const jpg = Buffer.from(withPanelDpi(withPanelDpi(original, 'jpg', 96), 'jpg', 600));
  assert.equal(jpg.length, 22);
  assert.equal(jpg.toString('ascii', 6, 10), 'JFIF');
  assert.equal(jpg[13], 1);
  assert.equal(jpg.readUInt16BE(14), 600);
  assert.equal(jpg.readUInt16BE(16), 600);
  assert.equal(jpg.readUInt16BE(20), 0xffd9);
});

test('independent TIFF reader recovers exact RGB pixels and both print densities', async () => {
  const rgba = new Uint8ClampedArray([1, 2, 3, 255, 80, 150, 255, 255]);
  const tiff = await fromArrayBuffer(encodePanelTiff(rgba, 2, 1, 600));
  const page = await tiff.getImage();
  assert.equal(page.getWidth(), 2);
  assert.equal(page.getHeight(), 1);
  assert.equal(page.getSamplesPerPixel(), 3);
  const fields = page.getFileDirectory();
  assert.equal(await fields.loadValue('ResolutionUnit'), 2);
  assert.deepEqual(await fields.loadValue('XResolution'), new Uint32Array([600, 1]));
  assert.deepEqual(await fields.loadValue('YResolution'), new Uint32Array([600, 1]));
  assert.deepEqual(Array.from(await page.readRasters({ interleave: true })), [1, 2, 3, 80, 150, 255]);
});
