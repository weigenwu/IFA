import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { unzipSync } from 'fflate';
import { DEFAULT_PANEL_OPTIONS, drawPanelPreview, exportPanel, layoutPanel, layoutPanelSlide } from '../lib/panel-export.ts';
import type { Sheet } from '../lib/panel-model.ts';
import { panelPptxBlob } from '../lib/panel-pptx.ts';
import { renderSheet } from '../lib/panel-render.ts';

function sample(count: number): Sheet {
  const display = { low: 0, high: 1, gamma: 1 };
  const columns = [
    { key: 'a', name: 'DAPI', color: '#0000ff', enabled: true, ...display },
    { key: 'b', name: 'EGFP', color: '#00ff00', enabled: true, ...display },
    { key: 'c', name: 'TD', color: '#ffffff', enabled: false, ...display },
  ];
  const fields = Array.from({ length: count }, (_, n) => {
    const name = '视野 ' + (n + 1) + ' & A';
    const channels = columns.map(({ key, name: label }, i) => {
      const data = new Uint8Array(16 * 12);
      data[18] = 100 + n + i;
      return { id: key, label, data, maxValue: 255, bitDepth: 8, integer: true };
    });
    const image = { fileName: name, sourceFiles: [], format: 'TIFF', width: 16, height: 12, channels,
      hash: name, pageCount: 3, pixelSizeUm: .5, displayOnly: false, warnings: [] };
    return { image, name, roi: n === 1 ? null : { x: 2, y: 1, side: 8 },
      pixelSizeUm: n === 2 ? null : .5, bindings: ['a', 'b', 'c'],
      adjustments: [{ key: 'a', color: '#ff0000', ...display }] };
  });
  return { fields, columns, merge: true, singles: true, options: { ...DEFAULT_PANEL_OPTIONS, barUm: 1 } };
}

// Keep real LUT, crop, Merge, geometry, PPTX and ZIP code. Record the leading pixel
// passed to the browser PNG encoder, then supply a tiny valid PNG to PptxGenJS.
function installCanvas(t: TestContext) {
  const encoded: number[][] = [], canvases: Canvas[] = [];
  class Canvas {
    width = 0;
    height = 0;
    pixel = [0, 0, 0];
    getContext() {
      return {
        canvas: this,
        putImageData: (image: ImageData) => { this.pixel = Array.from(image.data.subarray(0, 3)); },
        drawImage: (image: Canvas) => { this.pixel = this.pixel.map((n, i) => Math.min(255, n + image.pixel[i])); },
      };
    }
    toDataURL() {
      encoded.push([this.width, this.height, ...this.pixel]);
      return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAarVyFEAAAAASUVORK5CYII=';
    }
  }
  const before = { document: globalThis.document, ImageData: globalThis.ImageData };
  Object.assign(globalThis, {
    document: { createElement: () => { const c = new Canvas(); canvases.push(c); return c; } },
    ImageData: class { data: Uint8ClampedArray; constructor(w: number, h: number) { this.data = new Uint8ClampedArray(w * h * 4); } },
  });
  t.after(() => { Object.assign(globalThis, before); });
  return { encoded, checkReleased: () => assert.ok(canvases.every(c => c.width === 0)) };
}

async function slides(blob: Blob, wide = true) {
  assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const xml = (key: string) => new TextDecoder().decode(files[key]);
  if (wide) assert.match(xml('ppt/presentation.xml'), /<p:sldSz cx="12192000" cy="6858000"/);
  const count = Object.keys(files).filter(path => /^ppt\/slides\/slide\d+\.xml$/.test(path)).length;
  return Array.from({ length: count }, (_, i) => xml('ppt/slides/slide' + (i + 1) + '.xml'));
}

test('one field per slide keeps the crop, local LUT, enabled channels, Merge, editable labels and calibrated bars', async t => {
  const { encoded, checkReleased } = installCanvas(t);
  const sheet = sample(3);
  const before = structuredClone(sheet);
  const progress: number[][] = [];
  const pages = await slides(await panelPptxBlob(sheet, 1, (page, total) => {
    checkReleased();
    progress.push([page, total]);
  }));
  checkReleased();
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.equal(pages.length, 3);
  for (const [i, xml] of pages.entries()) {
    assert.match(xml, /name="Field title"/);
    assert.ok(xml.includes('<a:t>视野 ' + (i + 1) + ' &amp; A</a:t>'));
    assert.equal(xml.match(/<p:pic>/g)?.length, 3);
    for (const label of ['DAPI', 'EGFP', 'Merge']) assert.ok(xml.includes('<a:t>' + label + '</a:t>'));
    assert.doesNotMatch(xml, /<a:t>TD<\/a:t>/);
    assert.equal(xml.includes(' scale bar"'), i !== 2);
    assert.equal(xml.includes('<a:t>1 µm</a:t>'), i !== 2);
  }
  assert.deepEqual(encoded.slice(0, 3), [[8, 8, 100, 0, 0], [8, 8, 0, 101, 0], [8, 8, 100, 101, 0]]);
  assert.deepEqual(encoded[3], [16, 12, 0, 0, 0]);
  assert.deepEqual(encoded[8], [8, 8, 102, 103, 0]);
  assert.deepEqual(sheet, before);
});

test('paged slides preserve field order, partial last page, transposition, calibration and picture aspect ratios', async t => {
  installCanvas(t);
  const sheet = sample(5);
  sheet.options.background = 'black';
  sheet.options.transpose = true;
  sheet.fields[1].bindings = ['a', 'other', 'c'];
  for (const rows of [2, 3]) {
    const pages = await slides(await panelPptxBlob(sheet, rows));
    assert.equal(pages.length, Math.ceil(5 / rows));
    assert.match(pages[0], /name="Field 2, channel 2 \(missing\)"/);
    for (const [i, xml] of pages.entries()) {
      const group = sheet.fields.slice(i * rows, (i + 1) * rows);
      const labels = Array.from(xml.matchAll(/<a:t>(视野 [^<]+)<\/a:t>/g), m => m[1].replace('&amp;', '&'));
      assert.deepEqual(labels, group.map(f => f.name));
      assert.match(xml, /<p:bg>.*?<a:srgbClr val="000000"/);
      assert.equal(xml.match(/<p:pic>/g)?.length, group.length * 3 - (i === 0 ? 1 : 0));
      const widths = new Map<string, number>();
      for (const match of xml.matchAll(/name="(Field \d+, channel \d+(?: scale bar)?)"[^]*?<a:off x="(-?\d+)" y="(-?\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\/>/g)) {
        const [, name, left, top, w, h] = match;
        assert.ok(+left >= 0 && +top >= 0 && +left + +w <= 12192000 && +top + +h <= 6858000);
        const second = !i && name.startsWith('Field 2,');
        if (name.endsWith(' scale bar')) {
          const imageWidth = widths.get(name.replace(' scale bar', ''))!;
          assert.ok(Math.abs(+w / imageWidth - (second ? .125 : .25)) < .00001);
        } else {
          assert.ok(Math.abs(+w / +h - (second ? 4 / 3 : 1)) < .00001);
          widths.set(name, +w);
        }
      }
      assert.equal(widths.size, group.length * 3 - (i === 0 ? 1 : 0));
    }
  }
});

test('Merge-only slides respect hidden labels and reject empty selections', async t => {
  installCanvas(t);
  const sheet = sample(2);
  sheet.singles = false;
  sheet.options.labels = false;
  sheet.options.scaleBar = 'none';
  const [page] = await slides(await panelPptxBlob(sheet, 2));
  assert.equal(page.match(/<p:pic>/g)?.length, 2);
  assert.doesNotMatch(page, /<a:t>/);
  await assert.rejects(panelPptxBlob(sheet, 0), /每页/);
  await assert.rejects(panelPptxBlob({ ...sheet, fields: [] }, 1), /添加/);
  sheet.fields[0].bindings = ['missing', 'other', 'c'];
  await assert.rejects(panelPptxBlob(sheet, 2), /视野 1.*没有可显示/);
});

test('preview, hit targets and PowerPoint objects share widescreen coordinates including the title and scale bar', async t => {
  installCanvas(t);
  const sheet = sample(1);
  sheet.options.dpi = 1200;
  const figure = renderSheet(sheet);
  const layout = layoutPanelSlide(figure, 1);
  assert.equal(layout.options.dpi, 300);
  assert.equal(layout.width / layout.height, 16 / 9);
  const images: number[][] = [], text: string[] = [];
  const ctx = {
    fillRect() {}, strokeText() {}, scale() {},
    fillText(value: string) { text.push(value); },
    drawImage(_: unknown, ...args: number[]) { images.push(args); },
  };
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
  assert.equal(drawPanelPreview(figure, canvas, 1600, layout), layout);
  assert.deepEqual([canvas.width, canvas.height], [1600, 900]);
  const coords = (r: { x: number; y: number; width: number; height: number }) => [r.x, r.y, r.width, r.height];
  assert.deepEqual(images, layout.tiles.map(coords));
  assert.deepEqual(text, ['1 µm', 'DAPI', 'EGFP', 'Merge', sheet.fields[0].name]);
  const [xml] = await slides(await panelPptxBlob(sheet, 1));
  const rects = new Map<string, number[]>();
  for (const m of xml.matchAll(/<p:cNvPr id="\d+" name="([^"]+)"[^]*?<a:off x="(\d+)" y="(\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\/>/g)) {
    rects.set(m[1], m.slice(2).map(Number));
  }
  const check = (name: string, expected: number[]) => {
    const actual = rects.get(name);
    assert.ok(actual, name);
    assert.ok(expected.every((value, i) => Math.abs(value * 914400 / layout.options.dpi - actual[i]) <= 1), name);
  };
  for (const tile of layout.tiles) {
    const name = 'Field 1, channel ' + (tile.column + 1);
    check(name, coords(tile));
    if (tile.bar) {
      check(name + ' scale bar', coords(tile.bar));
      check(name + ' scale text', coords(tile.bar.label));
    }
  }
  layout.labels.forEach((l, i) => check(l.title ? 'Field title' : 'Label ' + (i + 1), coords(l)));
});

test('two-line notes reserve space outside the images for both row and column layouts, with or without original labels', t => {
  installCanvas(t);
  const sheet = sample(2);
  sheet.options.gapMm = 0;
  const expected = ['处理条件', '第一次实验', '时间点', '终点', 'Control', 'PBS', '0 h', '10 µM', '6 h', '重复'.repeat(45)];
  for (const transpose of [false, true]) for (const labels of [true, false]) {
    const fig = renderSheet({ ...sheet, options: { ...sheet.options, transpose, labels } });
    const plain = layoutPanel(fig);
    fig.rows[0].above = ' \n ';
    fig.options!.footer = '  ';
    const blank = layoutPanel(fig);
    assert.deepEqual(blank.labels, plain.labels);
    assert.deepEqual(blank.tiles, plain.tiles);
    assert.equal(blank.height, plain.height);
    fig.options!.header = '处理条件\r\n第一次实验';
    fig.options!.footer = '时间点\n终点';
    fig.rows[0].above = 'Control\nPBS';
    fig.rows[0].below = '0 h';
    fig.rows[1].above = '10 µM';
    fig.rows[1].below = '6 h\n' + '重复'.repeat(45);
    for (const layout of [layoutPanel(fig), layoutPanelSlide(fig, 2)]) {
      for (const text of expected) assert.equal(layout.labels.filter(l => l.text === text).length, 1);
      assert.equal(layout.labels.some(l => l.text === 'DAPI'), labels);
      for (const [i, l] of layout.labels.entries()) {
        assert.ok(l.x >= 0 && l.y >= 0 && l.x + l.width <= layout.width && l.y + l.height <= layout.height);
        for (const r of [...layout.tiles, ...layout.labels.slice(i + 1)]) {
          assert.ok(l.x + l.width <= r.x + 1e-6 || r.x + r.width <= l.x + 1e-6 ||
            l.y + l.height <= r.y + 1e-6 || r.y + r.height <= l.y + 1e-6, l.text + ' overlaps');
        }
      }
      for (const t of layout.tiles) {
        const above = layout.labels.find(l => l.text === (t.row ? '10 µM' : 'PBS'))!;
        const below = layout.labels.find(l => l.text === (t.row ? '6 h' : '0 h'))!;
        assert.ok(above.y + above.height < t.y && below.y > t.y + t.height);
        assert.ok(above.x <= t.x + 1e-6 && above.x + above.width >= t.x + t.width - 1e-6);
        if (t.bar) assert.ok(Math.abs(t.bar.width / t.width - (t.row ? .125 : .25)) < 1e-6);
      }
    }
  }
});

test('manual notes render on canvas, remain editable in SVG and PPTX, and repeat only the shared text on each page', async t => {
  installCanvas(t);
  const sheet = sample(2);
  sheet.options.header = 'Trial A & B\n观察';
  sheet.options.footer = 'End <24 h>';
  sheet.fields[0].above = '加药 1';
  sheet.fields[0].below = '30 min';
  sheet.fields[1].above = '加药 2';
  sheet.fields[1].below = '60 min';
  const figure = renderSheet(sheet);
  const drawn: string[] = [];
  const ctx = { fillRect() {}, scale() {}, drawImage() {}, strokeText() {}, fillText(s: string) { drawn.push(s); } };
  drawPanelPreview(figure, { getContext: () => ctx } as unknown as HTMLCanvasElement);
  const svg = await (await exportPanel(figure, 'svg')).text();
  const [whole] = await slides(await exportPanel(figure, 'pptx'), false);
  for (const text of ['Trial A & B', '观察', 'End <24 h>', '加药 1', '30 min', '加药 2', '60 min']) {
    const escaped = text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;');
    assert.ok(drawn.includes(text));
    assert.ok(svg.includes('>' + escaped + '</text>'));
    assert.ok(whole.includes('<a:t>' + escaped + '</a:t>'));
  }
  const pages = await slides(await panelPptxBlob(sheet, 1));
  for (const [i, page] of pages.entries()) {
    assert.match(page, /<a:t>Trial A &amp; B<\/a:t>/);
    assert.match(page, /<a:t>End &lt;24 h&gt;<\/a:t>/);
    assert.ok(page.includes('<a:t>加药 ' + (i + 1) + '</a:t>'));
    assert.ok(!page.includes('<a:t>加药 ' + (2 - i) + '</a:t>'));
    assert.ok(page.includes('<a:t>' + (i + 1) * 30 + ' min</a:t>'));
    assert.ok(page.includes('name="Field title"'));
  }
});
