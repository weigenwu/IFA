import type { ChannelData } from './analysis.ts';
import { displayedColumn, type Column, type Field, type Sheet } from './panel-model.ts';
import type { PanelFigure, PanelLayout } from './panel-export.ts';
import { buildDisplayExclusionMask, displayExclusionsForChannel, type DisplayExclusion } from './roi-export.ts';

function canvas(w: number, h: number) {
  const element = document.createElement('canvas');
  element.width = w; element.height = h;
  const ctx = element.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('画布内存不足，请减少视野或降低输出分辨率。');
  return ctx;
}

// Sample the preview at pixel centres. For export, map every source pixel before high-quality resampling.
export function renderPlane(out: Uint8ClampedArray, width: number, height: number, channel: ChannelData, column: Column,
  stride: number, region: { x: number; y: number; width: number; height: number }, exclusions?: readonly DisplayExclusion[]) {
  const mask = exclusions?.length ? buildDisplayExclusionMask(stride, channel.data.length / stride,
    displayExclusionsForChannel(exclusions, channel.id)) : null;
  const color = parseInt(column.color.slice(1), 16);
  const r = color >> 16, g = color >> 8 & 255, b = color & 255;
  const min = column.low * channel.maxValue;
  const gain = 1 / ((column.high - column.low) * channel.maxValue);
  const sx = region.width / width, sy = region.height / height;
  let k = 0;
  for (let y = 0; y < height; y++) {
    const start = (region.y + Math.floor((y + .5) * sy)) * stride + region.x;
    for (let x = 0; x < width; x++) {
      const source = start + Math.floor((x + .5) * sx);
      const normalized = mask?.[source] ? 0 : Math.max(0, Math.min(1, (channel.data[source] - min) * gain));
      const value = column.gamma === 1 ? normalized : normalized ** (1 / column.gamma);
      out[k++] = r * value; out[k++] = g * value; out[k++] = b * value; out[k++] = 255;
    }
  }
}

function fieldTiles(field: Field, columns: Column[], singles: boolean, merge: boolean, maxSide: number, full: boolean, raw = false) {
  const { image, roi, bindings } = field;
  const region = roi ? { x: roi.x, y: roi.y, width: roi.side, height: roi.side } : { x: 0, y: 0, width: image.width, height: image.height };
  const scale = Math.min(1, maxSide / Math.max(region.width, region.height));
  const w = Math.max(1, Math.round(region.width * scale)), h = Math.max(1, Math.round(region.height * scale));
  const rw = full ? region.width : w, rh = full ? region.height : h;
  const cells: (HTMLCanvasElement | null)[] = [];
  const merged = merge ? canvas(rw, rh) : null;
  if (merged) merged.globalCompositeOperation = 'lighter';
  const resize = (source: HTMLCanvasElement) => {
    if (rw === w && rh === h) return source;
    const target = canvas(w, h);
    target.imageSmoothingQuality = 'high';
    target.drawImage(source, 0, 0, w, h);
    source.width = 0;
    return target.canvas;
  };
  let hasImage = false;
  const pixels = new ImageData(rw, rh);
  for (const column of columns) {
    const channel = image.channels[bindings.indexOf(column.key)];
    if (!channel) {
      if (singles) cells.push(null);
      continue;
    }
    hasImage = true;
    const plane = canvas(rw, rh);
    const display = raw ? { ...column, color: '#ffffff', low: 0, high: 1, gamma: 1 } : displayedColumn(field, column);
    renderPlane(pixels.data, rw, rh, channel, display, image.width, region, raw ? undefined : field.exclusions);
    plane.putImageData(pixels, 0, 0);
    merged?.drawImage(plane.canvas, 0, 0);
    if (singles) cells.push(resize(plane.canvas));
    else plane.canvas.width = 0;
  }
  if (merged) cells.push(hasImage ? resize(merged.canvas) : null);
  return { cells, sourceWidth: region.width, sourceHeight: region.height };
}

export function fullField(field: Field, columns: Column[]) {
  return fieldTiles({ ...field, roi: null }, columns.filter(c => c.enabled), false, true, 1600, false).cells[0];
}

export function adjustmentPreview(field: Field, column: Column, raw: boolean) {
  return fieldTiles({ ...field, roi: null }, [column], true, false, 1800, false, raw).cells[0];
}

type CachedRow = { field: Field; pixels: ReturnType<typeof fieldTiles> };

/** Reuse only the last visible page while typing notes. Exports always render fresh pixels. */
export function createPreviewRenderer() {
  let previous = new WeakMap<Field['bindings'], CachedRow>();
  let prevColumns: Column[] | undefined, prevFlags = '';
  return (sheet: Sheet) => {
    const flags = [sheet.singles, sheet.merge, sheet.fields.length].join();
    const next = new WeakMap<Field['bindings'], CachedRow>();
    const figure = renderSheet(sheet, undefined, (field, draw) => {
      const old = prevColumns === sheet.columns && prevFlags === flags ? previous.get(field.bindings) : null;
      const pixels = old && field.image === old.field.image && field.roi === old.field.roi &&
        field.adjustments === old.field.adjustments && field.exclusions === old.field.exclusions
        ? old.pixels : draw();
      next.set(field.bindings, { field, pixels });
      return pixels;
    });
    previous = next; prevColumns = sheet.columns; prevFlags = flags;
    return figure;
  };
}

export function renderSheet(sheet: Sheet, target?: PanelLayout,
  preview?: (field: Field, draw: () => CachedRow['pixels']) => CachedRow['pixels']): PanelFigure {
  const columns = sheet.columns.filter(c => c.enabled);
  if (!columns.length) throw new Error('请至少启用一个通道。');
  if (!sheet.merge && !sheet.singles) throw new Error('请选择单通道或 Merge。');
  const labels = sheet.singles ? columns.map(c => c.name) : [];
  if (sheet.merge) labels.push('Merge');
  const cap = Math.min(620, Math.floor(Math.sqrt(8_000_000 / (sheet.fields.length * labels.length))));
  if (target && target.tiles.reduce((sum, t) => sum + t.width * t.height, 0) > 64_000_000) {
    throw new Error('组图过大，请降低 DPI、缩小总宽或分批导出。');
  }
  const rows = sheet.fields.map((field, i) => {
    const tile = target?.tiles.find(t => t.row === i);
    const draw = () => fieldTiles(field, columns, sheet.singles, sheet.merge,
      tile ? Math.ceil(Math.max(tile.width, tile.height)) : cap, !!target);
    const row = !target && preview ? preview(field, draw) : draw();
    return { ...row, label: sheet.options.hideFieldNames ? '' : field.name, above: field.above, below: field.below,
      pixelSizeUm: field.pixelSizeUm ?? field.referencePixelSizeUm ?? null };
  });
  return { columns: labels, rows, options: sheet.options };
}
