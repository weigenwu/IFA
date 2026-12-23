import type { ChannelData } from './analysis.ts';
import type { LoadedImage } from './image.ts';

// Leica LIF v1/v2. Dimension IDs and byte increments follow the LMS header.
// Format reference: https://github.com/cgohlke/liffile
export interface LifSeries {
  label: string;
  width: number;
  height: number;
  sizeZ: number;
  sizeT: number;
  channelCount: number;
  channelLabels: string[];
  pixelSizeUm: number | null;
  recommended: boolean;
  load: (z?: number, t?: number) => Promise<LoadedImage>;
}

type Attributes = Record<string, string>;
type SeriesDescription = {
  label: string;
  channels: Attributes[];
  dimensions: Attributes[];
  memory?: Attributes;
};
type Block = { start: number; size: number };

const decoder = new TextDecoder('utf-16le', { fatal: true });
const MAX_IMAGE_BYTES = 256 * 1024 * 1024;

function check(condition: unknown, message = 'LIF 文件结构不完整或不受支持。'): asserts condition {
  if (!condition) throw new Error(message);
}

function uint(value: string) {
  const n = Number(value);
  check(value !== '' && Number.isSafeInteger(n) && n >= 0, 'LIF 维度或偏移量无效。');
  return n;
}

async function read(file: File, offset: number, size: number) {
  check(Number.isSafeInteger(offset + size) && offset >= 0 && size >= 0 && offset + size <= file.size, 'LIF 文件已截断。');
  const buffer = await file.slice(offset, offset + size).arrayBuffer();
  check(buffer.byteLength === size, '未能完整读取 LIF 文件。');
  return buffer;
}

function attributes(source: string) {
  const result: Attributes = Object.create(null);
  const entities: Attributes = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const fields = /\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  let end = 0;
  for (let match = fields.exec(source); match; match = fields.exec(source)) {
    end = fields.lastIndex;
    check(!(match[1] in result));
    const value = match[2] ?? match[3];
    result[match[1]] = value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, code: string) =>
      entities[code] ?? String.fromCodePoint(Number(code.slice(1).replace(/^x/, '0x'))));
  }
  check(/^\s*\/?$/.test(source.slice(end)), 'LIF 元数据属性不完整。');
  return result;
}

// Only inspect the LMS hierarchy. Attachment metadata can contain its own Image,
// Element, or Memory tags. Never expand custom entities or fetch external XML.
function parseHeader(xml: string) {
  check(!/<!DOCTYPE|<!ENTITY/i.test(xml));
  const stack: string[] = [];
  const entries: { depth: number; data: SeriesDescription }[] = [];
  const series: SeriesDescription[] = [];
  let version = 0;
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
  for (const [, closing, tag, source] of xml.matchAll(tags)) {
    if (!tag) continue;
    if (!closing) {
      const parent = stack.at(-1), current = entries.at(-1);
      if (!parent) {
        check(!version && tag === 'LMSDataContainerHeader');
        version = uint(attributes(source).Version);
        check(version === 1 || version === 2, '仅支持 Leica LIF v1 和 v2。');
      } else if (tag === 'Element' && (stack.length === 1 || (parent === 'Children' && current && current.depth + 2 === stack.length))) {
        const label = attributes(source).Name || 'Image';
        entries.push({ depth: stack.length, data: { label, dimensions: [], channels: [] } });
      } else {
        if (current && (tag === 'Memory' || tag === 'DimensionDescription' || tag === 'ChannelDescription')) {
          const path = stack.slice(current.depth + 1).join('/');
          if (!path && tag === 'Memory') current.data.memory = attributes(source);
          if (path === 'Data/Image/ImageDescription/Channels' && tag === 'ChannelDescription') current.data.channels.push(attributes(source));
          if (path === 'Data/Image/ImageDescription/Dimensions' && tag === 'DimensionDescription') current.data.dimensions.push(attributes(source));
        }
      }
      check(stack.length < 256);
      stack.push(tag);
      if (!source.endsWith('/')) continue;
    }
    check(stack.pop() === tag);
    if (tag === 'Element' && entries.at(-1)?.depth === stack.length) {
      const { data } = entries.pop()!;
      if (data.channels.length && data.dimensions.length) series.push(data);
    }
  }
  check(!stack.length && series.length, '没有找到可读取的 LIF 图像序列。');
  return { series, version };
}

// Headers are small and precede each memory block. Seek over all pixel payloads
// while building the catalog, including blocks belonging to other fields.
async function indexBlocks(file: File, offset: number, version: number) {
  const blocks = new Map<string, Block>();
  const headerSize = version === 2 ? 22 : 18;
  while (offset < file.size) {
    const header = new DataView(await read(file, offset, headerSize));
    check(header.getUint32(0, true) === 0x70 && header.getUint8(8) === 42 && header.getUint8(headerSize - 5) === 42);
    const size = header.getUint32(9, true) + (version === 2 ? header.getUint32(13, true) * 2 ** 32 : 0);
    const idBytes = header.getUint32(headerSize - 4, true) * 2;
    check(idBytes > 0 && idBytes <= 65536 && header.getUint32(4, true) === headerSize - 8 + idBytes);
    const id = decoder.decode(await read(file, offset + headerSize, idBytes));
    const start = offset + headerSize + idBytes;
    check(!blocks.has(id) && blocks.size < 50000 && Number.isSafeInteger(start + size) && start + size <= file.size, 'LIF 数据块重复、过大或不完整。');
    blocks.set(id, { start, size });
    offset = start + size;
  }
  return blocks;
}

function spacing(axis: Attributes) {
  const factor = new Map([['m', 1e6], ['mm', 1e3], ['µm', 1], ['μm', 1], ['um', 1], ['nm', 1e-3]]).get(axis.Unit);
  // Length spans the first to last sample centers.
  const step = Math.abs(Number(axis.Length)) * (factor ?? 0) / (Number(axis.NumberOfElements) - 1);
  return Number.isFinite(step) && step > 0 ? step : null;
}

async function digest(buffer: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
}

function describe(file: File, entry: SeriesDescription, blocks: Map<string, Block>): LifSeries | null {
  const { label, dimensions, channels, memory } = entry;
  const axes = new Map(dimensions.map(d => [uint(d.DimID), d]));
  const x = axes.get(1), y = axes.get(2);
  if (!x || !y) return null;
  const width = uint(x.NumberOfElements), height = uint(y.NumberOfElements);
  const sizeZ = uint(axes.get(3)?.NumberOfElements ?? '1');
  const sizeT = uint(axes.get(4)?.NumberOfElements ?? '1');
  check(width && height && sizeZ && sizeT);
  const dx = spacing(x), dy = spacing(y);
  const nonSquare = dx && dy && Math.abs(dx - dy) > 0.0001 * dx;
  const pixelSizeUm = nonSquare ? null : dx;
  const channelLabels = channels.map((c, i) => c.NameOfMeasuredQuantity?.trim() || c.LUTName?.trim() || 'C' + (i + 1));

  async function load(z = 0, t = 0): Promise<LoadedImage> {
    check(Number.isInteger(z) && z >= 0 && z < sizeZ && Number.isInteger(t) && t >= 0 && t < sizeT, '选择的 Z 层或时间点超出范围。');
    const block = memory && blocks.get(memory.MemoryBlockID);
    check(block && block.size && (!memory.Size || uint(memory.Size) === block.size), '该序列的 LIF 像素数据缺失或长度不符。');
    check(axes.size === dimensions.length && dimensions.every(d => uint(d.BitInc ?? '0') === 0 && (['1', '2', '3', '4'].includes(d.DimID) || uint(d.NumberOfElements) === 1)), '该 LIF 包含额外的拼接、光谱或压缩维度，请先导出单视野 TIFF。');
    check(channels.length <= 12 && new Set(channels.map(c => uint(c.BytesInc))).size === channels.length, '该 LIF 的通道数量或偏移不受支持。');
    const xStep = uint(x!.BytesInc), yStep = uint(y!.BytesInc);
    const zStep = uint(axes.get(3)?.BytesInc ?? '0'), tStep = uint(axes.get(4)?.BytesInc ?? '0');
    const values: ChannelData[] = [];
    const hashes: string[] = [];
    let bytesRead = 0;
    for (const [i, c] of channels.entries()) {
      const bitDepth = uint(c.Resolution);
      check(c.DataType === '0' && bitDepth > 0 && bitDepth <= 16 && uint(c.BitInc ?? '0') === 0, '仅支持 LIF 中按字节存储的 8 位或 16 位无符号图像。');
      const bytes = bitDepth <= 8 ? 1 : 2;
      bytesRead += width * height * bytes;
      let span = bytes;
      for (const [count, step] of [[width, xStep], [height, yStep], [sizeZ, zStep], [sizeT, tStep]].sort((a, b) => a[1] - b[1])) {
        if (count === 1) continue;
        check(step >= span, 'LIF 像素或图层位置重叠。');
        span += step * (count - 1);
      }
      const channelOffset = uint(c.BytesInc);
      check(channelOffset + span <= block.size, 'LIF 图层超出数据块范围。');
      const length = (height - 1) * yStep + (width - 1) * xStep + bytes;
      check(length <= MAX_IMAGE_BYTES && bytesRead <= MAX_IMAGE_BYTES, '单个视野过大，请先按视野导出 TIFF。');
      const offset = block.start + channelOffset + z * zStep + t * tStep;
      const buffer = await read(file, offset, length);
      let data: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
      if (bytes === 1 && xStep === 1 && yStep === width) data = new Uint8Array(buffer);
      else {
        const view = new DataView(buffer);
        data = bytes === 1 ? new Uint8Array(width * height) : new Uint16Array(width * height);
        for (let row = 0; row < height; row++) {
          for (let col = 0; col < width; col++) {
            const at = row * yStep + col * xStep;
            data[row * width + col] = bytes === 1 ? view.getUint8(at) : view.getUint16(at, true);
          }
        }
      }
      const color = c.LUTName?.trim().toLowerCase();
      const sourceColor = ['red', 'green', 'blue', 'cyan', 'magenta', 'yellow', 'white'].includes(color) ? color : null;
      values.push({ id: 'lif-' + (i + 1), label: channelLabels[i], sourceColor, bitDepth, data, integer: true, maxValue: 2 ** bitDepth - 1 });
      hashes.push(await digest(data.buffer));
    }
    const suffix = (sizeZ > 1 ? '_Z' + (z + 1) : '') + (sizeT > 1 ? '_T' + (t + 1) : '');
    // Hash the selected planes and their identity, not the entire container.
    const hash = await digest(new TextEncoder().encode(JSON.stringify([memory.MemoryBlockID, width, height, z, t, hashes])).buffer);
    return {
      fileName: file.name.replace(/\.lif$/i, '') + '_' + label + suffix + '.lif',
      sourceFiles: [file.name], format: 'Leica LIF', width, height, channels: values, hash,
      pageCount: values.length, pixelSizeUm, displayOnly: false,
      warnings: nonSquare ? ['LIF 的 X、Y 像素间距不同，未自动设置标尺。'] : [],
    };
  }
  return { label, width, height, sizeZ, sizeT, pixelSizeUm, channelCount: channels.length, channelLabels, recommended: true, load };
}

export async function openLif(file: File): Promise<LifSeries[]> {
  const header = new DataView(await read(file, 0, 13));
  const xmlBytes = header.getUint32(9, true) * 2;
  check(header.getUint32(0, true) === 0x70 && header.getUint8(8) === 42 && header.getUint32(4, true) === xmlBytes + 5 && xmlBytes <= 32 * 1024 * 1024, '文件头无效，或 LIF 元数据过大。');
  const { series, version } = parseHeader(decoder.decode(await read(file, 13, xmlBytes)));
  const blocks = await indexBlocks(file, 13 + xmlBytes, version);
  const result = series.map(entry => describe(file, entry, blocks)).filter((s): s is LifSeries => s !== null);
  check(result.length, '未找到含 X 和 Y 维度的 LIF 图像。');

  // Some Leica acquisitions store Image001, Image002, Image003, Overlay001.
  // Prefer the multichannel field but leave every source individually selectable.
  result.forEach((s, i) => {
    if (!/^Overlay\d+$/i.test(s.label) || s.channelCount < 2 || i < s.channelCount) return;
    const prior = result.slice(i - s.channelCount, i);
    if (prior.every((p, j) => /^Image\d+$/i.test(p.label) && p.channelCount === 1 && p.channelLabels[0] === s.channelLabels[j]
      && p.width === s.width && p.height === s.height && p.sizeZ === s.sizeZ && p.sizeT === s.sizeT && p.pixelSizeUm === s.pixelSizeUm)) {
      prior.forEach(p => { p.recommended = false; });
    }
  });
  return result;
}
