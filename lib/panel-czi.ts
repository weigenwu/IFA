import type { ChannelData } from './analysis.ts';
import type { LoadedImage } from './image.ts';
import type { LifSeries } from './panel-lif.ts';

// ZEISS DV directory and segment layouts:
// https://github.com/ZEISS/libczi/blob/main/Src/libCZI/CziStructs.h
export type CziSeries = LifSeries;

function check(condition: unknown, message = 'CZI 文件不完整或结构无效。'): asserts condition {
  if (!condition) throw new Error(message);
}

const int = (v: DataView, offset: number) => v.getInt32(offset, true);
function size(v: DataView, offset: number) {
  const value = v.getUint32(offset, true) + int(v, offset + 4) * 2 ** 32;
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}

const text = new TextDecoder();
const tag = (view: DataView, start: number, length: number) =>
  text.decode(new Uint8Array(view.buffer, view.byteOffset + start, length)).replace(/\0+$/, '');

async function read(file: File, offset: number, length: number) {
  check(offset >= 0 && length >= 0 && Number.isSafeInteger(offset + length) && offset + length <= file.size);
  const buffer = await file.slice(offset, offset + length).arrayBuffer();
  check(buffer.byteLength === length);
  return new DataView(buffer);
}

async function segment(file: File, offset: number, expected: string, minimum: number) {
  const header = await read(file, offset, 32);
  check(tag(header, 0, 16) === expected, 'CZI 分段标识不符，请确认文件完整。');
  const allocated = size(header, 16);
  const used = size(header, 24) || allocated;
  const start = offset + 32;
  check(used >= minimum && used <= allocated && start + allocated <= file.size);
  return { start, used };
}

function entry(view: DataView, at: number) {
  check(at + 32 <= view.byteLength && tag(view, at, 2) === 'DV', '仅支持 DV 目录的 CZI 文件。');
  const type = int(view, at + 2), position = size(view, at + 6);
  const compression = int(view, at + 18), count = int(view, at + 28);
  const length = 32 + count * 20;
  check(count >= 2 && count <= 40 && at + length <= view.byteLength);
  check(int(view, at + 14) === 0, '暂不支持跨文件 CZI，请先导出每个视野的 TIFF。');
  const coordinates = new Map<string, number>();
  let width = 0, height = 0, reduced = false;
  for (let i = 0; i < count; i++) {
    const p = at + 32 + i * 20;
    const axis = tag(view, p, 4);
    const start = int(view, p + 4), logical = int(view, p + 8), stored = int(view, p + 16) || logical;
    check(logical > 0 && stored > 0 && stored <= logical && !coordinates.has(axis));
    if (axis === 'X' || axis === 'Y') {
      if (axis === 'X') width = logical;
      else height = logical;
      if (stored < logical) reduced = true;
    } else {
      check(logical === 1 && start >= 0 && (['S', 'C', 'Z', 'T'].includes(axis) || start === 0),
        '暂不支持多瓦片、额外维度或单个数据块包含多层的 CZI，请导出单视野 TIFF。');
    }
    coordinates.set(axis, start);
  }
  check(width && height);
  const get = (axis: string) => coordinates.get(axis) ?? 0;
  return { position, length, type, compression, reduced, width, height, x: get('X'), y: get('Y'),
    scene: get('S'), c: get('C'), z: get('Z'), t: get('T') };
}
type Plane = ReturnType<typeof entry>;
const key = (p: Pick<Plane, 'c' | 'z' | 't'>) => [p.c, p.z, p.t].join('/');
const geometry = (p: Plane) => [p.x, p.y, p.width, p.height, p.type].join('/');

async function catalog(file: File, offset: number) {
  const dir = await segment(file, offset, 'ZISRAWDIRECTORY', 128);
  check(dir.used <= 32 * 1024 * 1024, 'CZI 目录过大，请先按视野拆分。');
  const view = await read(file, dir.start, dir.used);
  const count = int(view, 0);
  check(count > 0 && count <= 100000, 'CZI 图层数量不受支持。');
  const scenes = new Map<number, Map<string, Plane>>();
  const previews: Plane[] = [];
  let at = 128;
  for (let i = 0; i < count; i++) {
    const p = entry(view, at);
    at += p.length;
    if (p.reduced) {
      previews.push(p);
      continue;
    }
    check(p.compression === 0, '这是压缩 CZI。请在 ZEN 中另存为未压缩 CZI 或 OME-TIFF。');
    check(p.type === 0 || p.type === 1, '仅支持各通道独立存储的 8 位或 16 位灰度 CZI。');
    const fields = scenes.get(p.scene) ?? new Map<string, Plane>();
    check(!fields.has(key(p)), '该 CZI 含重复图层或多个拼接瓦片，不能直接合并。');
    fields.set(key(p), p);
    scenes.set(p.scene, fields);
  }
  check(scenes.size && previews.every(p => scenes.get(p.scene)?.has(key(p))), 'CZI 缺少全分辨率图层，不能用缩略图代替。');
  return scenes;
}

// Read only known descriptive fields. Pixel addressing comes exclusively from
// the binary directory. XML is never evaluated or passed to an HTML renderer.
function xmlFields(xml: string) {
  const content = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const channels = new Map<number, { name: string; color: string | null }>();
  const names = new Map<number, string>();
  const attr = (attrs: string, name: string) => new RegExp('\\s' + name + '=["\']([^"\']*)["\']').exec(attrs)?.[1]?.trim().replaceAll('&amp;', '&') ?? '';
  const dimensions = /<Information\b[^>]*>[\s\S]*?<Image\b[^>]*>([\s\S]*?)<\/Image>/.exec(content)?.[1] ?? '';
  const channelList = /<Channels\b[^>]*>([\s\S]*?)<\/Channels>/.exec(dimensions)?.[1] ?? '';
  const colors = new Map([['0000FF', 'blue'], ['00FF00', 'green'], ['FF0000', 'red'], ['FF00FF', 'magenta'],
    ['00FFFF', 'cyan'], ['FFFF00', 'yellow'], ['FFFFFF', 'white']]);
  for (const item of channelList.matchAll(/<Channel\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Channel>)/g)) {
    const id = /^Channel:(\d+)$/.exec(attr(item[1], 'Id'));
    if (!id) continue;
    const code = /<Color>\s*#(?:[\da-f]{2})?([\da-f]{6})\s*<\/Color>/i.exec(item[2] ?? '')?.[1]?.toUpperCase();
    channels.set(Number(id[1]), { name: attr(item[1], 'Name'), color: colors.get(code ?? '') ?? null });
  }
  for (const scene of dimensions.matchAll(/<Scene\b([^>]*)>/g)) {
    const index = attr(scene[1], 'Index');
    if (/^\d+$/.test(index)) names.set(Number(index), attr(scene[1], 'Name'));
  }
  const spacing = new Map<string, number>();
  const scaling = /<Scaling\b[^>]*>[\s\S]*?<Items\b[^>]*>([\s\S]*?)<\/Items>/.exec(content)?.[1] ?? '';
  for (const item of scaling.matchAll(/<Distance\b([^>]*)>([\s\S]*?)<\/Distance>/g)) {
    const um = Number(/<Value>\s*([^<]+)<\/Value>/.exec(item[2])?.[1]) * 1e6;
    if (Number.isFinite(um) && um > 0) spacing.set(attr(item[1], 'Id'), um);
  }
  const x = spacing.get('X'), y = spacing.get('Y');
  const nonSquare = !!(x && y && Math.abs(x - y) > 0.0001 * x);
  return { names, channels, pixelSizeUm: nonSquare ? null : (x ?? null), nonSquare };
}

async function metadata(file: File, offset: number) {
  if (!offset) return xmlFields('');
  const section = await segment(file, offset, 'ZISRAWMETADATA', 256);
  const length = int(await read(file, section.start, 4), 0);
  check(length >= 0 && length + 256 <= section.used && length <= 16 * 1024 * 1024, 'CZI 元数据不完整或过大。');
  const view = await read(file, section.start + 256, length);
  return xmlFields(text.decode(view));
}

async function planeBytes(file: File, p: Plane) {
  const prefix = Math.max(256, 16 + p.length);
  const sub = await segment(file, p.position, 'ZISRAWSUBBLOCK', prefix);
  const header = await read(file, sub.start, prefix);
  const checkEntry = entry(header, 16);
  check(geometry(p) === geometry(checkEntry) && p.scene === checkEntry.scene && key(p) === key(checkEntry)
    && !checkEntry.reduced && !checkEntry.compression && p.length === checkEntry.length, 'CZI 图层与文件目录不一致。');
  const metadataBytes = int(header, 0), attachmentBytes = int(header, 4), length = size(header, 8);
  check(metadataBytes >= 0 && attachmentBytes >= 0 && prefix + metadataBytes + length + attachmentBytes <= sub.used
    && length === p.width * p.height * (p.type + 1), 'CZI 图层大小与像素格式不一致。');
  return read(file, sub.start + prefix + metadataBytes, length);
}

async function digest(buffer: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
}

function describe(file: File, scene: number, fields: Map<string, Plane>, info: ReturnType<typeof xmlFields>): CziSeries {
  const planes = Array.from(fields.values());
  const first = planes[0], { width, height, type } = first;
  check(planes.every(p => geometry(p) === geometry(first)), '同一 CZI 视野的通道位置、尺寸或位深不一致。');
  const indices = (axis: 'c' | 'z' | 't') => Array.from(new Set(planes.map(p => p[axis]))).sort((a, b) => a - b);
  const cs = indices('c'), zs = indices('z'), ts = indices('t');
  const channelCount = cs.length, sizeZ = zs.length, sizeT = ts.length;
  check(channelCount <= 12 && channelCount * sizeZ * sizeT === planes.length
    && [cs, zs, ts].every(axis => axis.length === axis.at(-1)! - axis[0] + 1), 'CZI 的通道、Z 层或时间点不完整，或超过 12 个通道。');
  const label = info.names.get(scene) || 'Scene ' + (scene + 1);
  const channelLabels = cs.map(c => info.channels.get(c)?.name || 'C' + (c + 1));
  const { pixelSizeUm } = info;
  async function load(z = 0, t = 0): Promise<LoadedImage> {
    check(Number.isInteger(z) && z >= 0 && z < sizeZ && Number.isInteger(t) && t >= 0 && t < sizeT, '选择的 CZI Z 层或时间点超出范围。');
    check(width * height * channelCount * (type + 1) <= 256 * 1024 * 1024, '单个 CZI 视野过大，请先分通道导出 TIFF。');
    const hashes: string[] = [];
    const channels: ChannelData[] = [];
    for (const [index, c] of cs.entries()) {
      const plane = fields.get(key({ c, z: zs[z], t: ts[t] }))!;
      const bytes = await planeBytes(file, plane);
      hashes.push(await digest(bytes.buffer as ArrayBuffer));
      const data = type === 0 ? new Uint8Array(bytes.buffer) : new Uint16Array(width * height);
      if (type === 1) {
        for (let i = 0; i < data.length; i++) data[i] = bytes.getUint16(i * 2, true);
      }
      const bitDepth = type === 0 ? 8 : 16;
      channels.push({ id: 'czi-' + (c + 1), label: channelLabels[index], sourceColor: info.channels.get(c)?.color ?? null,
        data, integer: true, bitDepth, maxValue: 2 ** bitDepth - 1 });
    }
    const suffix = (sizeZ > 1 ? '_Z' + (zs[z] + 1) : '') + (sizeT > 1 ? '_T' + (ts[t] + 1) : '');
    const hash = await digest(new TextEncoder().encode(JSON.stringify([scene, width, height, cs, zs[z], ts[t], hashes])).buffer);
    return { fileName: file.name.replace(/\.czi$/i, '') + '_' + label + suffix + '.czi', sourceFiles: [file.name], format: 'ZEISS CZI',
      width, height, channels, hash, pageCount: channelCount, pixelSizeUm, displayOnly: false,
      warnings: info.nonSquare ? ['CZI 的 X、Y 像素间距不同，未自动设置标尺。'] : [] };
  }
  return { label, width, height, sizeZ, sizeT, channelCount, channelLabels, pixelSizeUm, recommended: true, load };
}

export async function openCzi(file: File): Promise<CziSeries[]> {
  const fileHeader = await segment(file, 0, 'ZISRAWFILE', 80);
  const header = await read(file, fileHeader.start, 80);
  check(int(header, 0) === 1 && int(header, 48) === 0 && int(header, 68) === 0,
    '仅支持已保存完整的单文件 CZI v1。');
  const directory = size(header, 52);
  check(directory > 0, '此 CZI 缺少图层目录。');
  const scenes = await catalog(file, directory);
  const info = await metadata(file, size(header, 60));
  return Array.from(scenes).sort(([a], [b]) => a - b).map(([id, fields]) => describe(file, id, fields, info));
}
