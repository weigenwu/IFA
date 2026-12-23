import type PptxGenJS from 'pptxgenjs';

/** Print geometry is computed once in output pixels and shared by all renderers. */
export interface PanelOptions {
  widthMm: number;
  dpi: number;
  gapMm: number;
  fontPt: number;
  background: 'white' | 'black';
  transpose: boolean;
  labels: boolean;
  hideFieldNames?: boolean;
  header?: string;
  footer?: string;
  scaleBar: 'none' | 'last' | 'all';
  barUm: number;
}
export const DEFAULT_PANEL_OPTIONS: PanelOptions = {
  widthMm: 183, dpi: 300, gapMm: .8, fontPt: 8, background: 'white',
  transpose: false, labels: true, scaleBar: 'last', barUm: 20,
};

export interface PanelRow {
  label: string;
  above?: string;
  below?: string;
  cells: (HTMLCanvasElement | null)[];
  /** Horizontal calibration and pixel dimensions of the ROI *before* preview downsampling. */
  pixelSizeUm?: number | null;
  sourceWidth?: number;
  sourceHeight?: number;
}
export interface PanelFigure {
  columns: string[];
  rows: PanelRow[];
  options?: Partial<PanelOptions>;
}
export type PanelFormat = 'png' | 'jpg' | 'tiff' | 'svg' | 'pptx';

interface Rect { x: number; y: number; width: number; height: number }
interface Label extends Rect { text: string; font: number; align: 'right' | 'center'; title?: boolean; bold?: boolean }
interface ScaleBar extends Rect { label: Label; outline: number }
export interface PanelTile extends Rect {
  row: number;
  column: number;
  bar?: ScaleBar;
}
export interface PanelLayout {
  width: number; height: number; widthMm: number; heightMm: number;
  options: PanelOptions;
  tiles: PanelTile[];
  labels: Label[];
  warnings: string[];
  paper: string; ink: string;
}

const positive = (n?: number | null): n is number => n != null && Number.isFinite(n) && n > 0;
// Use a conservative, deterministic fit for Latin and CJK labels, even when fonts
// are not ready. Text stays editable, without converting glyphs to outlines.
function textEm(text: string) {
  let em = 0;
  for (const c of text) em += /[^\u0000-\u00ff]|[MW@%]/.test(c) ? 1.05 : /[il.\s]/.test(c) ? .34 : .7;
  return Math.max(1, em);
}
function label(text: string, x: number, centerY: number, width: number, font: number, align: Label['align'] = 'center'): Label {
  font = Math.min(font, width / textEm(text));
  const height = font * 1.3;
  return { text, x, y: centerY - height / 2, width, height, font, align };
}

// Give each deliberate line a separate editable text object. All lines of one
// caption share the same size, fitted to the longest line before reserving space.
function caption(value: string | undefined, x: number, width: number, size: number, bold = false) {
  const lines = (value ?? '').split(/\r\n?|\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length) return { height: 0, labels: [] };
  const font = Math.min(size, width / (Math.max(...lines.map(textEm)) * (bold ? 1.08 : 1)));
  const step = font * 1.4, pad = font * .22;
  return {
    height: step * lines.length + 2 * pad,
    labels: lines.map((line, i) => ({ ...label(line, x, pad + step * (i + .5), width, font), bold })),
  };
}

// A transposed grid shares space across all columns. Align shorter captions
// toward the images so a blank line in one column never moves another column.
function placeCaptions(labels: Label[], items: ReturnType<typeof caption>[], y: number, above = false) {
  const height = Math.max(...items.map(item => item.height));
  for (const item of items) {
    const top = y + (above ? height - item.height : 0);
    for (const l of item.labels) labels.push({ ...l, y: top + l.y });
  }
  return height;
}

function scaleBar(tile: PanelTile, row: PanelRow, options: PanelOptions, warn: (reason: string) => void): ScaleBar | undefined {
  if (!positive(row.pixelSizeUm) || !positive(row.sourceWidth)) {
    warn('缺少像素标定或原始裁剪宽度，已省略标尺');
    return;
  }
  const width = tile.width * options.barUm / (row.pixelSizeUm * row.sourceWidth);
  const unit = options.dpi / 25.4;
  const margin = Math.min(1.35 * unit, tile.width * .06, tile.height * .08);
  const height = Math.min(.45 * unit, tile.height * .03);
  const outline = height * .24;
  if (width > tile.width - 2 * margin) {
    warn('标尺过长，已省略，请减小标尺长度');
    return;
  }
  if (!positive(width) || width < 1 || height < 1) {
    warn('标尺小于一个输出像素，已省略，请提高分辨率');
    return;
  }
  const x = tile.x + tile.width - margin - width;
  const y = tile.y + tile.height - margin - height;
  const text = options.barUm + ' µm';
  const font = Math.min(options.fontPt * options.dpi / 72 * .85, tile.height * .14);
  const textWidth = Math.min(font * textEm(text), tile.width - 2 * margin);
  const left = Math.max(tile.x + margin, Math.min(x + (width - textWidth) / 2, tile.x + tile.width - margin - textWidth));
  const caption = label(text, left, y - font * .8, textWidth, font);
  return { x, y, width, height, outline, label: caption };
}

export function layoutPanel(figure: PanelFigure): PanelLayout {
  return layoutGrid(figure, false);
}

function layoutGrid(figure: PanelFigure, fieldAsTitle: boolean): PanelLayout {
  const options = { ...DEFAULT_PANEL_OPTIONS, ...figure.options };
  const { widthMm, dpi, gapMm, fontPt, scaleBar: bars, transpose } = options;
  if (!positive(widthMm) || !positive(dpi) || !Number.isInteger(dpi) || dpi > 65535 ||
      !positive(fontPt) || !Number.isFinite(gapMm) || gapMm < 0 ||
      (bars !== 'none' && !positive(options.barUm))) throw new Error('请检查组图尺寸、分辨率、间距、字号和标尺长度。');
  const { rows, columns } = figure;
  if (!columns.length || !rows.length || !rows.some(row => row.cells.some(Boolean))) throw new Error('请先添加组图图像。');
  const fieldNames = rows.map(row => row.label);
  const top = transpose ? fieldNames : columns;
  const side = transpose ? columns : fieldNames;
  const warnings: string[] = [];
  const aspects = rows.map((row, i) => {
    const first = row.cells.find(Boolean);
    if (row.cells.length !== columns.length || row.cells.some(cell => cell && (!positive(cell.width) || !positive(cell.height)))) {
      throw new Error('视野 ' + (i + 1) + ' 的图像尺寸或通道数有误。');
    }
    if (row.cells.some(cell => !cell)) warnings.push((row.label || '视野 ' + (i + 1)) + ' 的缺失通道已留空。');
    const aspect = positive(row.sourceWidth) && positive(row.sourceHeight)
      ? row.sourceWidth / row.sourceHeight : first ? first.width / first.height : 1;
    // A downsampled preview may differ by a pixel because of rounding.
    if (row.cells.some(cell => cell && Math.abs(cell.width - aspect * cell.height) > 1 + aspect)) {
      throw new Error('视野 ' + (i + 1) + ' 各通道宽高比不一致，请检查裁剪范围。');
    }
    return aspect;
  });
  const unit = dpi / 25.4;
  const width = Math.round(widthMm * unit);
  const margin = 1.5 * unit, gap = gapMm * unit, font = fontPt * dpi / 72;
  const showSide = options.labels && !fieldAsTitle && side.some(Boolean);
  const showTop = options.labels && top.some(Boolean);
  const sideWidth = showSide ? Math.min(width * .23, Math.max(...side.map(textEm)) * font) : 0;
  const left = margin + (showSide ? sideWidth + font * .55 : 0);
  const available = width - left - margin - (top.length - 1) * gap;
  const span = available / (transpose ? aspects.reduce((a, b) => a + b, 0) : top.length);
  const widths = top.map((_, i) => transpose ? span * aspects[i] : span);
  const heights = side.map((_, i) => transpose ? span : span / aspects[i]);
  if (!Number.isSafeInteger(width) || [...widths, ...heights].some(n => !Number.isFinite(n) || n < 1)) {
    throw new Error('组图空间不足，请增大总宽度、减少通道或缩小间距。');
  }
  const dark = options.background === 'black';
  const labels: Label[] = [], tiles: PanelTile[] = [];
  const lastCells = rows.map(row => row.cells.map(Boolean).lastIndexOf(true));
  const header = caption(options.header, margin, width - 2 * margin, font * 1.22, true);
  const footer = caption(options.footer, margin, width - 2 * margin, font * .95);
  const topY = margin + placeCaptions(labels, [header], margin);
  let y = topY + (showTop ? 1.55 * font : 0);
  const above: ReturnType<typeof caption>[] = [], below: ReturnType<typeof caption>[] = [];
  let fieldX = left;
  rows.forEach((row, i) => {
    const fieldWidth = transpose ? widths[i] : width - margin - left;
    above.push(caption(row.above, fieldX, fieldWidth, font, true));
    below.push(caption(row.below, fieldX, fieldWidth, font * .95));
    if (transpose) fieldX += fieldWidth + gap;
  });
  if (transpose) y += placeCaptions(labels, above, y, true);
  for (let i = 0; i < side.length; i++) {
    if (!transpose) y += placeCaptions(labels, [above[i]], y, true);
    let x = left;
    if (showSide && side[i]) labels.push(label(side[i], margin, y + heights[i] / 2, sideWidth, Math.min(font, heights[i] * .72), 'right'));
    for (let j = 0; j < top.length; j++) {
      if (!i && showTop && top[j]) labels.push(label(top[j], x, topY + font * .65, widths[j], font));
      const row = transpose ? j : i, column = transpose ? i : j;
      const tile: PanelTile = { x, y, width: widths[j], height: heights[i], row, column };
      if (rows[row].cells[column] && (bars === 'all' || (bars === 'last' && column === lastCells[row]))) {
        tile.bar = scaleBar(tile, rows[row], options, reason => {
          const warning = (rows[row].label || '视野 ' + (row + 1)) + ' ' + reason + '。';
          if (!warnings.includes(warning)) warnings.push(warning);
        });
      }
      tiles.push(tile);
      x += widths[j] + gap;
    }
    y += heights[i];
    if (!transpose) y += placeCaptions(labels, [below[i]], y);
    if (i + 1 < side.length) y += gap;
  }
  if (transpose) y += placeCaptions(labels, below, y);
  y += placeCaptions(labels, [footer], y);
  const height = Math.ceil(y + margin);
  if (!Number.isSafeInteger(height)) throw new Error('组图高度过大，请减少视野。');
  return { width, height, widthMm, heightMm: height / unit, options, tiles, labels, warnings,
    paper: dark ? '#000000' : '#ffffff', ink: dark ? '#ffffff' : '#111111' };
}

/** A single 16:9 page in slide pixels, shared by preview, hit testing and editable PPTX output. */
export function layoutPanelSlide(figure: PanelFigure, perSlide: number): PanelLayout {
  for (const row of figure.rows) {
    if (!row.cells.some(Boolean)) throw new Error('视野“' + row.label + '”没有可显示的通道，请检查通道选择。');
  }
  const options = { ...DEFAULT_PANEL_OPTIONS, ...figure.options };
  const title = perSlide === 1 && figure.rows.length === 1 && options.labels && !options.transpose ? figure.rows[0].label : '';
  let grid = layoutGrid(figure, !!title);
  const dpi = Math.min(300, options.dpi);
  const width = 40 / 3 * dpi, height = 7.5 * dpi, margin = .24 * dpi;
  const titleHeight = title ? .65 * dpi : 0;
  const fit = (l: PanelLayout) => Math.min((width - 2 * margin) / l.width, (height - 2 * margin - titleHeight) / l.height);
  // Enlarge print-sized labels when a tall grid is fitted to a slide.
  const minFontPt = 14 * dpi / (fit(grid) * options.dpi);
  if (options.fontPt < minFontPt) {
    grid = layoutGrid({ ...figure, options: { ...options, fontPt: minFontPt } }, !!title);
  }
  const scale = fit(grid);
  const left = (width - grid.width * scale) / 2, top = (height - grid.height * scale + titleHeight) / 2;
  const box = (r: Rect) => ({ x: left + r.x * scale, y: top + r.y * scale, width: r.width * scale, height: r.height * scale });
  const text = (l: Label) => ({ ...l, ...box(l), font: l.font * scale });
  const labels = grid.labels.map(text);
  if (title) {
    const heading = label(title, margin, top - titleHeight / 2 - .05 * dpi, width - 2 * margin, 25 * dpi / 72);
    labels.push({ ...heading, title: true });
  }
  const tiles = grid.tiles.map(t => ({ ...t, ...box(t), bar: t.bar ? {
    ...box(t.bar), outline: t.bar.outline * scale, label: text(t.bar.label),
  } : undefined }));
  const widthMm = width * 25.4 / dpi;
  return { ...grid, width, height, widthMm, heightMm: height * 25.4 / dpi,
    options: { ...grid.options, dpi, widthMm }, tiles, labels };
}

const anchorX = (l: Label) => l.x + l.width * (l.align === 'right' ? 1 : .5);
const baseline = (l: Label) => l.y + l.height / 2 + l.font * .34;
const missingInk = (layout: PanelLayout) => layout.options.background === 'black' ? '#333333' : '#dddddd';

function paint(figure: PanelFigure, layout: PanelLayout, canvas: HTMLCanvasElement, scale: number) {
  canvas.width = Math.max(1, Math.round(layout.width * scale));
  canvas.height = Math.max(1, Math.round(layout.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建组图画布，请减小尺寸。');
  ctx.fillStyle = layout.paper;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  ctx.imageSmoothingQuality = 'high';
  const drawLabel = (l: Label, bar = false) => {
    ctx.font = (l.title || l.bold ? 'bold ' : '') + l.font + 'px Arial, sans-serif';
    ctx.textAlign = l.align;
    if (bar) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = l.font * .15;
      ctx.strokeStyle = '#000000';
      ctx.strokeText(l.text, anchorX(l), baseline(l), l.width);
    }
    ctx.fillStyle = bar ? '#ffffff' : layout.ink;
    ctx.fillText(l.text, anchorX(l), baseline(l), l.width);
  };
  for (const t of layout.tiles) {
    const image = figure.rows[t.row].cells[t.column];
    if (!image) {
      ctx.strokeStyle = missingInk(layout);
      ctx.lineWidth = layout.options.dpi / 144;
      ctx.strokeRect(t.x, t.y, t.width, t.height);
      continue;
    }
    ctx.drawImage(image, t.x, t.y, t.width, t.height);
    const b = t.bar;
    if (b) {
      ctx.fillStyle = '#000000';
      ctx.fillRect(b.x - b.outline, b.y - b.outline, b.width + b.outline * 2, b.height + b.outline * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(b.x, b.y, b.width, b.height);
      drawLabel(b.label, true);
    }
  }
  layout.labels.forEach(l => drawLabel(l));
}

/** Draw directly, without encodings, data URLs, or decoding an intermediate SVG. */
export function drawPanelPreview(figure: PanelFigure, canvas: HTMLCanvasElement, maxSide = 1800, layout = layoutPanel(figure)): PanelLayout {
  if (!positive(maxSide)) throw new Error('预览尺寸无效。');
  paint(figure, layout, canvas, Math.min(1, maxSide / Math.max(layout.width, layout.height)));
  return layout;
}

function tilePng(image: HTMLCanvasElement) {
  const data = image.toDataURL('image/png');
  if (!data.startsWith('data:image/png;base64,')) throw new Error('图像编码失败，请减小尺寸。');
  return data;
}
const xml = (text: string) => text.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const n = (num: number) => Number(num.toFixed(5));
const geometry = (r: Rect) => 'x="' + n(r.x) + '" y="' + n(r.y) + '" width="' + n(r.width) + '" height="' + n(r.height) + '"';

function svgPanel(figure: PanelFigure, layout: PanelLayout) {
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="' + layout.widthMm +
      'mm" height="' + n(layout.heightMm) + 'mm" viewBox="0 0 ' + layout.width + ' ' + layout.height + '">',
    '<rect width="100%" height="100%" fill="' + layout.paper + '"/>',
  ];
  const addLabel = (l: Label, bar = false) => {
    parts.push('<text x="' + n(anchorX(l)) + '" y="' + n(baseline(l)) + '" text-anchor="' +
      (l.align === 'right' ? 'end' : 'middle') + '" font-family="Arial, sans-serif" font-size="' + n(l.font) +
      '" fill="' + (bar ? '#ffffff' : layout.ink) + '"' +
      (l.bold ? ' font-weight="bold"' : '') +
      (bar ? ' paint-order="stroke fill" stroke="#000000" stroke-width="' + n(l.font * .15) + '" stroke-linejoin="round"' : '') +
      '>' + xml(l.text) + '</text>');
  };
  for (const t of layout.tiles) {
    const image = figure.rows[t.row].cells[t.column];
    parts.push('<g id="field-' + (t.row + 1) + '-channel-' + (t.column + 1) + '">');
    if (image) parts.push('<image ' + geometry(t) + ' preserveAspectRatio="none" xlink:href="' + tilePng(image) + '"/>');
    else parts.push('<rect ' + geometry(t) + ' fill="none" stroke="' + missingInk(layout) + '" stroke-width="' + n(layout.options.dpi / 144) + '"/>');
    const b = t.bar;
    if (b) {
      parts.push('<rect ' + geometry(b) + ' fill="#ffffff" stroke="#000000" stroke-width="' + n(b.outline * 2) + '" paint-order="stroke fill"/>');
      addLabel(b.label, true);
    }
    parts.push('</g>');
  }
  layout.labels.forEach(l => addLabel(l));
  parts.push('</svg>');
  return new Blob(parts, { type: 'image/svg+xml;charset=utf-8' });
}

async function pptxPanel(figure: PanelFigure, layout: PanelLayout) {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const pptx = new PptxGenJS();
  const inch = Math.min(1 / layout.options.dpi, 50 / Math.max(layout.width, layout.height));
  pptx.defineLayout({ name: 'FLUORESCENCE', width: layout.width * inch, height: layout.height * inch });
  pptx.layout = 'FLUORESCENCE';
  pptx.author = 'FluoroScope';
  pptx.title = '荧光组图';
  addPanelSlide(pptx, figure, layout, inch);
  return writePanelPptx(pptx);
}

/** Both the print-sized slide and the paged deck use the same editable artwork. */
export function addPanelSlide(pptx: PptxGenJS, figure: PanelFigure, layout: PanelLayout, inch: number) {
  const slide = pptx.addSlide();
  slide.background = { color: layout.paper.slice(1) };
  const box = (r: Rect) => ({ x: r.x * inch, y: r.y * inch, w: r.width * inch, h: r.height * inch });
  const addText = (l: Label, name: string, bar = false) => {
    slide.addText(l.text, { ...box(l), fontFace: 'Arial', fontSize: l.font * inch * 72, bold: l.title || l.bold,
      color: bar ? 'FFFFFF' : layout.ink.slice(1), align: l.align, valign: 'middle',
      ...(bar ? { outline: { color: '000000', size: l.font * inch * 72 * .055 } } : {}),
      margin: 0, wrap: false, fit: 'shrink', paraSpaceBefore: 0, paraSpaceAfter: 0,
      isTextBox: true, objectName: name });
  };
  for (const t of layout.tiles) {
    const image = figure.rows[t.row].cells[t.column];
    const name = 'Field ' + (t.row + 1) + ', channel ' + (t.column + 1);
    if (image) slide.addImage({ ...box(t), data: tilePng(image), altText: name, objectName: name });
    else slide.addShape(pptx.ShapeType.rect, { ...box(t), fill: { color: layout.paper.slice(1), transparency: 100 },
      line: { color: missingInk(layout).slice(1), width: .5 }, objectName: name + ' (missing)' });
    const b = t.bar;
    if (b) {
      slide.addShape(pptx.ShapeType.rect, { ...box(b), fill: { color: 'FFFFFF' },
        line: { color: '000000', width: b.outline * inch * 72 }, objectName: name + ' scale bar' });
      addText(b.label, name + ' scale text', true);
    }
  }
  layout.labels.forEach((l, i) => addText(l, l.title ? 'Field title' : 'Label ' + (i + 1)));
}

export async function writePanelPptx(pptx: PptxGenJS) {
  const output = await pptx.write({ outputType: 'arraybuffer', compression: true });
  if (!(output instanceof ArrayBuffer)) throw new Error('PPT 文件生成失败。');
  return new Blob([output], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
}

// Browsers normally encode canvas output at 96 dpi. Patch the density fields only,
// leaving the browser's encoded pixels untouched.
export function withPanelDpi(input: Uint8Array, format: 'png' | 'jpg', dpi: number): Uint8Array<ArrayBuffer> {
  const error = new Error('图片编码无效，无法写入分辨率。');
  if (!Number.isInteger(dpi) || dpi <= 0 || dpi > 65535) throw error;
  if (format === 'jpg') {
    if (input[0] !== 255 || input[1] !== 216) throw error;
    const jfif = [255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0];
    const exists = input.length >= 20 && input[2] === 255 && input[3] === 224 &&
      jfif.slice(4, 9).every((b, i) => input[6 + i] === b);
    const output = new Uint8Array(input.length + (exists ? 0 : jfif.length));
    if (exists) output.set(input);
    else {
      output.set(input.subarray(0, 2));
      output.set(jfif, 2);
      output.set(input.subarray(2), 2 + jfif.length);
    }
    const view = new DataView(output.buffer);
    output[13] = 1;
    view.setUint16(14, dpi);
    view.setUint16(16, dpi);
    return output;
  }
  if (![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => input[i] === b)) throw error;
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const chunk = new Uint8Array(21);
  const data = new DataView(chunk.buffer);
  data.setUint32(0, 9);
  data.setUint32(4, 0x70485973); // pHYs
  data.setUint32(8, Math.round(dpi / .0254));
  data.setUint32(12, Math.round(dpi / .0254));
  chunk[16] = 1;
  let crc = 0xffffffff;
  for (const b of chunk.subarray(4, 17)) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  data.setUint32(17, ~crc);
  const output = new Uint8Array(input.length + chunk.length);
  output.set(input.subarray(0, 8));
  let dest = 8;
  for (let pos = 8; pos < input.length;) {
    if (pos + 12 > input.length) throw error;
    const end = pos + 12 + view.getUint32(pos);
    const tag = view.getUint32(pos + 4);
    if (end > input.length || (pos === 8 && tag !== 0x49484452)) throw error;
    if (tag !== 0x70485973) {
      output.set(input.subarray(pos, end), dest);
      dest += end - pos;
      if (pos === 8) { output.set(chunk, dest); dest += chunk.length; }
    }
    pos = end;
  }
  return output.subarray(0, dest);
}

/** Baseline little-endian, uncompressed RGB TIFF. No alpha, EXIF, or fabricated microscope calibration. */
export function encodePanelTiff(rgba: Uint8ClampedArray, width: number, height: number, dpi: number): ArrayBuffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || rgba.length !== width * height * 4 ||
      !Number.isInteger(dpi) || dpi <= 0) throw new Error('TIFF 组图尺寸或分辨率无效。');
  const tags = 13;
  const bits = 8 + 2 + tags * 12 + 4, density = bits + 6, pixels = density + 8;
  const size = width * height * 3;
  const buffer = new ArrayBuffer(pixels + size);
  const data = new DataView(buffer);
  const u16 = (pos: number, value: number) => data.setUint16(pos, value, true);
  const u32 = (pos: number, value: number) => data.setUint32(pos, value, true);
  u16(0, 0x4949); u16(2, 42); u32(4, 8); u16(8, tags);
  let offset = 10;
  const tag = (id: number, type: number, value: number, count = 1) => {
    u16(offset, id); u16(offset + 2, type); u32(offset + 4, count); u32(offset + 8, value);
    offset += 12;
  };
  tag(256, 4, width); tag(257, 4, height); tag(258, 3, bits, 3);
  tag(259, 3, 1); tag(262, 3, 2); tag(273, 4, pixels); tag(277, 3, 3);
  tag(278, 4, height); tag(279, 4, size); tag(282, 5, density);
  tag(283, 5, density); tag(284, 3, 1); tag(296, 3, 2);
  u16(bits, 8); u16(bits + 2, 8); u16(bits + 4, 8);
  u32(density, dpi); u32(density + 4, 1);
  const rgb = new Uint8Array(buffer, pixels);
  for (let i = 0, j = 0; i < rgba.length; i += 4) {
    rgb[j++] = rgba[i]; rgb[j++] = rgba[i + 1]; rgb[j++] = rgba[i + 2];
  }
  return buffer;
}

export async function exportPanel(figure: PanelFigure, format: PanelFormat): Promise<Blob> {
  const layout = layoutPanel(figure);
  if (format === 'svg') return svgPanel(figure, layout);
  if (format === 'pptx') return pptxPanel(figure, layout);
  const { width, height, options: { dpi } } = layout;
  if (width > 32767 || height > 32767 || width * height > 64_000_000) {
    throw new Error('组图超过 6400 万像素或单边过长，请降低 DPI、减小总宽度或改用 SVG。');
  }
  const canvas = document.createElement('canvas');
  try {
    paint(figure, layout, canvas, 1);
    if (format === 'tiff') {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法读取组图画布。');
      const rgba = ctx.getImageData(0, 0, width, height).data;
      return new Blob([encodePanelTiff(rgba, width, height, dpi)], { type: 'image/tiff' });
    }
    const type = format === 'jpg' ? 'image/jpeg' : 'image/png';
    const encoded = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, .98));
    if (!encoded || encoded.type !== type) throw new Error('图片编码失败，请减小尺寸后重试。');
    const bytes = withPanelDpi(new Uint8Array(await encoded.arrayBuffer()), format, dpi);
    return new Blob([bytes], { type });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
