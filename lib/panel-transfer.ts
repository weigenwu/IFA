import type { LoadedImage } from './image.ts';
import { panelSourceInfo } from './panel-import.ts';
import { columnKey, emptySheet, validCrop, type Crop, type Field, type Sheet } from './panel-model.ts';
import { resolveDisplayRange, type DisplayExclusion, type NormalizedRgb } from './roi-export.ts';

export type IntensityTransfer = {
  image: LoadedImage;
  channels: {
    id: string;
    name: string;
    color: NormalizedRgb;
    displayMin?: number;
    displayMax?: number;
    displayFloor?: number;
  }[];
  blackPoint: number;
  roi: Crop | null;
  pixelSizeUm: number | null;
  referencePixelSizeUm?: number | null;
  scaleBarUm: number;
  showScaleBar: boolean;
  exclusions: readonly DisplayExclusion[];
};

function colorHex(rgb: NormalizedRgb) {
  return '#' + rgb.map(n => Math.round(255 * n).toString(16).padStart(2, '0')).join('');
}

/** Snapshot display parameters only. Share the selected, immutable source buffers, so
 * another crop from this acquisition does not duplicate the raw microscopy data. */
export function addIntensityField(sheet: Sheet, input: IntensityTransfer): Sheet {
  const { image, roi, channels, pixelSizeUm, referencePixelSizeUm } = input;
  if (!channels.length) throw new Error('请先勾选要加入组图的通道。');
  if (roi && !validCrop(image, roi)) throw new Error('请在图像内选择正方形裁剪区域。');
  if (sheet.fields[0]?.image.format === '模拟荧光') sheet = emptySheet;
  const columns = sheet.columns.slice();
  const sources = image.sourceFiles.map(panelSourceInfo);
  const grouped = sources.length === image.channels.length && sources.every(s => s.marker && s.field === sources[0].field);
  const stem = (grouped && sources[0].field) || sources[0]?.stem || image.fileName;
  let name = stem;
  for (let n = 2; sheet.fields.some(f => f.name === name); n++) name = stem + ' (' + n + ')';

  const bindings: string[] = [];
  const adjustments: Field['adjustments'] = [];
  const sourceChannels = channels.map(setting => {
    const index = image.channels.findIndex(c => c.id === setting.id);
    const channel = image.channels[index];
    if (!channel) throw new Error('找不到通道 ' + setting.name + '，请重新确认通道。');
    const custom = setting.name.trim();
    const label = custom && custom !== channel.label.trim() ? custom :
      (grouped && sources[index].marker) || channel.label.trim() || 'C' + (index + 1);
    const key = columnKey(label, bindings);
    bindings.push(key);
    const { low, high } = resolveDisplayRange(channel, image.width, image.height, {
      ...setting, blackPointPercent: input.blackPoint,
    });
    // A background floor at or above the white point yields a step function.
    // Keep the normalized endpoints strictly ordered, including for 16/32-bit data.
    const scale = channel.maxValue || 1;
    const top = high > low ? high : low + Math.max(1e-12, Math.abs(low) * Number.EPSILON * 2);
    const display = { key, low: low / scale, high: top / scale, gamma: 1, color: colorHex(setting.color) };
    adjustments.push(display);
    if (!columns.some(c => c.key === key)) columns.push({ ...display, name: label, enabled: true });
    return { index, id: channel.id };
  });
  const selected = new Set(sourceChannels.map(c => c.id));
  if (selected.size !== sourceChannels.length) throw new Error('通道重复，请重新确认通道。');
  const exclusions = input.exclusions.filter(r => r.channelId === null || selected.has(r.channelId));
  const field: Field = {
    image: { ...image, channels: sourceChannels.map(c => image.channels[c.index]) },
    name, bindings, sourceChannels, adjustments, roi: roi && { ...roi },
    pixelSizeUm: pixelSizeUm && Number.isFinite(pixelSizeUm) && pixelSizeUm > 0 ? pixelSizeUm : null,
  };
  if (!field.pixelSizeUm && referencePixelSizeUm && Number.isFinite(referencePixelSizeUm) && referencePixelSizeUm > 0) {
    field.referencePixelSizeUm = referencePixelSizeUm;
  }
  if (exclusions.length) field.exclusions = exclusions.map(r => 'rect' in r
    ? { ...r, rect: { ...r.rect } }
    : { ...r, points: r.points.map(p => ({ ...p })) });

  // Scale bars belong to the layout. Initialize them once and respect subsequent panel edits.
  const options = sheet.fields.length ? sheet.options : {
    ...sheet.options,
    scaleBar: input.showScaleBar ? 'last' as const : 'none' as const,
    barUm: input.scaleBarUm >= .001 && input.scaleBarUm <= 100000 ? input.scaleBarUm : sheet.options.barUm,
  };
  return { ...sheet, fields: [...sheet.fields, field], columns, options };
}
