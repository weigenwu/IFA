import { displayWindow, type ChannelData, type DisplayPreset } from './analysis.ts';
import type { LoadedImage } from './image.ts';
import { DEFAULT_PANEL_OPTIONS, type PanelOptions } from './panel-export.ts';
import { isTransmittedLight, PSEUDOCOLORS, suggestedColor } from './pseudocolors.ts';
import type { DisplayExclusion } from './roi-export.ts';

export type Crop = { x: number; y: number; side: number };
export type Display = { color: string; low: number; high: number; gamma: number };
export type Field = {
  image: LoadedImage; name: string; roi: Crop | null; pixelSizeUm: number | null;
  above?: string;
  below?: string;
  /** Unverified display fallback from the intensity viewer, never source calibration. */
  referencePixelSizeUm?: number;
  /** Original channel positions allow a saved crop to be reopened from the full acquisition. */
  sourceChannels?: { index: number; id: string }[];
  exclusions?: DisplayExclusion[];
  adjustments: (Display & { key: string })[];
  /** Key of the column for each source channel, independent of column order and editable names. */
  bindings: string[];
};
export type Column = Display & { key: string; name: string; enabled: boolean };
export type Sheet = {
  fields: Field[]; columns: Column[]; merge: boolean; singles: boolean; options: PanelOptions;
};
export const emptySheet: Sheet = { fields: [], columns: [], merge: true, singles: true, options: DEFAULT_PANEL_OPTIONS };
export const CAPTION_LENGTH = 100;
export function panelCaption(text: string) {
  const [first, ...rest] = text.replace(/\r\n?/g, '\n').split('\n');
  return (rest.length ? first + '\n' + rest.join(' ') : first).slice(0, CAPTION_LENGTH);
}

export function isRgb(image: LoadedImage) {
  return image.displayOnly && image.channels.map(c => c.id).join() === 'red,green,blue';
}

export function columnRange(image: LoadedImage, c: ChannelData, preset: DisplayPreset) {
  const scale = c.maxValue || 1;
  if (preset === 'raw' && c.integer) return { low: 0, high: 1 };
  const { min, max } = displayWindow(c, image.width, image.height, preset);
  if (!(max > min) || (c.integer && max > scale)) return { low: 0, high: 1 };
  return { low: min / scale, high: max / scale };
}

/** Never collapse unrelated markers because they use the same LUT. */
export function columnKey(label: string, bindings: string[]) {
  const base = label.toLowerCase().replace(/\s+/g, '').replace(/^c0+(\d+)$/, 'c$1');
  let key = base;
  for (let j = 2; bindings.includes(key); j++) key = base + '#' + j;
  return key;
}

export function appendFields(sheet: Sheet, imports: { image: LoadedImage; name: string }[]): Sheet {
  const columns = sheet.columns.slice();
  const fields = imports.map(({ image, name }) => {
    const bindings: string[] = [];
    image.channels.forEach((c, i) => {
      const label = c.label.trim() || 'C' + (i + 1);
      const key = columnKey(label, bindings);
      bindings.push(key);
      if (columns.some(col => col.key === key)) return;
      const color = suggestedColor(c.id, label, c.sourceColor, i);
      columns.push({
        key, name: label, color: c.sourceColor && /^#[0-9a-f]{6}$/i.test(c.sourceColor) ? c.sourceColor : PSEUDOCOLORS[color].css,
        enabled: !isTransmittedLight(c.id, label) || image.channels.length === 1, gamma: 1,
        ...columnRange(image, c, image.displayOnly && image.format !== '模拟荧光' ? 'raw' : 'imagej'),
      });
    });
    return { image, name, bindings, roi: null, pixelSizeUm: image.pixelSizeUm, adjustments: [] };
  });
  const all = sheet.fields.concat(fields);
  return { ...sheet, fields: all, columns, singles: sheet.fields.length ? sheet.singles : !all.every(f => isRgb(f.image)) };
}

export function displayedColumn(field: Field, column: Column) {
  const local = field.adjustments.find(d => d.key === column.key);
  return local ? { ...column, ...local } : column;
}

export function adjustDisplay(sheet: Sheet, row: number, index: number, patch: Partial<Display>, local: boolean) {
  const field = sheet.fields[row], column = sheet.columns[index];
  const { key, low, high, gamma, color } = { ...displayedColumn(field, column), ...patch };
  const next = { key, low, high, gamma, color };
  const fields = sheet.fields.map(f => {
    if (local && f !== field) return f;
    const adjustments = f.adjustments.filter(a => a.key !== key);
    if (local) adjustments.push(next);
    else if (adjustments.length === f.adjustments.length) return f;
    return { ...f, adjustments };
  });
  return { ...sheet, fields, columns: local ? sheet.columns : sheet.columns.map(c => c === column ? { ...c, ...next } : c) };
}

export function bindChannel(field: Field, column: string, source: number) {
  const bindings = field.bindings.slice();
  const prior = bindings.indexOf(column);
  if (prior >= 0) bindings[prior] = bindings[source];
  bindings[source] = column;
  return { ...field, bindings, adjustments: field.adjustments.filter(a => a.key !== field.bindings[source] && a.key !== column) };
}

export function moveItem<T>(items: T[], index: number, step: number) {
  const result = items.slice();
  result.splice(index + step, 0, ...result.splice(index, 1));
  return result;
}

export function validCrop(image: LoadedImage, crop: Crop) {
  return [crop.x, crop.y, crop.side].every(Number.isSafeInteger) && crop.x >= 0 && crop.y >= 0 && crop.side > 0 &&
    crop.x + crop.side <= image.width && crop.y + crop.side <= image.height;
}

function validExclusion(region: DisplayExclusion, image: LoadedImage) {
  if (!region || typeof region !== 'object' ||
    (region.channelId !== null && !image.channels.some(c => c.id === region.channelId))) return false;
  if ('rect' in region) {
    const rect = region.rect;
    return rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) &&
      rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 &&
      rect.x + rect.width <= image.width && rect.y + rect.height <= image.height;
  }
  return Number.isFinite(region.diameter) && region.diameter > 0 && region.diameter <= 64 &&
    Array.isArray(region.points) && region.points.length && region.points.every(p => p && Number.isFinite(p.x) &&
      Number.isFinite(p.y) && p.x >= 0 && p.y >= 0 && p.x < image.width && p.y < image.height);
}

/** Layout files contain display parameters and image identity, never the pixel buffers. */
export function serializeSheet(sheet: Sheet) {
  return JSON.stringify({ version: 'fluoroscope-panel-1', ...sheet, fields: sheet.fields.map(({ image, ...field }) =>
    ({ ...field, hash: image.hash, source: image.fileName, width: image.width, height: image.height })) }, null, 2);
}
export function restoreSheet(json: string, current: Sheet): Sheet {
  const saved = JSON.parse(json);
  const bad = () => new Error('排版文件无效，请选择本工具保存的 JSON。');
  const { columns, options: o, merge, singles } = saved;
  const validCaption = (value: unknown) => value === undefined ||
    (typeof value === 'string' && value.length <= CAPTION_LENGTH && panelCaption(value) === value);
  const within = (n: number, a: number, b: number) => Number.isFinite(n) && n >= a && n <= b;
  if (saved.version !== 'fluoroscope-panel-1' || !Array.isArray(saved.fields) || !saved.fields.length ||
    !Array.isArray(columns) || !columns.length || !o || typeof merge !== 'boolean' || typeof singles !== 'boolean' ||
    !validCaption(o.header) || !validCaption(o.footer) || (o.hideFieldNames !== undefined && typeof o.hideFieldNames !== 'boolean') ||
    !within(o.widthMm, 30, 500) || ![150, 300, 600, 1200].includes(o.dpi) || !within(o.fontPt, 4, 32) ||
    !within(o.gapMm, 0, 10) || !within(o.barUm, .001, 100000) || typeof o.labels !== 'boolean' || typeof o.transpose !== 'boolean' ||
    !['white', 'black'].includes(o.background) || !['none', 'last', 'all'].includes(o.scaleBar)) throw bad();
  const keys = new Set<string>();
  const validDisplay = (c: Display) => typeof c.color === 'string' && /^#[a-f0-9]{6}$/i.test(c.color) &&
    Number.isFinite(c.low) && Number.isFinite(c.high) && c.low < c.high && within(c.gamma, .2, 4);
  for (const c of columns) {
    if (!c || !c.key || typeof c.key !== 'string' || keys.has(c.key) || typeof c.name !== 'string' ||
      !validDisplay(c) || typeof c.enabled !== 'boolean') throw bad();
    keys.add(c.key);
  }
  const available = current.fields.slice();
  const fields = saved.fields.map((s: Field & { hash: string; source: string; width: number; height: number }) => {
    const { roi, bindings, name, pixelSizeUm, adjustments, sourceChannels, exclusions, referencePixelSizeUm } = s;
    if (sourceChannels !== undefined && (!Array.isArray(sourceChannels) || !sourceChannels.length ||
      sourceChannels.some(c => !c || !Number.isSafeInteger(c.index) || c.index < 0 || !c.id || typeof c.id !== 'string') ||
      new Set(sourceChannels.map(c => c.index)).size !== sourceChannels.length ||
      new Set(sourceChannels.map(c => c.id)).size !== sourceChannels.length)) throw bad();
    const matches = ({ image, sourceChannels: subset }: Field) =>
      image.hash === s.hash && image.width === s.width && image.height === s.height &&
      (image.fileName === s.source || (sourceChannels && image.sourceFiles.filter(f => !/\.txt$/i.test(f)).join(' + ') === s.source)) &&
      (sourceChannels ? sourceChannels.every(c => subset ? subset.some(a => a.index === c.index) : c.index < image.channels.length) : !subset);
    // Prefer a matching subset when the same file was added with different channels.
    const exact = sourceChannels ? available.findIndex(f => f.sourceChannels?.length === sourceChannels.length && matches(f)) : -1;
    const i = exact >= 0 ? exact : available.findIndex(matches);
    // Several saved crops can refer to a single re-imported full acquisition.
    const original = i >= 0 ? available.splice(i, 1)[0] : sourceChannels && current.fields.find(matches);
    if (!original) throw new Error('请先导入与排版匹配的原图或序列：' + s.source);
    const image = sourceChannels ? { ...original.image, fileName: s.source, channels: sourceChannels.map(({ index, id }) => {
      const position = original.sourceChannels?.findIndex(c => c.index === index) ?? index;
      const channel = original.image.channels[position];
      return channel.id === id ? channel : { ...channel, id };
    }) } : original.image;
    if (typeof name !== 'string' || !validCaption(s.above) || !validCaption(s.below) || (roi !== null && (!roi || !validCrop(image, roi))) ||
      (pixelSizeUm !== null && (!Number.isFinite(pixelSizeUm) || pixelSizeUm <= 0)) ||
      (referencePixelSizeUm !== undefined && (!Number.isFinite(referencePixelSizeUm) || referencePixelSizeUm <= 0)) ||
      (exclusions !== undefined && (!Array.isArray(exclusions) || exclusions.some(r => !validExclusion(r, image)))) ||
      !Array.isArray(bindings) || bindings.length !== image.channels.length || new Set(bindings).size !== bindings.length ||
      bindings.some(key => !keys.has(key)) || !Array.isArray(adjustments) ||
      adjustments.some(a => !a || !bindings.includes(a.key) || !validDisplay(a))) throw bad();
    const field: Field = { image, roi, name, pixelSizeUm, bindings, adjustments: adjustments.map(({ key, low, high, color, gamma }) => ({ key, low, high, color, gamma })) };
    if (sourceChannels) field.sourceChannels = sourceChannels;
    if (s.above !== undefined) field.above = s.above;
    if (s.below !== undefined) field.below = s.below;
    if (exclusions) field.exclusions = exclusions;
    if (referencePixelSizeUm) field.referencePixelSizeUm = referencePixelSizeUm;
    return field;
  });
  if (available.length) throw new Error('当前视野多于已保存的排版，请先移除多出的视野。');
  return { fields, columns, options: o, merge, singles };
}
