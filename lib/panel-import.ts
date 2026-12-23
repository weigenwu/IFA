import type { ChannelData } from './analysis';
import { loadImage, type LoadedImage } from './image.ts';

export type PanelGroup = { label: string; files: File[]; calibration?: File };
const extension = /(?:\.ome)?\.(?:oir|tiff?|jpe?g|png)$/i;
const suffix = /(?:^|[\s_.-])((?:ch(?:annel)?[ _-]?\d+(?:-\d+)?|c\d+|dapi|hoechst(?:[ _-]?\d+)?|af[ _-]?\d+|alexa(?:[ _-]?fluor)?[ _-]?\d+|(?:405|488|514|532|555|561|568|594|633|640|647)(?:nm)?|fitc|tritc|e?[gry]fp|mcherry|cy[ _-]?[35](?:\.5)?|td|bf|brightfield|dic|transmitted|red|green|blue|magenta|cyan|yellow|[rgb]|明场|红色?|绿色?|蓝色?))((?:[ _-]?[tz]\d+)*)$/i;
const composite = /(?:^|[\s_.-])(?:merged?|overlay|composite|montage|contact[ _-]?sheet|叠加|合并)(?:[ _-]?([tz]\d+))?$/i;
const compare = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function panelSourceInfo(name: string) {
  const stem = name.replace(extension, '');
  const oir = /\.oir$/i.test(name);
  const match = oir ? null : stem.match(suffix);
  const merge = oir ? null : stem.match(composite);
  const marker = match ? match[1] : '';
  const axes = match ? match[2].match(/[tz]\d+/ig) || [] : merge && merge[1] ? [merge[1]] : [];
  const field = [stem.slice(0, (match || merge)?.index), ...axes].filter(Boolean).join('_');
  return { stem, field, marker, oir, merge: Boolean(merge) };
}

function identify(file: File) {
  const path = (file.webkitRelativePath || file.name).replaceAll('\\', '/');
  const dir = path.slice(0, path.lastIndexOf('/') + 1);
  return { file, dir, ...panelSourceInfo(file.name) };
}

/** Keep acquisition names, directories and time/Z indices in the grouping key.
 * A bare Olympus <field>_T001.tif shadows <field>_C001T001.tif only in that same field. */
export function groupPanelFiles(files: File[]): { groups: PanelGroup[]; warnings: string[] } {
  const entries = files.filter(f => extension.test(f.name) && !f.name.startsWith('._')).map(identify);
  const sidecars = files.filter(f => /\.txt$/i.test(f.name) && f.size <= 1024 * 1024).map(identify);
  const warnings: string[] = [];
  const groups: PanelGroup[] = [];
  const keys = new Set(entries.map(e => e.dir + e.field));
  const channels = new Map<string, typeof entries>();
  const channelDirs = new Set<string>();
  // Some folder exports number *every file*, including the final merge. Only
  // strip that ordinal when the following numbered merge confirms the sequence.
  const numbered = new Map<string, typeof entries>();
  for (const e of entries) {
    if (!/^\d+_.+_T\d+$/i.test(e.field) || !/^C\d+$/i.test(e.marker)) continue;
    const name = e.field.replace(/^\d+_/, '');
    const n = parseInt(e.field, 10) - Number(e.marker.slice(1));
    const key = JSON.stringify([e.dir, name, n]);
    if (!numbered.has(key)) numbered.set(key, []);
    numbered.get(key)!.push(e);
  }
  for (const list of numbered.values()) {
    if (list.length < 2) continue;
    const name = list[0].field.replace(/^\d+_/, '');
    const next = Math.max(...list.map(e => parseInt(e.field, 10))) + 1;
    const merge = entries.find(e => !e.oir && !e.marker && e.dir === list[0].dir && parseInt(e.stem, 10) === next && e.stem.replace(/^\d+_/, '') === name);
    if (!merge || keys.has(merge.dir + name)) continue;
    for (const e of [...list, merge]) e.field = name;
  }
  for (const e of entries) {
    if (!e.marker) continue;
    const key = e.dir + e.field;
    if (!channels.has(key)) channels.set(key, []);
    channels.get(key)!.push(e);
    channelDirs.add(e.dir);
  }
  const label = (dir: string, field: string) => field || dir.split('/').at(-2) || '视野 1';
  for (const list of channels.values()) {
    list.sort((a, b) => compare.compare(a.marker, b.marker));
    const { dir, field } = list[0];
    if (new Set(list.map(e => e.marker.toLowerCase())).size < list.length) {
      warnings.push(`${dir}${field} 有同名通道，已拆分为单独视野，请核对来源。`);
      for (const e of list) groups.push({ label: e.file.name, files: [e.file] });
    } else {
      const group: PanelGroup = { label: label(dir, field), files: list.map(e => e.file) };
      if (/^C\d+$/i.test(list[0].marker) && /_T\d+$/i.test(field)) {
        const base = field.replace(/(?:_[ZT]\d+)+$/i, '');
        const numberedCopy = list[0].field !== identify(list[0].file).field;
        const matches = sidecars.filter(s => {
          const name = s.stem.replace(/\.txt$/i, '');
          return s.dir === dir && (numberedCopy ? name.replace(/^\d+_/, '') : name) === base;
        });
        if (matches.length === 1) group.calibration = matches[0].file;
      }
      groups.push(group);
    }
  }
  const skipped = [];
  for (const e of entries) {
    if (e.marker) continue;
    const generic = e.merge && !e.field.replace(/^\d+$/, '');
    if (!e.oir && ((generic && channelDirs.has(e.dir)) ||
      ((e.merge || /_T\d+$/i.test(e.field)) && channels.has(e.dir + e.field)))) {
      skipped.push(e.file.name);
      continue;
    }
    groups.push({ label: e.stem, files: [e.file] });
  }
  if (skipped.length) warnings.push(`已跳过 ${skipped.length} 张合并图或缩略图（${skipped.slice(0, 3).join('、')}${skipped.length > 3 ? '…' : ''}），将从单通道生成 Merge。`);
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const g of groups) {
    if (seen.has(g.label)) repeated.add(g.label);
    seen.add(g.label);
  }
  for (const g of groups) {
    if (repeated.has(g.label)) g.label = identify(g.files[0]).dir + g.label;
  }
  return { groups: groups.sort((a, b) => compare.compare(a.label, b.label)), warnings };
}

// loadImage collapses highly correlated RGB planes to the strongest one.
// Check proportionality through black before recording a custom LUT.
async function peakColor(file: File, data: ChannelData['data']) {
  let peak = 0;
  for (let i = 1; i < data.length; i++) if (data[i] > data[peak]) peak = i;
  if (!(data[peak] > 0)) return null;
  let pixels: ArrayLike<number>;
  let stride = 3;
  if (/\.tiff?$/i.test(file.name)) {
    const { fromArrayBuffer } = await import('geotiff');
    const image = await (await fromArrayBuffer(await file.arrayBuffer())).getImage(0);
    pixels = await image.readRasters({ samples: [0, 1, 2], interleave: true });
  } else {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    try {
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0);
      pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      stride = 4;
    } finally { bitmap.close(); canvas.width = 0; }
  }
  const rgb = [0, 1, 2].map(k => pixels[peak * stride + k]);
  const max = Math.max(...rgb);
  const ratios = rgb.map(v => v / max);
  const [r, g, b] = ratios;
  if (Math.min(r, g, b) > .95) return null; // Let marker names drive uncolored grayscale.
  if (ratios.some(v => v > 0 && v < 1)) {
    let proportional = true;
    for (let i = 0; i < data.length && proportional; i++) {
      for (let k = 0; k < 3; k++) {
        // Independent integer rounding in the active planes may differ by one code value.
        if (Math.abs(pixels[i * stride + k] - data[i] * ratios[k]) > 1) { proportional = false; break; }
      }
    }
    if (proportional) return '#' + ratios.map(v => Math.round(255 * v).toString(16).padStart(2, '0')).join('');
  }
  if (r === 1 && g >= .3 && g < .75 && b < .2) return 'orange';
  if (b === 1 && r >= .3 && r < .75 && g < .2) return 'violet';
  return [null, 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'][
    Number(r >= .5) + 2 * Number(g >= .5) + 4 * Number(b >= .5)
  ];
}

async function loadPanelFile(file: File) {
  const image = await loadImage(file);
  if (/\.oir$/i.test(file.name)) return image;
  // Constant grayscale images (including an all-zero channel) cannot pass a
  // correlation test. Preserve them as one channel instead of inventing three.
  if (image.displayOnly && image.channels.length === 3) {
    const [r, g, b] = image.channels;
    let equal = true;
    for (let i = 0; i < r.data.length; i++) {
      if (r.data[i] !== g.data[i] || r.data[i] !== b.data[i]) { equal = false; break; }
    }
    if (!equal) return image;
    image.channels = [{ ...r, id: 'signal', label: '灰度', sourceColor: null }];
    image.warnings = image.warnings.filter(w => !w.startsWith('检测到 RGB 合并展示图'));
  }
  if (image.channels.length === 1) {
    const c = image.channels[0];
    const { marker } = identify(file);
    if (image.displayOnly) {
      try { c.sourceColor = await peakColor(file, c.data); }
      catch { image.warnings.push(`${file.name} 未能识别原伪彩，请核对通道颜色。`); }
    }
    if (marker) c.label = marker;
    else if (c.id === 'signal' || c.label === '灰度 / Gray') c.label = 'C1';
    c.id = 'panel-1';
  }
  return image;
}

async function loadImages(group: PanelGroup): Promise<LoadedImage> {
  if (!group.files.length) throw new Error('请选择组图文件。');
  if (group.files.length === 1) return loadPanelFile(group.files[0]);
  const images: LoadedImage[] = [];
  for (const file of group.files) {
    const image = await loadPanelFile(file);
    if (image.channels.length !== 1 || /\.oir$/i.test(file.name)) {
      throw new Error(`${file.name} 含多个分量，无法确认单通道。请将此图单独导入。`);
    }
    if (images.length && (image.width !== images[0].width || image.height !== images[0].height)) {
      throw new Error(`${group.label} 的通道尺寸不一致，请核对视野或分别导入。`);
    }
    images.push(image);
  }
  const sizes = images.map(i => i.pixelSizeUm).filter((s): s is number => s !== null);
  const conflict = sizes.some(size => Math.abs(size - sizes[0]) > sizes[0] * 1e-6);
  const warnings = [...new Set(images.flatMap(i => i.warnings))];
  if (conflict) warnings.push('通道像素标定不一致，未自动设置 µm 标尺。');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(images.map(i => i.hash).join('\n')));
  return {
    ...images[0],
    fileName: group.label,
    sourceFiles: images.map(i => i.fileName),
    channels: images.map((image, i) => ({ ...image.channels[0], id: `panel-${i + 1}` })),
    format: [...new Set(images.map(i => i.format))].join(' + '),
    hash: Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join(''),
    pixelSizeUm: conflict ? null : sizes[0] ?? null,
    pageCount: images.reduce((sum, i) => sum + i.pageCount, 0),
    displayOnly: images.some(i => i.displayOnly),
    warnings,
  };
}

/** An Olympus export can have no calibrated TIFF tags but supply X/Y pitch in
 * an accompanying text file. Never substitute printer DPI or lens magnification. */
export async function loadPanelGroup(group: PanelGroup): Promise<LoadedImage> {
  const image = await loadImages(group);
  const file = group.calibration;
  if (!file || image.pixelSizeUm !== null || image.warnings.some(w => w.includes('不一致') || w.includes('X/Y 像素尺寸不同'))) return image;
  try {
    const text = await file.text();
    const pitch = (axis: 'X' | 'Y', size: number) => {
      const line = text.split(/\r?\n/).find(s => s.startsWith(`"${axis} Dimension"`));
      const m = line?.match(/"\s*"(\d+),[^"]*,\s*([\d.]+)\s*\[[uµμ]m\/pixel\]"/i);
      return m && Number(m[1]) === size ? Number(m[2]) : NaN;
    };
    const x = pitch('X', image.width), y = pitch('Y', image.height);
    if (x > 0 && x === y && Number.isFinite(x)) {
      image.pixelSizeUm = x;
      image.sourceFiles.push(file.name);
      image.warnings = image.warnings.filter(w => !w.startsWith('未读取到显微镜像素尺寸。'));
      image.warnings.push(`从 ${file.name} 读取像素标定 ${x} µm/px。`);
    } else {
      image.warnings.push(`${file.name} 未给出与当前图像匹配的等距 X/Y 标定，未设置标尺。`);
    }
  } catch {
    image.warnings.push(`无法读取 ${file.name}，请手动核对像素尺寸。`);
  }
  return image;
}
