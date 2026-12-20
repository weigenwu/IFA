'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  boundsFor,
  calculateColocalization,
  displayWindow,
  fitSquareRoi,
  intensityStats,
  lineProfile,
  percentileInRoi,
  positionPixelRoi,
  resizeSquareAtCenter,
  resizeSquareFromAnchor,
  scatterSample,
  type ColocResult,
  type DisplayPreset,
  type IntensityStats,
  type Line,
  type LineProfile,
  type Rect,
} from '../lib/analysis';
import { loadImages, type LoadedImage } from '../lib/image';
import { createStoredZip, safeFilePart } from '../lib/export-archive';
import { saveFile, type PreparedDownload } from '../lib/save-file';
import { nextEnabledChannel } from '../lib/channel-navigation';
import ExportLocation from './export-location';
import CicPairPanel from './cic-pair-panel';
import DisplayBrush from './display-brush';
import PreviewNavigation from './preview-navigation';
import { cropHandleAt, FIT_VIEW, sourcePoint } from '../lib/preview-viewport';
import { buildDisplayExclusionMask, displayExclusionsForChannel, encodePseudocolorTiff, normalizeDisplayExclusion, renderRoiPseudocolor, renderedRoiToBlob, resolveDisplayRange, resolveRulerPixelSize, type DisplayExclusion } from '../lib/roi-export';

type Tool = 'roi' | 'background' | 'line' | 'exclude' | 'brush';
type View = 'overlay' | 'a' | 'b' | 'mask' | `channel:${string}`;
type ThresholdMethod = 'costes' | 'otsu' | 'manual' | 'none';
type BackgroundMethod = 'none' | 'roi' | 'percentile';
type AnalysisMode = 'colocalization' | 'intensity';
type Pseudocolor = 'green' | 'red' | 'blue' | 'cyan' | 'magenta' | 'yellow' | 'orange' | 'violet' | 'gray';
type RoiSizeUnit = 'px' | 'um' | 'mm' | 'cm';
type RoiExportFormat = 'png' | 'jpg' | 'tiff';
type IntensityExportTarget = 'merge' | 'all' | `channel:${string}`;

interface AnalysisState {
  signature: string;
  coloc: ColocResult | null;
  intensities: Array<{ id: string; stats: IntensityStats }>;
  profile: LineProfile | null;
  createdAt: string;
}

interface ChannelSetting {
  id: string;
  enabled: boolean;
  label: string;
  color: Pseudocolor;
  displayMin: number;
  displayMax: number;
  displayPreset: DisplayPreset | 'manual';
}

const COLORS = { ink: '#10222a', cyan: '#18c4c7', magenta: '#f1538a', grid: '#35535b' };
const PSEUDOCOLORS: Record<Pseudocolor, { label: string; css: string; rgb: [number, number, number] }> = {
  green: { label: '绿色', css: '#00ff00', rgb: [0, 1, 0] },
  red: { label: '红色', css: '#ff0000', rgb: [1, 0, 0] },
  blue: { label: '蓝色', css: '#0000ff', rgb: [0, 0, 1] },
  cyan: { label: '青色', css: '#00ffff', rgb: [0, 1, 1] },
  magenta: { label: '洋红', css: '#ff00ff', rgb: [1, 0, 1] },
  yellow: { label: '黄色', css: '#ffff00', rgb: [1, 1, 0] },
  orange: { label: '橙色', css: '#ff9338', rgb: [1, 0.52, 0.12] },
  violet: { label: '紫色', css: '#9b6dff', rgb: [0.61, 0.43, 1] },
  gray: { label: '白色 / 灰度', css: '#ffffff', rgb: [1, 1, 1] },
};
const thresholdLabels: Record<ThresholdMethod, string> = { costes: 'Costes 自动', otsu: 'Otsu 自动', manual: '手动阈值', none: '零阈值' };
const backgroundLabels: Record<BackgroundMethod, string> = { none: '未校正', roi: '背景 ROI 均值', percentile: '分析 ROI 第 5 百分位' };
const FALLBACK_COLORS: Pseudocolor[] = ['blue', 'green', 'red', 'magenta', 'cyan', 'yellow', 'orange', 'violet', 'gray'];
const MAX_PREVIEW_HEIGHT = 800;
const MAX_BATCH_RGB_BYTES = 128 * 1024 * 1024;
const DISPLAY_BACKGROUND_SD_MULTIPLIER = 2;
const MICRONS_PER_UNIT = { um: 1, mm: 1000, cm: 10000 } as const;
const ROI_UNIT_LABELS: Record<RoiSizeUnit, string> = { px: 'px', um: 'µm', mm: 'mm', cm: 'cm' };

function isTransmittedLight(id: string, label: string) {
  const value = `${id} ${label}`.toLowerCase();
  return /(^|[\s_./-])(td\d*|transmitted|transmission|bright[\s_-]*field|bf|dic|phase)(?=$|[\s_./-])|透射|明场/.test(value);
}

function suggestedColor(id: string, label: string, sourceColor: string | null | undefined, index: number): Pseudocolor {
  const lut = sourceColor?.toLowerCase() ?? '';
  if (/magenta/.test(lut)) return 'magenta';
  if (/violet|purple/.test(lut)) return 'violet';
  if (/orange/.test(lut)) return 'orange';
  if (/yellow/.test(lut)) return 'yellow';
  if (/cyan/.test(lut)) return 'cyan';
  if (/blue/.test(lut)) return 'blue';
  if (/green/.test(lut)) return 'green';
  if (/red/.test(lut)) return 'red';
  if (/gr[ae]y|white/.test(lut)) return 'gray';
  const value = `${id} ${label}`.toLowerCase();
  if (isTransmittedLight(id, label)) return 'gray';
  if (/dapi|hoechst|405|核/.test(value)) return 'blue';
  if (/488|fitc|gfp|alexa[^0-9]*488/.test(value)) return 'green';
  if (/647|640|633|cy5|alexa[^0-9]*647/.test(value)) return 'magenta';
  if (/555|561|568|594|tritc|cy3|alexa[^0-9]*(555|568|594)/.test(value)) return 'red';
  if (/(^|[\s_./-])(red|r)(?=$|[\s_./-])|红色/.test(value)) return 'red';
  if (/(^|[\s_./-])(green|g)(?=$|[\s_./-])|绿色/.test(value)) return 'green';
  if (/(^|[\s_./-])(blue|b)(?=$|[\s_./-])|蓝色/.test(value)) return 'blue';
  return FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

function initialChannelSettings(image: LoadedImage): ChannelSetting[] {
  let enabledCount = 0;
  return image.channels.map((channel, index) => {
    const enabled = !isTransmittedLight(channel.id, channel.label) && enabledCount < 8;
    if (enabled) enabledCount++;
    const range = displayWindow(channel, image.width, image.height, 'imagej');
    return { id: channel.id, enabled, label: channel.label, color: suggestedColor(channel.id, channel.label, channel.sourceColor, index), displayMin: range.min, displayMax: range.max, displayPreset: 'imagej' };
  });
}


const format = (value: number, digits = 3) => {
  if (!Number.isFinite(value)) return 'NA';
  const absolute = Math.abs(value);
  if (absolute >= 10000 || (absolute > 0 && absolute < 0.001)) return value.toExponential(3);
  return value.toLocaleString('zh-CN', { maximumFractionDigits: digits });
};

function roiSideInUnit(sidePx: number, pixelSizeUm: number, unit: RoiSizeUnit) {
  if (unit === 'px') return sidePx;
  return sidePx * pixelSizeUm / MICRONS_PER_UNIT[unit];
}

function roiUnitPrecision(pixelSizeUm: number, unit: RoiSizeUnit) {
  if (unit === 'px' || !(pixelSizeUm > 0)) return 0;
  const onePixel = roiSideInUnit(1, pixelSizeUm, unit);
  const needed = Math.max(0, Math.ceil(-Math.log10(onePixel)) + 1);
  const base = unit === 'um' ? 2 : unit === 'mm' ? 4 : 6;
  return Math.min(8, Math.max(base, needed));
}

function roiSideLabel(sidePx: number, pixelSizeUm: number, unit: RoiSizeUnit) {
  if (!(pixelSizeUm > 0)) return `${Math.round(sidePx)} px`;
  if (unit === 'px') return `${Math.round(sidePx)} px · ${format(roiSideInUnit(sidePx, pixelSizeUm, 'um'), roiUnitPrecision(pixelSizeUm, 'um'))} µm`;
  return `${format(roiSideInUnit(sidePx, pixelSizeUm, unit), roiUnitPrecision(pixelSizeUm, unit))} ${ROI_UNIT_LABELS[unit]} · ${Math.round(sidePx)} px`;
}

const csvCell = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;

function normalizedRect(rect: Rect | null) {
  if (!rect) return null;
  return {
    x: Math.min(rect.x, rect.x + rect.width),
    y: Math.min(rect.y, rect.y + rect.height),
    width: Math.abs(rect.width),
    height: Math.abs(rect.height),
  };
}

export default function Analyzer({ mode }: { mode: AnalysisMode }) {
  const isColoc = mode === 'colocalization';
  const [intensityMode, setIntensityMode] = useState<'initial' | 'roi' | 'cic'>('initial');
  const cicMode = intensityMode === 'cic';
  const desk = !isColoc && !cicMode;
  const [settingsPage, setSettingsPage] = useState<'display' | 'mask' | 'scale' | 'analysis'>('display');
  const [showResults, setShowResults] = useState(false);
  const [showOutput, setShowOutput] = useState(false);
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [viewport, setViewport] = useState(FIT_VIEW);
  const [channelAId, setChannelAId] = useState('green');
  const [channelBId, setChannelBId] = useState('red');
  const [roi, setRoi] = useState<Rect | null>(null);
  const [backgroundRoi, setBackgroundRoi] = useState<Rect | null>(null);
  const [scanLine, setScanLine] = useState<Line | null>(null);
  const [tool, setTool] = useState<Tool>('roi');
  const [hand, setHand] = useState(false);
  const [view, setView] = useState<View>('overlay');
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draft, setDraft] = useState<Rect | Line | null>(null);
  const [thresholdMethod, setThresholdMethod] = useState<ThresholdMethod>('costes');
  const [manualA, setManualA] = useState(15);
  const [manualB, setManualB] = useState(15);
  const [backgroundMethod, setBackgroundMethod] = useState<BackgroundMethod>('none');
  const [lineWidth, setLineWidth] = useState(5);
  const [sigma, setSigma] = useState(0);
  const [pixelSize, setPixelSize] = useState(0);
  const [analysisState, setAnalysis] = useState<AnalysisState | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [downloadReady, setDownloadReady] = useState<PreparedDownload | null>(null);
  useEffect(() => () => { if (downloadReady) URL.revokeObjectURL(downloadReady.url); }, [downloadReady]);
  const [draggingFile, setDraggingFile] = useState(false);
  const [allowDisplayOnly, setAllowDisplayOnly] = useState(false);
  const [channelSettings, setChannelSettings] = useState<ChannelSetting[]>([]);
  const [channelConfirmed, setChannelConfirmed] = useState(false);
  const [displayChannelId, setDisplayChannelId] = useState('');
  const [displayBlackPoint, setDisplayBlackPoint] = useState(0);
  const [suppressDisplayBackground, setSuppressDisplayBackground] = useState(false);
  const [displayExclusions, setDisplayExclusions] = useState<DisplayExclusion[]>([]);
  const [exclusionsEnabled, setExclusionsEnabled] = useState(true);
  const [exclusionChannelId, setExclusionChannelId] = useState<string | null>(null);
  const [brushDiameter, setBrushDiameter] = useState(6);
  const activeExclusions = useMemo(() => !isColoc && !cicMode && exclusionsEnabled ? displayExclusions : [], [isColoc, cicMode, exclusionsEnabled, displayExclusions]);
  const [showScaleBar, setShowScaleBar] = useState(true);
  const [referencePixelSize, setReferencePixelSize] = useState(0.2);
  const rulerPixelSize = resolveRulerPixelSize(pixelSize, referencePixelSize);
  const [scaleBarUm, setScaleBarUm] = useState(20);
  const [layoutSizeRatio, setLayoutSizeRatio] = useState(1000);
  const [roiSizeUnit, setRoiSizeUnit] = useState<RoiSizeUnit>('px');
  const [squareSizeLocked, setSquareSizeLocked] = useState(false);
  const [keepCropOnLoad, setKeepCropOnLoad] = useState(false);
  const [roiTargetSidePx, setRoiTargetSidePx] = useState(256);
  const [intensityExportTarget, setIntensityExportTarget] = useState<IntensityExportTarget>('merge');
  const [exportingRoi, setExportingRoi] = useState<RoiExportFormat | null>(null);
  const [roiMoveOffset, setRoiMoveOffset] = useState<{ x: number; y: number } | null>(null);
  const [roiResize, setRoiResize] = useState<ReturnType<typeof cropHandleAt>>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageCanvas = useRef<HTMLCanvasElement>(null);
  const overlayCanvas = useRef<HTMLCanvasElement>(null);
  const scatterCanvas = useRef<HTMLCanvasElement>(null);
  const profileCanvas = useRef<HTMLCanvasElement>(null);

  const enabledIntensityIds = useMemo(() => channelSettings.filter(setting => setting.enabled).map(setting => setting.id), [channelSettings]);
  const exclusionChannelUnavailable = exclusionChannelId !== null && !enabledIntensityIds.includes(exclusionChannelId);
  const canMask = channelConfirmed && !loading && !exportingRoi && enabledIntensityIds.length > 0 && !exclusionChannelUnavailable;
  const exclusionMasks = useMemo(() => {
    const masks = new Map<string, Uint8Array | null>();
    if (!activeExclusions.length || !image) return masks;
    const common = activeExclusions.filter(region => region.channelId === null);
    let commonMask: Uint8Array | null | undefined;
    for (const id of enabledIntensityIds) {
      const regions = displayExclusionsForChannel(activeExclusions, id);
      if (regions.length === common.length) {
        if (commonMask === undefined) commonMask = buildDisplayExclusionMask(image.width, image.height, common);
        masks.set(id, commonMask);
      } else {
        masks.set(id, buildDisplayExclusionMask(image.width, image.height, regions));
      }
    }
    return masks;
  }, [activeExclusions, image, enabledIntensityIds]);
  const analysisSignature = useMemo(() => JSON.stringify({ mode, channelAId, channelBId, intensityChannels: enabledIntensityIds, roi, backgroundRoi: backgroundMethod === 'roi' ? backgroundRoi : null, scanLine, thresholdMethod, manualA, manualB, backgroundMethod, lineWidth, sigma, pixelSize, allowDisplayOnly }), [mode, channelAId, channelBId, enabledIntensityIds, roi, backgroundRoi, scanLine, thresholdMethod, manualA, manualB, backgroundMethod, lineWidth, sigma, pixelSize, allowDisplayOnly]);
  const analysis = analysisState?.signature === analysisSignature ? analysisState : null;

  const channelA = image?.channels.find(channel => channel.id === channelAId) ?? image?.channels[0];
  const channelB = image?.channels.find(channel => channel.id === channelBId) ?? image?.channels[1] ?? image?.channels[0];
  const intensityChannels = useMemo(() => channelSettings.flatMap(setting => {
    if (!setting.enabled) return [];
    const channel = image?.channels.find(candidate => candidate.id === setting.id);
    return channel ? [{ setting, channel }] : [];
  }), [image, channelSettings]);
  const cicDisplayChannels = useMemo(() => intensityChannels.map(({ channel, setting }) => ({
    id: channel.id,
    label: setting.label || channel.label,
    color: PSEUDOCOLORS[setting.color].rgb,
    displayMin: setting.displayMin,
    displayMax: setting.displayMax,
  })), [intensityChannels]);
  const channelASetting = channelSettings.find(setting => setting.id === channelA?.id);
  const channelBSetting = channelSettings.find(setting => setting.id === channelB?.id);
  const displayColorA = channelASetting?.color ?? 'green';
  const displayColorB = channelBSetting?.color ?? 'red';
  const channelALabel = channelASetting?.label || channelA?.label || '通道 A';
  const channelBLabel = channelBSetting?.label || channelB?.label || '通道 B';
  const displaySettings = isColoc ? channelSettings : channelSettings.filter(setting => setting.enabled);
  const activeDisplaySetting = displaySettings.find(setting => setting.id === displayChannelId) ?? displaySettings[0];
  const activeDisplayChannel = image?.channels.find(channel => channel.id === activeDisplaySetting?.id);
  const maskTargetLabel = exclusionChannelId === null ? '全部显示通道' : channelSettings.find(setting => setting.id === exclusionChannelId)?.label;
  const nextDisplaySetting = nextEnabledChannel(channelSettings, activeDisplaySetting?.id ?? '');

  const histogram = useMemo(() => {
    if (!activeDisplayChannel) return null;
    const bins = new Uint32Array(64);
    const axisMin = activeDisplayChannel.integer ? 0 : percentileInRoi(activeDisplayChannel, image!.width, image!.height, null, 0);
    const axisMax = activeDisplayChannel.integer ? activeDisplayChannel.maxValue : percentileInRoi(activeDisplayChannel, image!.width, image!.height, null, 1);
    const range = Math.max(1e-12, axisMax - axisMin);
    const step = Math.max(1, Math.ceil(activeDisplayChannel.data.length / 250000));
    for (let index = 0; index < activeDisplayChannel.data.length; index += step) {
      const bin = Math.min(bins.length - 1, Math.max(0, Math.floor((Number(activeDisplayChannel.data[index]) - axisMin) / range * bins.length)));
      bins[bin]++;
    }
    const peak = Math.max(1, ...Array.from(bins, count => Math.log1p(count)));
    const points = [`0,32`, ...Array.from(bins, (count, index) => `${index / (bins.length - 1) * 100},${32 - Math.log1p(count) / peak * 30}`), `100,32`].join(' ');
    return { axisMin, axisMax, points };
  }, [activeDisplayChannel, image]);

  const previewSize = useMemo(() => {
    if (!image) return { width: 900, height: 540 };
    const scale = Math.min(1, 1500 / Math.max(image.width, image.height));
    return { width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale)) };
  }, [image]);

  const backgroundByChannel = useMemo(() => {
    const result = new Map<string, { mean: number; sd: number }>();
    if (!image) return result;
    image.channels.forEach(channel => {
      if (backgroundMethod === 'roi' && backgroundRoi) {
        const stats = intensityStats(channel, image.width, image.height, backgroundRoi);
        result.set(channel.id, { mean: stats.mean, sd: stats.sd });
      } else if (backgroundMethod === 'percentile') {
        result.set(channel.id, { mean: percentileInRoi(channel, image.width, image.height, roi, 0.05), sd: 0 });
      } else result.set(channel.id, { mean: 0, sd: 0 });
    });
    return result;
  }, [image, backgroundMethod, backgroundRoi, roi]);
  const displayBackgroundByChannel = useMemo(() => {
    const result = new Map<string, { mean: number; sd: number; floor: number }>();
    if (!image || !backgroundRoi) return result;
    image.channels.forEach(channel => {
      const stats = intensityStats(channel, image.width, image.height, backgroundRoi);
      const floor = stats.mean + DISPLAY_BACKGROUND_SD_MULTIPLIER * stats.sd;
      if (Number.isFinite(floor)) result.set(channel.id, { mean: stats.mean, sd: stats.sd, floor });
    });
    return result;
  }, [image, backgroundRoi]);
  const background = useMemo(() => ({
    a: backgroundByChannel.get(channelA?.id ?? '')?.mean ?? 0,
    b: backgroundByChannel.get(channelB?.id ?? '')?.mean ?? 0,
    sdA: backgroundByChannel.get(channelA?.id ?? '')?.sd ?? 0,
    sdB: backgroundByChannel.get(channelB?.id ?? '')?.sd ?? 0,
  }), [backgroundByChannel, channelA?.id, channelB?.id]);

  const load = useCallback(async (files?: FileList | File[]) => {
    const selected = Array.from(files ?? []);
    if (!selected.length) return;
    setLoading(true); setError(''); setAnalysis(null); setDownloadReady(null);
    try {
      const loaded = await loadImages(selected);
      const previousCrop = !isColoc && !cicMode && keepCropOnLoad ? roi : null;
      const retainedCrop = previousCrop ? positionPixelRoi(loaded.width, loaded.height, previousCrop, previousCrop.x, previousCrop.y) : null;
      if (previousCrop && !retainedCrop) {
        setError(`新图片 ${loaded.width} × ${loaded.height} px 放不下原裁剪框，未切换图片。请调整坐标或边长，或取消“换图保留位置和边长”后重试。`);
        return;
      }
      setImage(loaded);
      setViewport(FIT_VIEW);
      setSettingsPage('display');
      setShowOutput(false);
      setHand(false);
      const settings = initialChannelSettings(loaded);
      setDisplayExclusions([]); setExclusionsEnabled(true); setExclusionChannelId(null);
      setChannelSettings(settings); setChannelConfirmed(false); setDisplayChannelId(settings[0]?.id ?? '');
      const fluorescence = settings.filter(setting => setting.enabled);
      const green = loaded.channels.find(channel => channel.id === 'green') ?? loaded.channels.find(channel => channel.id === fluorescence[0]?.id) ?? loaded.channels[0];
      const red = loaded.channels.find(channel => channel.id === 'red') ?? loaded.channels.find(channel => channel.id === fluorescence[1]?.id) ?? loaded.channels[1] ?? loaded.channels[0];
      setChannelAId(green.id); setChannelBId(red.id);
      setRoi(retainedCrop); setBackgroundRoi(null); setScanLine(null); setView('overlay'); setIntensityExportTarget('merge'); setTool('roi');
      const loadedPixelSize = loaded.pixelSizeUm ?? 0;
      setPixelSize(loadedPixelSize); setScaleBarUm(20);
      setDisplayBlackPoint(0); setSuppressDisplayBackground(false); setShowScaleBar(true); setAllowDisplayOnly(false);
      setReferencePixelSize(0.2);
      setRoiSizeUnit(loadedPixelSize > 0 ? 'um' : 'px'); setSquareSizeLocked(retainedCrop ? squareSizeLocked : false); setRoiTargetSidePx(retainedCrop?.width ?? Math.min(256, loaded.width, loaded.height)); setRoiMoveOffset(null); setRoiResize(null); setDraft(null); setDragStart(null);
      if (retainedCrop && image && (image.width !== loaded.width || image.height !== loaded.height)) {
        setError('新旧图片尺寸不同，已按原像素坐标保留裁剪框；请确认视野与缩放一致。');
      }
    } catch (problem) {
      setImage(null);
      setError(problem instanceof Error ? problem.message : '无法读取该图像。');
    } finally { setLoading(false); }
  }, [isColoc, cicMode, keepCropOnLoad, roi, squareSizeLocked, image]);

  useEffect(() => {
    const canvas = imageCanvas.current;
    if (cicMode || !canvas || !image || !channelA || !channelB) return;
    canvas.width = previewSize.width; canvas.height = previewSize.height;
    const context = canvas.getContext('2d');
    if (!context) return;
    const pixels = context.createImageData(canvas.width, canvas.height);
    const displayChannels = isColoc
      ? [{ channel: channelA, setting: channelASetting, color: displayColorA, key: 'a' }, { channel: channelB, setting: channelBSetting, color: displayColorB, key: 'b' }]
      : intensityChannels.map(({ channel, setting }) => ({ channel, setting, color: setting.color, key: `channel:${channel.id}` }));
    const stretches = displayChannels.filter(item => view === 'overlay' || view === 'mask' || view === item.key).map(item => {
      const backgroundFloor = suppressDisplayBackground ? displayBackgroundByChannel.get(item.channel.id)?.floor : undefined;
      const range = resolveDisplayRange(item.channel, image.width, image.height, { displayMin: item.setting?.displayMin, displayMax: item.setting?.displayMax, displayFloor: backgroundFloor, blackPointPercent: displayBlackPoint });
      return { ...item, ...range, rgb: PSEUDOCOLORS[item.color].rgb, mask: exclusionMasks.get(item.channel.id) };
    });
    // Sample the visible source pixels directly, including fine details omitted at fit size.
    const columns = new Uint32Array(canvas.width);
    for (let x = 0; x < canvas.width; x++) {
      columns[x] = Math.floor(sourcePoint(viewport, (x + 0.5) / canvas.width, 0, image.width, image.height).x);
    }
    for (let y = 0; y < canvas.height; y++) {
      const sourceY = Math.floor(sourcePoint(viewport, 0, (y + 0.5) / canvas.height, image.width, image.height).y);
      for (let x = 0; x < canvas.width; x++) {
        const source = sourceY * image.width + columns[x];
        const target = (y * canvas.width + x) * 4;
        let red = 0, green = 0, blue = 0;
        for (const item of stretches) {
          if (item.mask?.[source]) continue;
          const value = Math.min(1, Math.max(0, (Number(item.channel.data[source]) - item.low) / item.range));
          red = Math.min(1, red + value * item.rgb[0]);
          green = Math.min(1, green + value * item.rgb[1]);
          blue = Math.min(1, blue + value * item.rgb[2]);
        }
        if (view === 'mask') {
          const positive = analysis?.coloc && Number(channelA.data[source]) - background.a > analysis.coloc.thresholdA && Number(channelB.data[source]) - background.b > analysis.coloc.thresholdB;
          if (positive) { red = green = blue = 1; } else { red *= .18; green *= .18; blue *= .18; }
        }
        pixels.data[target] = Math.round(red * 255); pixels.data[target + 1] = Math.round(green * 255); pixels.data[target + 2] = Math.round(blue * 255); pixels.data[target + 3] = 255;
      }
    }
    context.putImageData(pixels, 0, 0);
  }, [cicMode, image, channelA, channelB, channelASetting, channelBSetting, previewSize, viewport, view, analysis, background.a, background.b, displayColorA, displayColorB, isColoc, intensityChannels, displayBlackPoint, suppressDisplayBackground, displayBackgroundByChannel, exclusionMasks]);

  useEffect(() => {
    const canvas = overlayCanvas.current;
    if (!canvas || !image) return;
    canvas.width = previewSize.width; canvas.height = previewSize.height;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    const sx = canvas.width * viewport.zoom / image.width, sy = canvas.height * viewport.zoom / image.height;
    context.save();
    context.translate(-viewport.x * image.width * sx, -viewport.y * image.height * sy);
    const drawRect = (rect: Rect | null, color: string, label: string) => {
      const value = normalizedRect(rect); if (!value) return;
      context.strokeStyle = color; context.fillStyle = `${color}22`; context.lineWidth = 2;
      context.setLineDash([7, 5]); context.strokeRect(value.x * sx, value.y * sy, value.width * sx, value.height * sy);
      context.fillRect(value.x * sx, value.y * sy, value.width * sx, value.height * sy);
      context.setLineDash([]); context.font = '700 11px Arial'; context.fillStyle = color; context.fillText(label, value.x * sx + 7, value.y * sy + 16);
    };
    const drawLine = (line: Line | null) => {
      if (!line) return;
      context.strokeStyle = '#ffe487'; context.lineWidth = Math.max(2, lineWidth * (sx + sy) / 2); context.globalAlpha = .9;
      context.beginPath(); context.moveTo(line.x1 * sx, line.y1 * sy); context.lineTo(line.x2 * sx, line.y2 * sy); context.stroke(); context.globalAlpha = 1;
      context.fillStyle = '#ffe487'; context.beginPath(); context.arc(line.x1 * sx, line.y1 * sy, 4, 0, Math.PI * 2); context.arc(line.x2 * sx, line.y2 * sy, 4, 0, Math.PI * 2); context.fill();
    };
    const drawRoiHandles = (rect: Rect) => {
      const value = normalizedRect(rect); if (!value) return;
      const corners = [[value.x, value.y], [value.x + value.width, value.y], [value.x, value.y + value.height], [value.x + value.width, value.y + value.height]];
      corners.forEach(([x, y]) => {
        context.beginPath(); context.arc(x * sx, y * sy, 6, 0, Math.PI * 2);
        context.fillStyle = '#fff'; context.fill(); context.strokeStyle = COLORS.cyan; context.lineWidth = 2; context.stroke();
      });
    };
    const roiLabel = !isColoc && roi ? `边长 ${roiSideLabel(roi.width, pixelSize, roiSizeUnit)}` : 'ROI';
    drawRect(roi, COLORS.cyan, roiLabel); drawRect(backgroundRoi, COLORS.magenta, 'BG'); drawLine(scanLine);
    if (tool === 'exclude') displayExclusions.forEach((region, index) => {
      if ('rect' in region) drawRect(region.rect, '#ffad55', `遮罩 ${index + 1}`);
    });
    if (!isColoc && tool === 'roi' && roi && !squareSizeLocked) drawRoiHandles(roi);
    if (draft) {
      if ('width' in draft) drawRect(draft, tool === 'exclude' ? '#ffad55' : tool === 'background' ? COLORS.magenta : '#ffffff', tool === 'exclude' ? '展示遮罩' : tool === 'background' ? 'BG' : 'ROI');
      else drawLine(draft);
    }
    context.restore();
    if (showScaleBar && rulerPixelSize > 0) {
      const barPixels = scaleBarUm / rulerPixelSize * sx;
      if (barPixels > 2 && barPixels < canvas.width * .8) {
        const endX = canvas.width - 20, y = canvas.height - 22, startX = endX - barPixels;
        context.strokeStyle = 'rgba(0,0,0,.7)'; context.lineWidth = 7; context.beginPath(); context.moveTo(startX, y); context.lineTo(endX, y); context.stroke();
        context.strokeStyle = '#fff'; context.lineWidth = 3; context.beginPath(); context.moveTo(startX, y); context.lineTo(endX, y); context.stroke();
        context.font = '700 12px Arial'; context.textAlign = 'center'; context.fillStyle = '#fff'; context.fillText(`${scaleBarUm} µm`, (startX + endX) / 2, y - 8); context.textAlign = 'start';
      }
    }
  }, [image, previewSize, viewport, roi, backgroundRoi, scanLine, draft, tool, lineWidth, showScaleBar, pixelSize, scaleBarUm, rulerPixelSize, isColoc, squareSizeLocked, roiSizeUnit, displayExclusions]);

  useEffect(() => {
    const canvas = scatterCanvas.current;
    if (!canvas) return;
    const context = canvas.getContext('2d'); if (!context) return;
    const width = canvas.width = 640, height = canvas.height = 350;
    context.fillStyle = '#13272f'; context.fillRect(0, 0, width, height);
    context.strokeStyle = COLORS.grid; context.lineWidth = 1;
    for (let i = 1; i < 5; i++) { context.beginPath(); context.moveTo(i * width / 5, 0); context.lineTo(i * width / 5, height); context.moveTo(0, i * height / 5); context.lineTo(width, i * height / 5); context.stroke(); }
    if (!analysis?.coloc || !image || !channelA || !channelB) return;
    const points = scatterSample(channelA, channelB, image.width, image.height, roi, background.a, background.b);
    const maxA = Math.max(1, channelA.maxValue - background.a), maxB = Math.max(1, channelB.maxValue - background.b);
    context.fillStyle = 'rgba(78,234,231,.12)';
    for (let i = 0; i < points.a.length; i++) {
      const x = Math.min(width - 1, Math.max(0, points.a[i] / maxA * width));
      const y = height - Math.min(height - 1, Math.max(0, points.b[i] / maxB * height));
      context.fillRect(x, y, 2, 2);
    }
    const tx = analysis.coloc.thresholdA / maxA * width;
    const ty = height - analysis.coloc.thresholdB / maxB * height;
    context.strokeStyle = '#ffdb75'; context.lineWidth = 2; context.setLineDash([7, 5]);
    context.beginPath(); context.moveTo(tx, 0); context.lineTo(tx, height); context.moveTo(0, ty); context.lineTo(width, ty); context.stroke(); context.setLineDash([]);
    if (Number.isFinite(analysis.coloc.regressionSlope)) {
      context.strokeStyle = COLORS.magenta; context.lineWidth = 1.5;
      const y0 = height - analysis.coloc.regressionIntercept / maxB * height;
      const y1 = height - (analysis.coloc.regressionSlope * maxA + analysis.coloc.regressionIntercept) / maxB * height;
      context.beginPath(); context.moveTo(0, y0); context.lineTo(width, y1); context.stroke();
    }
  }, [analysis, image, channelA, channelB, roi, background]);

  useEffect(() => {
    const canvas = profileCanvas.current;
    if (!canvas) return;
    const context = canvas.getContext('2d'); if (!context) return;
    const width = canvas.width = 900, height = canvas.height = 300;
    context.fillStyle = '#fbfdfc'; context.fillRect(0, 0, width, height);
    context.strokeStyle = '#dbe5e5'; context.lineWidth = 1;
    for (let i = 1; i < 6; i++) { context.beginPath(); context.moveTo(0, i * height / 6); context.lineTo(width, i * height / 6); context.stroke(); }
    const profile = analysis?.profile; if (!profile?.distance.length) return;
    const valuesA = sigma > 0 ? profile.smoothA : profile.correctedA;
    const valuesB = sigma > 0 ? profile.smoothB : profile.correctedB;
    const min = Math.min(0, ...valuesA, ...valuesB), max = Math.max(1, ...valuesA, ...valuesB), range = max - min;
    const draw = (values: number[], color: string) => {
      context.strokeStyle = color; context.lineWidth = 3; context.beginPath();
      values.forEach((value, index) => { const x = index / Math.max(1, values.length - 1) * width; const y = height - (value - min) / range * height; if (!index) context.moveTo(x, y); else context.lineTo(x, y); });
      context.stroke();
    };
    draw(valuesA, PSEUDOCOLORS[displayColorA].css); draw(valuesB, PSEUDOCOLORS[displayColorB].css);
  }, [analysis, sigma, displayColorA, displayColorB]);

  const pointFromEvent = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (!image || box.width <= 0 || box.height <= 0) return { x: 0, y: 0 };
    const u = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    const v = Math.min(1, Math.max(0, (event.clientY - box.top) / box.height));
    return sourcePoint(viewport, u, v, image.width, image.height);
  };

  const makeDraft = (start: { x: number; y: number }, end: { x: number; y: number }) => {
    if (tool === 'line') return { x1: start.x, y1: start.y, x2: end.x, y2: end.y } as Line;
    if (!isColoc && tool === 'roi' && squareSizeLocked && roi && image) {
      return fitSquareRoi(image.width, image.height, end.x - roi.width / 2, end.y - roi.height / 2, roi.width);
    }
    if (!isColoc && tool === 'roi' && squareSizeLocked && image) {
      return fitSquareRoi(image.width, image.height, end.x - roiTargetSidePx / 2, end.y - roiTargetSidePx / 2, roiTargetSidePx);
    }
    const width = end.x - start.x, height = end.y - start.y;
    if (!isColoc && tool === 'roi') {
      const side = Math.max(Math.abs(width), Math.abs(height));
      return { x: start.x, y: start.y, width: (width < 0 ? -1 : 1) * side, height: (height < 0 ? -1 : 1) * side } as Rect;
    }
    return { x: start.x, y: start.y, width, height } as Rect;
  };

  const roiHandleAtPoint = (event: React.PointerEvent<HTMLCanvasElement>, point: { x: number; y: number }, rect: Rect) => {
    if (!image || squareSizeLocked) return null;
    const box = event.currentTarget.getBoundingClientRect();
    const scale = viewport.zoom * Math.min(box.width / image.width, box.height / image.height);
    return cropHandleAt(rect, point, scale, event.pointerType === 'touch');
  };

  const dragCrop = (point: { x: number; y: number }) => {
    if (!image || !roi) return;
    if (roiResize) {
      const { anchor, offset, directionX, directionY } = roiResize;
      const corner = { x: point.x + offset.x, y: point.y + offset.y };
      const resized = resizeSquareFromAnchor(image.width, image.height, anchor, corner, directionX, directionY);
      setRoi(resized);
      setRoiTargetSidePx(resized.width);
    } else if (roiMoveOffset) {
      setRoi(fitSquareRoi(image.width, image.height, point.x - roiMoveOffset.x, point.y - roiMoveOffset.y, roi.width));
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'brush' || !image || loading || exportingRoi || !event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointFromEvent(event);
    const selected = normalizedRect(roi);
    if (!isColoc && tool === 'roi' && selected) {
      const handle = roiHandleAtPoint(event, point, selected);
      if (handle) {
        setRoiResize(handle); setRoiMoveOffset(null); setDragStart(null); setDraft(null);
        event.currentTarget.style.cursor = handle.cursor;
        return;
      }
    }
    if (!isColoc && tool === 'roi' && selected && point.x >= selected.x && point.x <= selected.x + selected.width && point.y >= selected.y && point.y <= selected.y + selected.height) {
      setRoiMoveOffset({ x: point.x - selected.x, y: point.y - selected.y }); setDragStart(null); setDraft(null); return;
    }
    setRoiResize(null); setDragStart(point); setDraft(makeDraft(point, point));
  };
  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!event.isPrimary) return;
    const point = pointFromEvent(event);
    if (roiResize || roiMoveOffset) {
      dragCrop(point);
      return;
    }
    if (!dragStart) {
      const selected = normalizedRect(roi);
      if (!isColoc && tool === 'roi' && selected) {
        const handle = roiHandleAtPoint(event, point, selected);
        const inside = point.x >= selected.x && point.x <= selected.x + selected.width && point.y >= selected.y && point.y <= selected.y + selected.height;
        event.currentTarget.style.cursor = handle?.cursor ?? (inside ? 'move' : 'crosshair');
      } else event.currentTarget.style.cursor = '';
      return;
    }
    setDraft(makeDraft(dragStart, point));
  };
  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    // A left drag can end with the right button released last.
    if (!event.isPrimary) return;
    if (roiResize || roiMoveOffset) {
      dragCrop(pointFromEvent(event));
      setRoiResize(null); setRoiMoveOffset(null); event.currentTarget.style.cursor = ''; return;
    }
    if (!dragStart) return;
    const final = makeDraft(dragStart, pointFromEvent(event));
    if (tool === 'exclude' && image && 'width' in final) {
      if (!exclusionChannelUnavailable && Math.abs(final.width) >= 1 && Math.abs(final.height) >= 1) {
        const region = normalizeDisplayExclusion(image.width, image.height, final, exclusionChannelId);
        if (region) { setDisplayExclusions(current => [...current, region]); setExclusionsEnabled(true); }
      }
      setDragStart(null); setDraft(null); return;
    }
    if ('width' in final && Math.abs(final.width) > 2 && Math.abs(final.height) > 2) {
      if (tool === 'background') setBackgroundRoi(normalizedRect(final));
      else {
        const rect = normalizedRect(final);
        if (!rect || isColoc || !image) setRoi(rect);
        else {
          const fitted = fitSquareRoi(image.width, image.height, rect.x, rect.y, rect.width);
          setRoiTargetSidePx(fitted.width);
          setRoi(fitted);
        }
      }
    } else if ('width' in final && !isColoc && tool === 'roi' && image) {
      const point = pointFromEvent(event);
      const fitted = fitSquareRoi(image.width, image.height, point.x - roiTargetSidePx / 2, point.y - roiTargetSidePx / 2, roiTargetSidePx);
      setRoi(fitted); setRoiTargetSidePx(fitted.width);
    } else if (!('width' in final) && Math.hypot(final.x2 - final.x1, final.y2 - final.y1) > 2) setScanLine(final);
    setDragStart(null); setDraft(null);
  };

  const selectIntensityView = (target: IntensityExportTarget) => {
    setIntensityExportTarget(target);
    if (target.startsWith('channel:')) {
      const id = target.slice('channel:'.length);
      setView(target as `channel:${string}`);
      setDisplayChannelId(id);
      setExclusionChannelId(id);
    } else setView('overlay');
  };

  const selectTool = (next: Tool) => {
    setHand(false);
    setTool(next);
    setDragStart(null);
    setDraft(null);
    setRoiMoveOffset(null);
    setRoiResize(null);
    if (overlayCanvas.current) overlayCanvas.current.style.cursor = '';
  };

  const toggleMaskTool = (next: 'brush' | 'exclude', revealCanvas = true) => {
    selectTool(tool === next ? 'roi' : next);
    if (revealCanvas && tool !== next && window.matchMedia('(max-width: 699px)').matches) {
      overlayCanvas.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
  };

  const updateChannelSetting = (id: string, patch: Partial<ChannelSetting>) => {
    setChannelSettings(current => {
      if (patch.enabled && !current.find(setting => setting.id === id)?.enabled && current.filter(setting => setting.enabled).length >= 8) {
        setError('强度分析一次最多选择 8 个通道。');
        return current;
      }
      setError('');
      return current.map(setting => setting.id === id ? { ...setting, ...patch } : setting);
    });
    if ('enabled' in patch || 'label' in patch || 'color' in patch) setChannelConfirmed(false);
  };

  const setChannelDisplayPreset = (id: string, preset: DisplayPreset) => {
    if (!image) return;
    const channel = image.channels.find(candidate => candidate.id === id);
    if (!channel) return;
    const range = displayWindow(channel, image.width, image.height, preset);
    updateChannelSetting(id, { displayMin: range.min, displayMax: range.max, displayPreset: preset });
  };

  const resetDisplay = () => {
    if (!image) return;
    setChannelSettings(current => current.map(setting => {
      const channel = image.channels.find(candidate => candidate.id === setting.id);
      if (!channel) return setting;
      const range = displayWindow(channel, image.width, image.height, 'imagej');
      return { ...setting, displayMin: range.min, displayMax: range.max, displayPreset: 'imagej' };
    }));
    setDisplayBlackPoint(0); setSuppressDisplayBackground(false); setError('');
  };

  const setManualDisplayValue = (id: string, key: 'displayMin' | 'displayMax', value: number) => {
    if (!Number.isFinite(value)) return;
    const setting = channelSettings.find(candidate => candidate.id === id);
    if (!setting || (key === 'displayMin' ? value >= setting.displayMax : value <= setting.displayMin)) {
      setError('显示范围需要 Min 小于 Max。');
      return;
    }
    setError('');
    updateChannelSetting(id, { [key]: value, displayPreset: 'manual' });
  };

  const setSquareRoiSide = (value: number) => {
    if (!image || !Number.isFinite(value)) return;
    const sidePx = roiSizeUnit === 'px' ? value : value * MICRONS_PER_UNIT[roiSizeUnit] / pixelSize;
    if (!Number.isFinite(sidePx) || sidePx <= 0) return;
    const fitted = resizeSquareAtCenter(image.width, image.height, roi, sidePx);
    setRoiTargetSidePx(fitted.width);
    setRoi(fitted);
    return Number(roiSideInUnit(fitted.width, pixelSize, roiSizeUnit).toFixed(roiUnitPrecision(pixelSize, roiSizeUnit)));
  };

  const runAnalysis = () => {
    if (!image || !channelA || !channelB) return;
    if (!channelConfirmed) { setError('请先确认通道名称和伪彩。'); return; }
    if (image.displayOnly && !allowDisplayOnly) { setError('当前输入是伪彩、RGB 合并图或浏览器解码图。严谨定量请改用原始 OME-TIFF/灰度 TIFF；如只做探索，请先勾选风险确认。'); return; }
    if (mode === 'colocalization' && channelA.id === channelB.id) { setError('共定位必须选择两个不同的原始通道。'); return; }
    if (mode === 'intensity' && !intensityChannels.length) { setError('请至少勾选 1 个强度分析通道。'); return; }
    if (backgroundMethod === 'roi' && !backgroundRoi) { setError('请先选择“背景 ROI”工具并在图像上框选背景区域。'); return; }
    setBusy(true); setError('');
    requestAnimationFrame(() => {
      try {
        const coloc = mode === 'colocalization' ? calculateColocalization(channelA, channelB, image.width, image.height, roi, thresholdMethod, manualA, manualB, background.a, background.b) : null;
        const intensities = mode === 'intensity' ? intensityChannels.map(({ channel }) => {
          const channelBackground = backgroundByChannel.get(channel.id) ?? { mean: 0, sd: 0 };
          return { id: channel.id, stats: intensityStats(channel, image.width, image.height, roi, channelBackground.mean, channelBackground.sd) };
        }) : [];
        const profile = mode === 'intensity' && scanLine ? lineProfile(channelA, channelB, image.width, image.height, scanLine, lineWidth, sigma, background.a, background.b) : null;
        setAnalysis({ signature: analysisSignature, coloc, intensities, profile, createdAt: new Date().toISOString() });
      } catch (problem) { setError(problem instanceof Error ? problem.message : '分析失败。'); }
      finally { setBusy(false); }
    });
  };

  const saveText = (name: string, text: string, mime: string) => {
    setError(''); setDownloadReady(null);
    void saveFile(name, mime, () => new Blob([text], { type: mime }), setDownloadReady)
      .catch(problem => setError(problem instanceof Error ? problem.message : '文件保存失败，请重试。'));
  };

  const displayExclusionRecord = () => ({
    schema: 'FluoroScope display exclusions 2.0', createdAt: new Date().toISOString(),
    note: 'Manual display-only masking, not mycoplasma detection or evidence of contamination removal. Raw pixels and quantitative results are unchanged.',
    source: image ? { fileName: image.fileName, sourceFiles: image.sourceFiles, sha256: image.hash, width: image.width, height: image.height } : null,
    coordinates: 'Original image pixels; origin top-left; x right, y down; rectangle right/bottom edges exclusive; brush points trace a round stroke with diameter in pixels; null channelId means all channels.',
    enabled: exclusionsEnabled, regions: displayExclusions, crop: roi,
    channels: channelSettings, blackPointPercent: displayBlackPoint,
    backgroundSuppression: suppressDisplayBackground ? Object.fromEntries(displayBackgroundByChannel) : null,
    scaleBar: { shown: showScaleBar, lengthUm: scaleBarUm, displayPixelSizeUm: rulerPixelSize, calibrated: Number.isFinite(pixelSize) && pixelSize > 0 },
  });

  const exportRows = () => {
    if (!channelConfirmed) { setError('请先确认通道名称和伪彩。'); return; }
    if (!analysis || !image || !channelA || !channelB) return;
    const rows: (string | number)[][] = [
      ['section', 'channel', 'metric', 'value', 'unit'],
      ['metadata', '', 'file_name', image.fileName, ''], ['metadata', '', 'sha256', image.hash, ''],
      ['metadata', '', 'width', image.width, 'px'], ['metadata', '', 'height', image.height, 'px'],
      ['metadata', '', 'analysis_mode', mode, ''], ['metadata', '', 'display_only_input', image.displayOnly ? 'yes' : 'no', ''], ['metadata', '', 'pixel_size', pixelSize || '', pixelSize ? 'µm/px' : 'not_set'],
      ['metadata', '', 'background_method', backgroundLabels[backgroundMethod], ''],
      ['metadata', '', 'display_black_point', displayBlackPoint, '%'],
      ['metadata', '', 'display_background_suppression', suppressDisplayBackground && backgroundRoi ? `background ROI mean + ${DISPLAY_BACKGROUND_SD_MULTIPLIER} SD` : 'off', ''],
    ];
    if (suppressDisplayBackground && backgroundRoi) displayBackgroundByChannel.forEach((stats, id) => rows.push(['metadata', id, 'display_background_floor', stats.floor, 'A.U.']));
    if (analysis.coloc) {
      rows.push(
        ['metadata', 'A', 'channel_id', channelA.id, ''], ['metadata', 'A', 'source_label', channelA.label, ''], ['metadata', 'A', 'source_color', channelA.sourceColor ?? '', ''], ['metadata', 'A', 'display_label', channelALabel, ''], ['metadata', 'A', 'display_color', PSEUDOCOLORS[displayColorA].label, ''],
        ['metadata', 'B', 'channel_id', channelB.id, ''], ['metadata', 'B', 'source_label', channelB.label, ''], ['metadata', 'B', 'source_color', channelB.sourceColor ?? '', ''], ['metadata', 'B', 'display_label', channelBLabel, ''], ['metadata', 'B', 'display_color', PSEUDOCOLORS[displayColorB].label, ''],
      );
      if (channelASetting) rows.push(['metadata', 'A', 'display_min', channelASetting.displayMin, 'A.U.'], ['metadata', 'A', 'display_max', channelASetting.displayMax, 'A.U.'], ['metadata', 'A', 'display_preset', channelASetting.displayPreset, '']);
      if (channelBSetting) rows.push(['metadata', 'B', 'display_min', channelBSetting.displayMin, 'A.U.'], ['metadata', 'B', 'display_max', channelBSetting.displayMax, 'A.U.'], ['metadata', 'B', 'display_preset', channelBSetting.displayPreset, '']);
      rows.push(['metadata', '', 'threshold_method', thresholdLabels[thresholdMethod], '']);
      const entries: [string, number, string][] = [
        ['pearson_r', analysis.coloc.pearson, ''], ['pearson_below', analysis.coloc.pearsonBelow, ''], ['pearson_above', analysis.coloc.pearsonAbove, ''],
        ['M1_A_to_B', analysis.coloc.m1, ''], ['M2_B_to_A', analysis.coloc.m2, ''], ['tM1_A_to_B', analysis.coloc.tm1, ''], ['tM2_B_to_A', analysis.coloc.tm2, ''],
        ['manders_overlap', analysis.coloc.overlap, ''], ['Li_ICQ', analysis.coloc.icq, ''], ['coloc_pixels', analysis.coloc.colocPixels, 'px'], ['coloc_area', analysis.coloc.colocAreaPct, '%'],
        ['threshold_A', analysis.coloc.thresholdA, 'A.U.'], ['threshold_B', analysis.coloc.thresholdB, 'A.U.'],
      ];
      entries.forEach(([metric, value, unit]) => rows.push(['colocalization', '', metric, value, unit]));
    } else if (analysis.intensities.length) {
      const addIntensity = (label: string, color: Pseudocolor, stats: IntensityStats) => {
        rows.push(['metadata', label, 'display_color', PSEUDOCOLORS[color].label, '']);
        if (pixelSize) rows.push(['intensity', label, 'area', stats.pixels * pixelSize * pixelSize, 'µm²']);
        Object.entries(stats).forEach(([metric, value]) => rows.push(['intensity', label, metric, value, metric.includes('Pct') ? '%' : metric === 'pixels' ? 'px' : 'A.U.']));
      };
      analysis.intensities.forEach(result => {
        const setting = channelSettings.find(candidate => candidate.id === result.id);
        const channel = image.channels.find(candidate => candidate.id === result.id);
        if (setting && channel) {
          const label = setting.label || channel.label;
          rows.push(['metadata', label, 'channel_id', channel.id, ''], ['metadata', label, 'source_label', channel.label, ''], ['metadata', label, 'source_color', channel.sourceColor ?? '', '']);
          rows.push(['metadata', label, 'display_min', setting.displayMin, 'A.U.'], ['metadata', label, 'display_max', setting.displayMax, 'A.U.'], ['metadata', label, 'display_preset', setting.displayPreset, '']);
          addIntensity(label, setting.color, result.stats);
        }
      });
    }
    const warnings = [...image.warnings, ...(image.displayOnly ? ['本结果由展示图风险确认后生成，仅供探索。'] : []), ...(analysis.coloc?.warnings ?? []), ...(mode === 'colocalization' ? ['共定位不等于分子相互作用。'] : [])];
    warnings.forEach((warning, index) => rows.push(['warning', '', `warning_${index + 1}`, warning, '']));
    saveText(`${image.fileName.replace(/\.[^.]+$/, '')}_${mode}_metrics.csv`, rows.map(row => row.map(csvCell).join(',')).join('\n'), 'text/csv;charset=utf-8');
  };

  const exportProfile = () => {
    if (!channelConfirmed) { setError('请先确认通道名称和伪彩。'); return; }
    if (!analysis?.profile || !image || !channelA || !channelB) return;
    const profile = analysis.profile;
    const warnings = [...image.warnings, ...(image.displayOnly ? ['本结果由展示图风险确认后生成，仅供探索。'] : [])];
    const header = ['distance_px', 'distance_um', 'valid_count', 'raw_A', 'raw_B', 'background_corrected_A', 'background_corrected_B', 'smoothed_A', 'smoothed_B', 'sd_A', 'sd_B', 'channel_A_id', 'channel_A_source_label', 'channel_A_display_label', 'channel_A_source_color', 'channel_B_id', 'channel_B_source_label', 'channel_B_display_label', 'channel_B_source_color', 'warning_count', 'warnings'];
    const rows = profile.distance.map((distance, index) => [distance, pixelSize ? distance * pixelSize : '', profile.validCount[index], profile.rawA[index], profile.rawB[index], profile.correctedA[index], profile.correctedB[index], profile.smoothA[index], profile.smoothB[index], profile.sdA[index], profile.sdB[index], index === 0 ? channelA.id : '', index === 0 ? channelA.label : '', index === 0 ? channelALabel : '', index === 0 ? channelA.sourceColor ?? '' : '', index === 0 ? channelB.id : '', index === 0 ? channelB.label : '', index === 0 ? channelBLabel : '', index === 0 ? channelB.sourceColor ?? '' : '', index === 0 ? warnings.length : '', index === 0 ? warnings.join(' | ') : '']);
    saveText(`${image.fileName.replace(/\.[^.]+$/, '')}_line_profile.csv`, [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n'), 'text/csv;charset=utf-8');
  };

  const exportJson = () => {
    if (!channelConfirmed) { setError('请先确认通道名称和伪彩。'); return; }
    if (!analysis || !image || !channelA || !channelB) return;
    const payload = {
      schema: 'FluoroScope analysis 1.3', mode, createdAt: analysis.createdAt,
      displayExclusions: displayExclusions.length ? displayExclusionRecord() : undefined,
      source: { fileName: image.fileName, sourceFiles: image.sourceFiles, sha256: image.hash, format: image.format, width: image.width, height: image.height, pageCount: image.pageCount, displayOnly: image.displayOnly },
      channels: mode === 'colocalization'
        ? { a: { id: channelA.id, sourceLabel: channelA.label, label: channelALabel, sourceColor: channelA.sourceColor, bitDepth: channelA.bitDepth }, b: { id: channelB.id, sourceLabel: channelB.label, label: channelBLabel, sourceColor: channelB.sourceColor, bitDepth: channelB.bitDepth } }
        : intensityChannels.map(({ channel, setting }) => ({ id: channel.id, sourceLabel: channel.label, label: setting.label || channel.label, sourceColor: channel.sourceColor, bitDepth: channel.bitDepth, displayColor: setting.color })),
      parameters: { roi, backgroundRoi, backgroundMethod, background: mode === 'colocalization' ? background : Object.fromEntries(intensityChannels.map(({ channel }) => [channel.id, backgroundByChannel.get(channel.id) ?? { mean: 0, sd: 0 }])), thresholdMethod, manualThresholdPercent: { a: manualA, b: manualB }, displayColors: mode === 'colocalization' ? { a: displayColorA, b: displayColorB } : Object.fromEntries(intensityChannels.map(({ channel, setting }) => [channel.id, setting.color])), displayRanges: Object.fromEntries(channelSettings.map(setting => [setting.id, { min: setting.displayMin, max: setting.displayMax, preset: setting.displayPreset }])), displayBlackPointPercent: displayBlackPoint, displayBackgroundSuppression: { enabled: Boolean(suppressDisplayBackground && backgroundRoi), method: `background_roi_mean_plus_${DISPLAY_BACKGROUND_SD_MULTIPLIER}sd`, channels: Object.fromEntries(displayBackgroundByChannel) }, scaleBar: { shown: showScaleBar, lengthUm: scaleBarUm, mode: Number.isFinite(pixelSize) && pixelSize > 0 ? 'calibrated' : 'reference-unverified', displayPixelSizeUm: rulerPixelSize || null }, scanLine, lineChannels: { a: channelA.id, b: channelB.id }, lineWidthPx: lineWidth, gaussianSigmaPx: sigma, pixelSizeUm: pixelSize || null, comparison: 'strict >', costesSignificanceTest: false },
      results: mode === 'colocalization' ? { colocalization: analysis.coloc } : { intensities: analysis.intensities, lineProfile: analysis.profile },
      warnings: [...image.warnings, ...(image.displayOnly ? ['本结果由展示图风险确认后生成，仅供探索。'] : []), ...(analysis.coloc?.warnings ?? []), ...(mode === 'colocalization' ? ['共定位不等于分子相互作用。'] : [])],
    };
    saveText(`${image.fileName.replace(/\.[^.]+$/, '')}_${mode}_analysis.json`, JSON.stringify(payload, null, 2), 'application/json');
  };

  const exportRoiImage = async (format: RoiExportFormat) => {
    if (!image || !channelA || !channelB) { setError('请先导入图片。'); return; }
    if (!channelConfirmed) { setError('请先确认通道名称和伪彩。'); return; }
    if (!isColoc && !intensityChannels.length) { setError('请至少勾选 1 个要显示和导出的通道。'); return; }
    if (exportingRoi) return;
    setDownloadReady(null);
    setExportingRoi(format);
    try {
      setError('');
      const channels = isColoc
        ? [{ id: channelA.id, color: PSEUDOCOLORS[displayColorA].rgb, displayMin: channelASetting?.displayMin, displayMax: channelASetting?.displayMax, displayFloor: suppressDisplayBackground ? displayBackgroundByChannel.get(channelA.id)?.floor : undefined }, { id: channelB.id, color: PSEUDOCOLORS[displayColorB].rgb, displayMin: channelBSetting?.displayMin, displayMax: channelBSetting?.displayMax, displayFloor: suppressDisplayBackground ? displayBackgroundByChannel.get(channelB.id)?.floor : undefined }]
        : intensityChannels.map(({ channel, setting }) => ({ id: channel.id, color: PSEUDOCOLORS[setting.color].rgb, displayMin: setting.displayMin, displayMax: setting.displayMax, displayFloor: suppressDisplayBackground ? displayBackgroundByChannel.get(channel.id)?.floor : undefined }));
      const selectedIntensity = intensityChannels.find(({ channel }) => `channel:${channel.id}` === intensityExportTarget);
      const selectedIntensityIndex = intensityChannels.findIndex(({ channel }) => `channel:${channel.id}` === intensityExportTarget);
      const intensityJobs = intensityExportTarget === 'all'
        ? [{ view: 'overlay' as View, suffix: '00_Merge' }, ...intensityChannels.map(({ channel, setting }, index) => ({ view: `channel:${channel.id}` as View, suffix: `${String(index + 1).padStart(2, '0')}_${safeFilePart(setting.label || channel.label, `Channel_${index + 1}`)}` }))]
        : intensityExportTarget === 'merge'
          ? [{ view: 'overlay' as View, suffix: 'Merge' }]
          : [{ view: intensityExportTarget as View, suffix: `${String(Math.max(1, selectedIntensityIndex + 1)).padStart(2, '0')}_${safeFilePart(selectedIntensity?.setting.label || selectedIntensity?.channel.label || 'Channel')}` }];
      const colocSuffix = view === 'overlay' ? 'Merge' : view === 'a' ? `A_${safeFilePart(channelALabel, 'Channel_A')}` : view === 'b' ? `B_${safeFilePart(channelBLabel, 'Channel_B')}` : view === 'mask' ? 'Mask' : safeFilePart(view, 'Channel');
      const jobs = isColoc ? [{ view, suffix: colocSuffix }] : intensityJobs;
      const exportBounds = boundsFor(image.width, image.height, roi);
      const estimatedBatchRgbBytes = (exportBounds.x1 - exportBounds.x0) * (exportBounds.y1 - exportBounds.y0) * 3 * jobs.length;
      if (jobs.length > 1 && estimatedBatchRgbBytes > MAX_BATCH_RGB_BYTES) throw new Error('批量裁剪区域过大。为避免浏览器卡死，请缩小裁剪框，或改为分别导出单通道。');
      const extension = format === 'tiff' ? 'tif' : format;
      const mime = format === 'tiff' ? 'image/tiff' : format === 'jpg' ? 'image/jpeg' : 'image/png';
      const blankViews: string[] = [];
      const baseName = `${safeFilePart(image.fileName.replace(/\.[^.]+$/, ''), 'image')}_${roi ? `ROI-x${exportBounds.x0}-y${exportBounds.y0}` : 'Full'}-${exportBounds.x1 - exportBounds.x0}x${exportBounds.y1 - exportBounds.y0}px${activeExclusions.length ? '_展示遮罩' : ''}`;
      const batch = !isColoc && intensityExportTarget === 'all';
      const fileName = batch ? `${baseName}_Merge+Channels_${format.toUpperCase()}.zip` : `${baseName}_${jobs[0].suffix}.${extension}`;
      const saved = await saveFile(fileName, batch ? 'application/zip' : mime, async () => {
        const archiveEntries: Array<{ name: string; data: ArrayBuffer }> = [];
        for (const job of jobs) {
          const rendered = renderRoiPseudocolor({
            image,
            channels,
            roi,
            view: job.view,
            blackPointPercent: displayBlackPoint,
            displayExclusions: activeExclusions,
            pixelSizeUm: showScaleBar ? rulerPixelSize : null,
            scaleBarUm: showScaleBar ? scaleBarUm : null,
            mask: job.view === 'mask' && analysis?.coloc ? { channelAId: channelA.id, channelBId: channelB.id, thresholdA: analysis.coloc.thresholdA, thresholdB: analysis.coloc.thresholdB, backgroundA: background.a, backgroundB: background.b } : null,
          });
          if (!rendered.hasVisibleSignal) blankViews.push(job.suffix);
          if (showScaleBar && !rendered.scaleBar?.rendered) throw new Error(`${rendered.scaleBar?.reason ?? '比例尺无法显示。'}请增大裁剪框或缩短比例尺后再导出。`);
          const data = format === 'tiff'
            ? await encodePseudocolorTiff(rendered)
            : await (await renderedRoiToBlob(rendered, format)).arrayBuffer();
          archiveEntries.push({ name: `${baseName}_${job.suffix}.${extension}`, data });
        }
        if (batch && activeExclusions.length) archiveEntries.push({ name: 'display-exclusions.json', data: new TextEncoder().encode(JSON.stringify(displayExclusionRecord(), null, 2)).buffer as ArrayBuffer });
        return batch
          ? new Blob([await createStoredZip(archiveEntries)], { type: 'application/zip' })
          : new Blob([archiveEntries[0].data], { type: mime });
      }, setDownloadReady);
      if (saved && blankViews.length) setError(`文件已生成，但以下视图在当前选区及显示设置下全黑：${blankViews.join('、')}。请检查选区、导出通道，或降低 Min / 黑场并关闭显示去杂色后重试。`);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'ROI 图片导出失败。'); }
    finally { setExportingRoi(null); }
  };

  const roiText = roi
    ? isColoc
      ? `${Math.round(roi.width)} × ${Math.round(roi.height)} px${pixelSize ? ` / ${format(roi.width * pixelSize, 2)} × ${format(roi.height * pixelSize, 2)} µm` : ''}`
      : `边长 ${roiSideLabel(roi.width, pixelSize, roiSizeUnit)}`
    : '全图';
  const lineLength = scanLine ? Math.hypot(scanLine.x2 - scanLine.x1, scanLine.y2 - scanLine.y1) : 0;
  const allWarnings = [...(image?.warnings ?? []), ...(analysis?.coloc?.warnings ?? [])];
  const visibleWarnings = allWarnings.filter(warning => !warning.startsWith('已在浏览器本地直接读取 OIR') && !warning.startsWith('仅支持同目录不存在同名') && !warning.startsWith('当前直接读取模式已针对'));
  const intensityRows = intensityChannels.map(({ channel, setting }) => ({ channel, setting, stats: analysis?.intensities.find(result => result.id === channel.id)?.stats ?? null }));
  const primaryIntensity = analysis?.intensities[0]?.stats ?? null;
  const primaryIntensityLabel = intensityChannels[0]?.setting.label || intensityChannels[0]?.channel.label || '首个通道';
  const histogramPosition = (value: number) => histogram ? Math.min(100, Math.max(0, (value - histogram.axisMin) / Math.max(1e-12, histogram.axisMax - histogram.axisMin) * 100)) : 0;
  const roiUnitDigits = roiUnitPrecision(pixelSize, roiSizeUnit);
  const roiSideValue = roiSizeUnit === 'px'
    ? Math.round(roi?.width ?? roiTargetSidePx)
    : Number(roiSideInUnit(roi?.width ?? roiTargetSidePx, pixelSize, roiSizeUnit).toFixed(roiUnitDigits));
  const roiSideMin = roiSizeUnit === 'px' ? 1 : roiSideInUnit(1, pixelSize, roiSizeUnit);
  const roiSideMax = image ? roiSideInUnit(Math.min(image.width, image.height), pixelSize, roiSizeUnit) : 1;
  const roiSideStep = roiSideMin;
  // Commit after typing, so clearing/replacing a value never shrinks the ROI mid-entry.
  const roiSideInput = (label: string) => <input
    key={`${image?.hash}:${roiSizeUnit}:${roiSideValue}:${Boolean(roi)}`}
    aria-label={label} title="输入边长，按回车或离开输入框应用；Esc 取消"
    type="number" min={roiSideMin} max={roiSideMax} step={roiSideStep}
    defaultValue={roiSideValue}
    onBlur={event => {
      if (event.currentTarget.value === String(roiSideValue)) return;
      event.currentTarget.value = String(setSquareRoiSide(event.currentTarget.valueAsNumber) ?? roiSideValue);
    }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.currentTarget.value = String(roiSideValue); event.currentTarget.blur(); }
      if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
    }}
  />;
  const roiPositionInput = (axis: 'x' | 'y') => <input
    key={`${image?.hash}:${axis}:${roi?.[axis]}`}
    aria-label={`裁剪框 ${axis.toUpperCase()} 坐标（px）`}
    title="裁剪框左上角的原图像素坐标；回车应用，Esc 取消"
    type="number" min="0" max={image && roi ? (axis === 'x' ? image.width - roi.width : image.height - roi.height) : 0} step="1"
    defaultValue={roi?.[axis] ?? ''} disabled={!roi || loading} placeholder="先框选"
    onBlur={event => {
      if (!image || !roi || event.currentTarget.value === String(roi[axis])) return;
      const value = event.currentTarget.valueAsNumber;
      const moved = positionPixelRoi(image.width, image.height, roi, axis === 'x' ? value : roi.x, axis === 'y' ? value : roi.y);
      if (moved) { setRoi(moved); setError(''); }
      else setError(`${axis.toUpperCase()} 请输入 0–${axis === 'x' ? image.width - roi.width : image.height - roi.height} 范围内的整数，裁剪框未移动。`);
      event.currentTarget.value = String(moved?.[axis] ?? roi[axis]);
    }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.currentTarget.value = String(roi?.[axis] ?? ''); event.currentTarget.blur(); }
      if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
    }}
  />;
  const layoutReferenceCm = roi && pixelSize > 0 ? roi.width * pixelSize * layoutSizeRatio / 10000 : null;

  const referenceScaleControls = !(pixelSize > 0) && (
    <div className="field-help">
      <button type="button" onClick={() => { setReferencePixelSize(0.2); setScaleBarUm(20); setShowScaleBar(true); setError(''); }}>恢复参考默认值</button>
      <label className="number-field"><span>参考参数</span><input aria-label="标尺参考像素尺寸" type="number" min="0.000001" step="0.001" value={referencePixelSize} onChange={event => setReferencePixelSize(resolveRulerPixelSize(null, Number(event.target.value)))} /><span>µm/px</span></label>
      <small>无标定时自动使用参考值。默认 0.2 µm/px：20 µm 画为 100 px；仅示意，不参与测量，说明不写入图片。</small>
    </div>
  );

  const toggleResults = () => {
    setShowResults(current => !current);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };
  const messages = <>
          {error && <p className="error-message" role="alert">{error}</p>}
          {downloadReady && <div className="download-ready" role="status"><strong>文件已生成</strong><small title={downloadReady.name}>{downloadReady.name}</small><a href={downloadReady.url} download={downloadReady.name}>点击下载文件</a><p>若未自动下载，请点上方按钮。保存位置由微信 / 浏览器决定。</p></div>}
  </>;
  const imageExport = <>
    <div className="roi-export-panel">
      <div><strong>{roi ? isColoc ? `ROI ${Math.round(roi.width)} × ${Math.round(roi.height)} px` : `裁剪边长 ${roiSideLabel(roi.width, pixelSize, roiSizeUnit)}` : image ? `全图 ${image.width} × ${image.height} px` : '请先导入图片'}</strong><small>{desk
        ? `${intensityExportTarget === 'all' ? `ZIP · Merge + ${intensityChannels.length} 个单通道` : '伪彩展示图'}${showScaleBar ? ' · 含比例尺' : ''}`
        : `图片为伪彩，定量用 CSV / JSON。${showScaleBar ? ' 比例尺会写入图片。' : ''}`}</small></div>
      <div className="roi-export-controls">{!isColoc && <select aria-label="导出内容" value={intensityExportTarget} disabled={!image || Boolean(exportingRoi)} onChange={event => selectIntensityView(event.target.value as IntensityExportTarget)}><option value="merge">Merge（已勾选通道）</option>{intensityChannels.map(({ channel, setting }) => <option key={channel.id} value={`channel:${channel.id}`}>{setting.label || channel.label}</option>)}<option value="all">全部：Merge + 单通道（ZIP）</option></select>}<div className="export-actions"><button disabled={!image || !channelConfirmed || Boolean(exportingRoi)} onClick={() => { void exportRoiImage('png'); }}>{exportingRoi === 'png' ? '处理中…' : '导出 PNG'}</button><button disabled={!image || !channelConfirmed || Boolean(exportingRoi)} onClick={() => { void exportRoiImage('jpg'); }}>{exportingRoi === 'jpg' ? '处理中…' : '导出 JPG'}</button><button disabled={!image || !channelConfirmed || Boolean(exportingRoi)} onClick={() => { void exportRoiImage('tiff'); }}>{exportingRoi === 'tiff' ? '处理中…' : '导出 TIFF'}</button></div></div>
    </div>
    <ExportLocation compact={desk} />
  </>;
  const profileControls = <div className="profile-controls"><label>线宽<input type="number" min="1" max="101" value={lineWidth} onChange={event => setLineWidth(Math.max(1, Math.min(101, Number(event.target.value) || 1)))} />px</label><label>Gaussian σ<input type="number" min="0" max="20" step="0.5" value={sigma} onChange={event => setSigma(Math.max(0, Math.min(20, Number(event.target.value) || 0)))} />px</label></div>;
  const displayRisk = image?.displayOnly && <label className="risk-confirm"><input type="checkbox" checked={allowDisplayOnly} onChange={event => setAllowDisplayOnly(event.target.checked)} /><span><b>当前是展示图</b>仅在理解伪彩/合并 RGB 风险后进行探索性分析。</span></label>;
  return (
    <main className={desk ? 'app-shell intensity-desk' : 'app-shell'} id="top" data-review={desk && showResults}>
      <header className="topbar">
        <a className="brand" href="../" aria-label="FluoroScope 首页"><span className="brand-mark" aria-hidden="true"><i /><i /></span><span>FluoroScope</span></a>
        <nav aria-label="分析工具"><a className={isColoc ? 'active' : ''} href="../colocalization/">荧光共定位</a><a className={!isColoc ? 'active' : ''} href="../intensity/">荧光强度</a><a href="../edu/">EdU</a><a href="../scratch/">细胞划痕</a><a href="../transwell/">Transwell</a><a href="../cck8/">CCK-8</a><a href="../if-count/">切片计数</a><a href="../colony/">平板克隆</a></nav>
        <span className="privacy-badge"><i /> 本地分析 · 无需登录</span>
      </header>

      {!desk && <section className="intro analyzer-intro">
        <div><p className="eyebrow">{isColoc ? 'COLOCALIZATION' : 'INTENSITY'}</p><h1>{isColoc ? '荧光共定位分析' : '荧光强度分析'}</h1></div>
      </section>}

      {!isColoc && <div className="intensity-mode-switch" aria-label="强度分析模式">
        {desk && <h1>荧光强度分析</h1>}
        <button type="button" aria-pressed={!cicMode} className={!cicMode ? 'active' : ''} onClick={() => { if (cicMode) setIntensityMode('roi'); else if (showResults) toggleResults(); }}>普通 ROI / 线扫描</button>
        <button type="button" aria-pressed={cicMode} className={cicMode ? 'active' : ''} onClick={() => { setShowResults(false); setIntensityMode('cic'); }}>CIC 内外细胞配对</button>
        {desk && <>
          <span className="desk-file" title={image?.fileName}>{image?.fileName}</span>
          <button type="button" className="results-toggle" aria-expanded={showResults} aria-controls="results"
            onClick={toggleResults}>{showResults ? '← 返回工作台' : '完整结果 ↗'}
            {!showResults && visibleWarnings.length > 0 && <span className="desk-warning-count"> · {visibleWarnings.length} 提示</span>}
          </button>
        </>}
      </div>}

      <section className={`workspace ${cicMode ? 'cic-workspace' : ''}`} id="workspace" data-output={desk && showOutput}
        aria-label={isColoc ? '荧光共定位工作台' : '荧光强度工作台'}>
        {desk && <div className="desk-panel-switch" role="group" aria-label="侧栏">
          <button type="button" aria-pressed={!showOutput} onClick={() => setShowOutput(false)}>图像参数</button>
          <button type="button" aria-pressed={showOutput} onClick={() => setShowOutput(true)}>裁剪与导出</button>
        </div>}
        <aside className={`control-panel${desk && image ? ' has-image' : ''}`}>
          <div className="panel-heading"><span>输入与参数</span><small>{isColoc ? 'COLOC' : 'INTENSITY'}</small></div>
          <div className={`dropzone ${draggingFile ? 'dragging' : ''}`} role="button" tabIndex={0} onClick={() => fileInput.current?.click()} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') fileInput.current?.click(); }} onDragOver={event => { event.preventDefault(); setDraggingFile(true); }} onDragLeave={() => setDraggingFile(false)} onDrop={event => { event.preventDefault(); setDraggingFile(false); void load(event.dataTransfer.files); }}>
            <input ref={fileInput} type="file" multiple accept="image/png,image/jpeg,image/tiff,.tif,.tiff,.ome.tif,.ome.tiff,.oir" onChange={event => { void load(event.target.files ?? undefined); event.currentTarget.value = ''; }} />
            <span className="upload-glyph" aria-hidden="true">↑</span><strong>{loading ? '正在读取原始像素…' : image ? '更换图像' : '选择一个或多个文件'}</strong><small>Olympus FV3000 OIR 可直接打开<br />也支持 OME-TIFF 与分通道 TIFF</small><em>{image ? `${image.sourceFiles.length} 个文件 · ${image.channels.length} 个通道` : '选择文件'}</em>
          </div>
          {image && !desk && <div className="file-facts"><span>{image.format}</span><span>{image.width} × {image.height}</span><span>{image.channels.length} CH</span><span>{image.channels.map(channel => `${channel.bitDepth}-bit`).join(' / ')}</span></div>}
          {desk && image && <div className="desk-file-info" title={image.fileName}>
            <strong>{image.width} × {image.height} px</strong>
            <span>{image.channels.length} 通道 · {Array.from(new Set(image.channels.map(c => c.bitDepth))).join('/')} bit</span>
          </div>}
          {desk && channelConfirmed &&
            <button className="edit-channels" onClick={() => setChannelConfirmed(false)}>修改通道</button>}

          {(!desk || (image && !channelConfirmed)) && <div className={`field-group channel-manager ${channelConfirmed ? 'is-confirmed' : ''}`}>
            <p>{desk ? '通道与伪彩' : channelConfirmed ? '02 · 通道已确认' : '02 · 确认通道'}</p>
            {image && channelConfirmed ? <button className="channel-confirm compact" onClick={() => setChannelConfirmed(false)}>{channelSettings.length} 个通道 · 修改</button> : <>
              {channelSettings.map(setting => <div className={`channel-setting-row ${displayChannelId === setting.id ? 'active' : ''}`} key={setting.id} onFocusCapture={() => setDisplayChannelId(setting.id)}>
                {isColoc ? <span className="channel-check" title={setting.id}><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[setting.color].css }} /></span> : <label className="channel-check" title={setting.enabled ? '取消该通道' : '选择该通道'}><input type="checkbox" checked={setting.enabled} disabled={!setting.enabled && enabledIntensityIds.length >= 8} onChange={event => { updateChannelSetting(setting.id, { enabled: event.target.checked }); if (!event.target.checked && (view === `channel:${setting.id}` || intensityExportTarget === `channel:${setting.id}`)) { setView('overlay'); setIntensityExportTarget('merge'); } }} /><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[setting.color].css }} /></label>}
                <input aria-label={`${setting.label} 自定义名称`} value={setting.label} onChange={event => updateChannelSetting(setting.id, { label: event.target.value })} />
                <select aria-label={`${setting.label} 伪彩`} value={setting.color} onChange={event => updateChannelSetting(setting.id, { color: event.target.value as Pseudocolor })}>{Object.entries(PSEUDOCOLORS).map(([value, color]) => <option key={value} value={value}>{color.label}</option>)}</select>
              </div>)}
              {image && <button className="channel-confirm" onClick={() => { setChannelConfirmed(true); setError(''); }}>确认通道</button>}
              {image && <small className="field-help">OIR 优先采用 Olympus 原配色。</small>}
            </>}
          </div>}

          {channelConfirmed && <>
          {desk && <div className="desk-settings" role="group" aria-label="参数分组">
            {([['display', '亮度'], ['mask', '去杂色'], ['scale', '标尺'], ['analysis', '定量']] as const).map(([key, text]) =>
              <button key={key} type="button" aria-pressed={settingsPage === key} onClick={() => setSettingsPage(key)}>{text}</button>
            )}
          </div>}
          <div className={desk ? 'desk-fields' : 'shared-fields'} key={desk ? settingsPage : 'shared'}>
          {isColoc && <div className="field-group"><p>共定位通道</p><label><span className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorA].css }} />通道 A<select value={channelAId} onChange={event => setChannelAId(event.target.value)} disabled={!image}>{image?.channels.map(channel => <option key={channel.id} value={channel.id}>{channelSettings.find(setting => setting.id === channel.id)?.label || channel.label}</option>)}</select></label><label><span className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorB].css }} />通道 B<select value={channelBId} onChange={event => setChannelBId(event.target.value)} disabled={!image}>{image?.channels.map(channel => <option key={channel.id} value={channel.id}>{channelSettings.find(setting => setting.id === channel.id)?.label || channel.label}</option>)}</select></label></div>}

          {(!desk || settingsPage === 'display') && activeDisplaySetting && activeDisplayChannel && histogram && <div className="field-group display-window">
            {!desk && <p>显示范围</p>}
            <label className="wide-field">通道<select aria-label="亮度通道" value={activeDisplaySetting.id} onChange={event => { if (isColoc || cicMode) setDisplayChannelId(event.target.value); else selectIntensityView(`channel:${event.target.value}`); }}>{displaySettings.map(setting => <option key={setting.id} value={setting.id}>{setting.label}</option>)}</select></label>
            <div className="display-histogram-control">
              <svg className="display-histogram" viewBox="0 0 100 32" preserveAspectRatio="none" aria-label={`${activeDisplaySetting.label} 强度直方图`}>
                <polygon points={histogram.points} />
                <line className="min-marker" x1={histogramPosition(activeDisplaySetting.displayMin)} x2={histogramPosition(activeDisplaySetting.displayMin)} y1="0" y2="32" />
                <line className="max-marker" x1={histogramPosition(activeDisplaySetting.displayMax)} x2={histogramPosition(activeDisplaySetting.displayMax)} y1="0" y2="32" />
              </svg>
              <input className="display-max-slider" type="range" aria-label={`${activeDisplaySetting.label} 显示上限 Max`} title="拖动调整红色 Max 线" min={histogram.axisMin} max={histogram.axisMax} step={activeDisplayChannel.integer ? 1 : Math.max((histogram.axisMax - histogram.axisMin) / 1000, Number.EPSILON)} value={activeDisplaySetting.displayMax} onChange={event => { const value = Number(event.target.value); if (value > activeDisplaySetting.displayMin) setManualDisplayValue(activeDisplaySetting.id, 'displayMax', value); }} />
            </div>
            <div className="display-presets"><button className={activeDisplaySetting.displayPreset === 'raw' ? 'selected' : ''} onClick={() => setChannelDisplayPreset(activeDisplaySetting.id, 'raw')}>原始</button><button className={activeDisplaySetting.displayPreset === 'auto' ? 'selected' : ''} onClick={() => setChannelDisplayPreset(activeDisplaySetting.id, 'auto')}>自动</button><button className={activeDisplaySetting.displayPreset === 'imagej' ? 'selected' : ''} onClick={() => setChannelDisplayPreset(activeDisplaySetting.id, 'imagej')}>ImageJ</button></div>
            {!desk && <div className="display-values"><label>Min<input type="number" step={activeDisplayChannel.integer ? 1 : 'any'} value={Number(activeDisplaySetting.displayMin.toPrecision(7))} onChange={event => setManualDisplayValue(activeDisplaySetting.id, 'displayMin', Number(event.target.value))} /></label><label>Max<input type="number" step={activeDisplayChannel.integer ? 1 : 'any'} value={Number(activeDisplaySetting.displayMax.toPrecision(7))} onChange={event => setManualDisplayValue(activeDisplaySetting.id, 'displayMax', Number(event.target.value))} /></label></div>}
            {(['displayMin', 'displayMax'] as const).map(key => (
              <div className="display-slider-field" key={key}>
                <span>{key === 'displayMin' ? '黑场 Min · 压暗背景' : '白场 Max · 调整亮度'}</span>
                {desk && <input type="number" aria-label={key === 'displayMin' ? 'Min' : 'Max'}
                  step={activeDisplayChannel.integer ? 1 : 'any'} value={Number(activeDisplaySetting[key].toPrecision(7))}
                  onChange={event => setManualDisplayValue(activeDisplaySetting.id, key, Number(event.target.value))} />}
                <input type="range" aria-label={`${activeDisplaySetting.label} ${key === 'displayMin' ? '黑场 Min' : '白场 Max'}`} min={Math.min(histogram.axisMin, activeDisplaySetting.displayMin)} max={Math.max(histogram.axisMax, activeDisplaySetting.displayMax)} step={activeDisplayChannel.integer ? 1 : Math.max((histogram.axisMax - histogram.axisMin) / 1000, Number.EPSILON)} value={activeDisplaySetting[key]} onChange={event => {
                  const gap = activeDisplayChannel.integer ? 1 : Math.max((histogram.axisMax - histogram.axisMin) / 1000, Number.EPSILON);
                  const value = Number(event.target.value);
                  setManualDisplayValue(activeDisplaySetting.id, key, key === 'displayMin' ? Math.min(value, activeDisplaySetting.displayMax - gap) : Math.max(value, activeDisplaySetting.displayMin + gap));
                }} />
              </div>
            ))}
            {!cicMode && <label className="display-slider-field">
              <span>全通道压背景</span>
              <span className="display-percent"><input aria-label="全通道压背景百分比" type="number" min="0" max="99.9" step="0.1" value={displayBlackPoint} onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value)) setDisplayBlackPoint(Math.min(99.9, Math.max(0, value))); }} />%</span>
              <input aria-label="全通道压背景" type="range" min="0" max="99.9" step="0.1" value={displayBlackPoint} onChange={event => setDisplayBlackPoint(Number(event.target.value))} />
            </label>}
            <div className={desk ? 'desk-display-actions' : 'shared-fields'}>
            <button className="channel-confirm" onClick={resetDisplay}>重置显示</button>
            {!isColoc && !cicMode && <button className="channel-confirm display-next" title={nextDisplaySetting ? `下一通道：${nextDisplaySetting.label}` : '查看所有已勾选通道的合并图'} onClick={() => selectIntensityView(nextDisplaySetting ? `channel:${nextDisplaySetting.id}` : 'merge')}>{nextDisplaySetting ? '完成 → 下一通道' : '完成 → 查看 Merge'}</button>}
            </div>
            <small className="field-help">{desk ? '仅影响显示和导图。压暗过多可能隐藏弱信号。' : 'Min 向右压背景，Max 向左提亮；过强会隐藏弱信号。仅影响显示和导图。'}</small>
          </div>}

          {!cicMode && (!desk || settingsPage === 'mask') && <div className="field-group"><p>显示去杂色</p><label className="scale-toggle"><input type="checkbox" checked={suppressDisplayBackground} disabled={!image || !backgroundRoi} onChange={event => setSuppressDisplayBackground(event.target.checked)} /><span>背景 ROI 均值 + {DISPLAY_BACKGROUND_SD_MULTIPLIER} SD</span></label><small className="field-help">{backgroundRoi ? '仅改变显示和图片导出。' : '先在图中框选背景 ROI。'}</small></div>}

          {desk && settingsPage === 'mask' && <div className="field-group display-exclusions">
            <p>手动遮罩 · 同步到 Merge</p>
            <label className="wide-field">作用通道<select aria-label="新遮罩的作用通道" value={exclusionChannelId === null ? 'all' : `channel:${exclusionChannelId}`} disabled={loading || Boolean(exportingRoi)} onChange={event => {
              const id = event.target.value === 'all' ? null : event.target.value.slice('channel:'.length);
              setExclusionChannelId(id);
              if (view !== 'overlay') selectIntensityView(id === null ? 'merge' : `channel:${id}`);
            }}><option value="all">全部显示通道</option>{exclusionChannelUnavailable && <option value={`channel:${exclusionChannelId}`} disabled>该通道未勾选，请重新选择</option>}{intensityChannels.map(({ channel, setting }) => <option key={channel.id} value={`channel:${channel.id}`}>{setting.label || channel.label}</option>)}</select></label>
            <label className="brush-size">笔宽 <input aria-label="画笔直径" type="range" min="1" max="64" value={brushDiameter} onChange={event => setBrushDiameter(Number(event.target.value))} /><output>{brushDiameter} px</output></label>
            <div className="display-exclusion-actions mask-tool-switch">
              <button aria-pressed={tool === 'brush'} disabled={!canMask} onClick={() => toggleMaskTool('brush')}>{tool === 'brush' ? '完成涂画' : '画笔涂抹'}</button>
              <button aria-pressed={tool === 'exclude'} disabled={!canMask} onClick={() => toggleMaskTool('exclude')}>{tool === 'exclude' ? '完成框选' : '矩形框选'}</button>
            </div>
            <label className="scale-toggle"><input type="checkbox" checked={exclusionsEnabled} disabled={!displayExclusions.length || Boolean(exportingRoi)} onChange={event => setExclusionsEnabled(event.target.checked)} /><span>应用遮罩（{displayExclusions.length} 处）</span></label>
            <div className="display-exclusion-actions"><button disabled={!displayExclusions.length || Boolean(exportingRoi)} onClick={() => setDisplayExclusions(current => current.slice(0, -1))}>撤销上一处</button><button disabled={!displayExclusions.length || Boolean(exportingRoi)} onClick={() => setDisplayExclusions([])}>清空遮罩</button></div>
            {image && displayExclusions.length > 0 && <button className="channel-confirm" disabled={Boolean(exportingRoi)} onClick={() => saveText(`${safeFilePart(image.fileName.replace(/\.[^.]+$/, ''))}_展示遮罩记录.json`, JSON.stringify(displayExclusionRecord(), null, 2), 'application/json')}>导出遮罩记录</button>}
            <small className="field-help">原图与定量不变；不代表去除支原体。换图清空遮罩，导出另加“展示遮罩”后缀。</small>
          </div>}

          {desk && settingsPage === 'scale' && <div className="field-group">
            <p>标定与排版</p>
            <label className="number-field"><span>排版比例</span><input aria-label="排版比例分母" type="number" min="1" max="100000" step="100" value={layoutSizeRatio} onChange={event => setLayoutSizeRatio(Math.min(100000, Math.max(1, Math.round(Number(event.target.value) || 1))))} /><span>倍</span></label><small className="field-help">实际 : 排版 = 1 : {layoutSizeRatio}{layoutReferenceCm !== null ? ` → ${format(layoutReferenceCm, 4)} cm` : ''}；仅换算，不改变 ROI、定量或导出像素。</small><label className="number-field"><span>像素尺寸</span><input type="number" min="0" step="0.001" value={pixelSize} onChange={event => { const value = Math.max(0, Number(event.target.value) || 0); setPixelSize(value); if (!value) setRoiSizeUnit('px'); }} /><span>µm/px</span></label>{referenceScaleControls}
            <small className="field-help">比例尺长度和开关在「裁剪与导出」中调整。</small>
          </div>}
          {desk && settingsPage === 'analysis' && <>
            <div className="field-group"><p>线扫描</p><label><span className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorA].css }} />通道 A<select value={channelAId} onChange={event => setChannelAId(event.target.value)} disabled={!image}>{image?.channels.map(channel => <option key={channel.id} value={channel.id}>{channelSettings.find(setting => setting.id === channel.id)?.label || channel.label}</option>)}</select></label><label><span className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorB].css }} />通道 B<select value={channelBId} onChange={event => setChannelBId(event.target.value)} disabled={!image}>{image?.channels.map(channel => <option key={channel.id} value={channel.id}>{channelSettings.find(setting => setting.id === channel.id)?.label || channel.label}</option>)}</select></label>{profileControls}</div>
          </>}

          {isColoc && <div className="field-group"><p>阈值</p><label className="wide-field">方法<select value={thresholdMethod} onChange={event => setThresholdMethod(event.target.value as ThresholdMethod)}><option value="costes">Costes 自动</option><option value="otsu">Otsu 自动</option><option value="manual">手动阈值</option><option value="none">零阈值</option></select></label>{thresholdMethod === 'manual' && <div className="range-pair"><label>A {manualA}%<input type="range" min="0" max="100" value={manualA} onChange={event => setManualA(Number(event.target.value))} /></label><label>B {manualB}%<input type="range" min="0" max="100" value={manualB} onChange={event => setManualB(Number(event.target.value))} /></label></div>}</div>}

          {!cicMode && (!desk || settingsPage === 'analysis') && <div className="field-group"><p>{isColoc ? '背景与标尺' : '定量扣背景'}</p><label className="wide-field">方法<select value={backgroundMethod} onChange={event => setBackgroundMethod(event.target.value as BackgroundMethod)}><option value="none">不校正</option><option value="roi">背景 ROI 均值</option><option value="percentile">ROI 第 5 百分位</option></select></label>{isColoc && <><label className="number-field"><span>像素尺寸</span><input type="number" min="0" step="0.001" value={pixelSize} onChange={event => setPixelSize(Math.max(0, Number(event.target.value) || 0))} /><span>µm/px</span></label>{referenceScaleControls}<label className="scale-toggle"><input type="checkbox" checked={showScaleBar} onChange={event => setShowScaleBar(event.target.checked)} /><span>导出比例尺</span></label>{showScaleBar && <label className="number-field"><span>比例尺</span><input type="number" min="0.1" step="0.1" value={scaleBarUm} onChange={event => setScaleBarUm(Math.max(.1, Number(event.target.value) || .1))} /><span>µm</span></label>}</>}<small className="field-help">{isColoc ? '背景用于计算，标尺用于导图。' : '用于数值计算，与显示去杂色分开。'}</small></div>}
          {!desk && displayRisk}
          </div>
          </>}
        </aside>

        <div className="image-stage" style={cicMode ? { display: 'none' } : undefined}>
          <div className="stage-toolbar"><div className="view-switch"><button className={view === 'overlay' ? 'selected' : ''} onClick={() => { if (isColoc) setView('overlay'); else selectIntensityView('merge'); }}>Merge</button>{isColoc ? <><button className={view === 'a' ? 'selected' : ''} onClick={() => setView('a')}>通道 A</button><button className={view === 'b' ? 'selected' : ''} onClick={() => setView('b')}>通道 B</button><button className={view === 'mask' ? 'selected' : ''} onClick={() => setView('mask')} disabled={!analysis?.coloc}>Mask</button></> : intensityChannels.map(({ channel, setting }) => <button key={channel.id} title={setting.label || channel.label} className={view === `channel:${channel.id}` ? 'selected' : ''} onClick={() => selectIntensityView(`channel:${channel.id}`)}><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[setting.color].css }} />{(setting.label || channel.label).replace(/^Alexa Fluor\s+/i, 'AF ')}</button>)}</div><span>{tool === 'brush' && canMask ? `画笔 · ${maskTargetLabel} · ${brushDiameter} px` : activeExclusions.length ? '已应用展示遮罩 · 定量仍用原图' : '显示设置不影响定量'}</span></div>
          <PreviewNavigation key={image?.hash} enabled={Boolean(image) && !cicMode && !isColoc}
            viewport={viewport} setViewport={setViewport} tool={tool} hand={hand} setHand={setHand}
            onToggleBrush={canMask ? () => toggleMaskTool('brush', false) : undefined}
            actions={<>
              <button type="button" aria-pressed={tool === 'roi' && !hand} onClick={() => selectTool('roi')}
                title="框内拖动移位置，拖四角改边长">裁剪</button>
              {canMask && <>
                <button type="button" aria-pressed={tool === 'brush' && !hand} onClick={() => toggleMaskTool('brush', false)}
                  title="在图上点右键切换画笔，画笔模式下滚轮缩放">画笔</button>
                <label className="preview-pen-width">
                  <input aria-label="预览画笔直径" type="range" min={1} max={64} value={brushDiameter}
                    onChange={event => setBrushDiameter(Number(event.target.value))} />
                  <output>{brushDiameter} px</output>
                </label>
                <button type="button" title="撤销上一次展示遮罩" disabled={!displayExclusions.length}
                  onClick={() => setDisplayExclusions(current => current.slice(0, -1))}>撤销</button>
              </>}
            </>}>
            {!image && <div className="empty-canvas"><div className="scan-grid" /><span className="crosshair" aria-hidden="true" /><p>等待图像</p><small>可直接选择 FV3000 .oir 原始文件</small></div>}
            {image && <div className="canvas-stack" style={{
              aspectRatio: `${image.width}/${image.height}`,
              ...(desk ? { '--image-ratio': image.width / image.height } :
                { maxWidth: `${Math.min(previewSize.width, MAX_PREVIEW_HEIGHT * image.width / image.height)}px` }),
            }}>
              <canvas ref={imageCanvas} />
              <canvas ref={overlayCanvas} aria-label={`在图像上绘制${tool === 'roi' ? '分析 ROI' : tool === 'background' ? '背景 ROI' : tool === 'line' ? '线扫描' : '展示遮罩'}`}
                onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp}
                onPointerCancel={event => { setDragStart(null); setDraft(null); setRoiMoveOffset(null); setRoiResize(null); event.currentTarget.style.cursor = ''; }} />
              {tool === 'brush' && canMask && !cicMode && !isColoc && <DisplayBrush
                key={JSON.stringify([image.hash, exclusionChannelId, brushDiameter])}
                width={image.width} height={image.height} preview={previewSize} viewport={viewport} diameter={brushDiameter}
                onStroke={points => {
                  setDisplayExclusions(current => [...current, { channelId: exclusionChannelId, points, diameter: brushDiameter }]);
                  setExclusionsEnabled(true);
                }} />}
            </div>}
          </PreviewNavigation>
          <div className="stage-tools" aria-label="绘图工具">
            {(!desk || !image) && <button className={tool === 'roi' && !hand ? 'selected' : ''} onClick={() => selectTool('roi')}><b>□</b>{isColoc ? '分析 ROI' : '正方形裁剪'}</button>}
            <button className={tool === 'background' ? 'selected' : ''} onClick={() => {
              selectTool('background');
              if (desk) { setShowOutput(false); if (settingsPage !== 'analysis') setSettingsPage('mask'); }
            }}><b>▧</b>背景 ROI</button>
            {!isColoc && <button className={tool === 'line' ? 'selected' : ''} onClick={() => {
              selectTool('line'); setShowOutput(false); setSettingsPage('analysis');
            }}><b>╱</b>线扫描</button>}
            <span className="tool-spacer" />
            <button onClick={() => setRoi(null)}>使用全图</button>
            <button onClick={() => { setRoi(null); setBackgroundRoi(null); setScanLine(null); setSuppressDisplayBackground(false); setDisplayExclusions([]); }}>清除标注</button>
          </div>
          {desk ? <div className="stage-foot">
            <span>{roi ? roiText : '全图'}</span>
            {layoutReferenceCm !== null && <span>排版 1:{layoutSizeRatio} · {format(layoutReferenceCm, 4)} cm</span>}
            {scanLine && <span>线长 {format(lineLength, 1)} px{pixelSize ? ` / ${format(lineLength * pixelSize, 2)} µm` : ''}</span>}
          </div> : <div className="stage-foot"><span>ROI：{roiText}</span>
            <span>BG A/B：{format(background.a, 2)} / {format(background.b, 2)}</span>
          </div>}
          {!desk && imageExport}
        </div>

        <aside className="results-panel" style={cicMode ? { display: 'none' } : undefined}>
          <div className="panel-heading"><span>{desk ? '裁剪与导出' : '即时结果'}</span>
            <small>{desk ? roi ? `${roi.width} × ${roi.height} px` : '全图' : analysis ? 'READY' : 'PREVIEW'}</small>
          </div>
          {isColoc ? <>
            <div className="metric hero-metric"><small>Pearson&apos;s r</small><strong>{analysis?.coloc ? format(analysis.coloc.pearson) : '—'}</strong><span>强度线性相关</span></div>
            <div className="metric-row"><div className="metric"><small>tM1 · A→B</small><strong>{analysis?.coloc ? format(analysis.coloc.tm1) : '—'}</strong><span>A 信号与 B 共现</span></div><div className="metric"><small>tM2 · B→A</small><strong>{analysis?.coloc ? format(analysis.coloc.tm2) : '—'}</strong><span>B 信号与 A 共现</span></div></div>
            <div className="quick-stats"><span><small>双阳面积</small><b>{analysis?.coloc ? `${format(analysis.coloc.colocAreaPct, 2)}%` : '—'}</b></span><span><small>阈值 A</small><b>{analysis?.coloc ? format(analysis.coloc.thresholdA, 2) : '—'}</b></span><span><small>阈值 B</small><b>{analysis?.coloc ? format(analysis.coloc.thresholdB, 2) : '—'}</b></span></div>
          </> : desk && <>
            {image && <div className="desk-crop">
              <div className="crop-size-field"><span>边长</span>{roiSideInput('正方形边长')}<select aria-label="裁剪边长单位" value={roiSizeUnit} onChange={event => setRoiSizeUnit(event.target.value as RoiSizeUnit)}><option value="px">px</option><option value="um" disabled={!pixelSize}>µm</option><option value="mm" disabled={!pixelSize}>mm</option><option value="cm" disabled={!pixelSize}>cm</option></select></div>
              <div className="roi-position-fields">
                <label>左上 X（px）{roiPositionInput('x')}</label>
                <label>左上 Y（px）{roiPositionInput('y')}</label>
              </div>
              <div className="desk-crop-locks">
                <label className="scale-toggle"><input type="checkbox" checked={squareSizeLocked}
                  onChange={event => { setSquareSizeLocked(event.target.checked); setRoiResize(null); }} />固定边长</label>
                <label className="scale-toggle" title="换图保留位置和边长"><input type="checkbox"
                  aria-label="换图保留位置和边长" checked={keepCropOnLoad} disabled={loading}
                  onChange={event => setKeepCropOnLoad(event.target.checked)} />换图保留选区</label>
              </div>
              {keepCropOnLoad && <small>按原图像素复用，不自动校正视野漂移。</small>}
              <div className="desk-ruler">
                <label><input type="checkbox" checked={showScaleBar} onChange={event => setShowScaleBar(event.target.checked)} />显示比例尺</label>
                <input aria-label="比例尺长度" type="number" min="0.1" step="0.1" disabled={!showScaleBar}
                  value={scaleBarUm} onChange={event => setScaleBarUm(Math.max(.1, Number(event.target.value) || .1))} />
                <span>µm</span>
              </div>
              {showScaleBar && !pixelSize && <small>未标定，采用参考值 {rulerPixelSize} µm/px，仅供示意。</small>}
            </div>}
            {imageExport}
          </>}
          {!desk && messages}
          {desk && <div className="desk-summary">
            <div className="desk-summary-heading">
              {analysis ? <button type="button" className="desk-report" onClick={toggleResults}>各通道结果 ↗</button> : <strong>强度分析</strong>}
              <span>{backgroundLabels[backgroundMethod]}</span>
            </div>
            {channelConfirmed && displayRisk}
            {primaryIntensity && <>
              <p>{primaryIntensityLabel} · {primaryIntensity.pixels.toLocaleString()} px · {enabledIntensityIds.length} 通道</p>
              <dl>
                <div><dt>校正均值</dt><dd>{format(primaryIntensity.correctedMean, 2)}</dd></div>
                <div><dt>CTCF</dt><dd>{format(primaryIntensity.ctcf, 1)}</dd></div>
                <div><dt>饱和</dt><dd>{format(primaryIntensity.saturationPct, 2)}%</dd></div>
              </dl>
            </>}
          </div>}
          <button className="analyze-button" onClick={runAnalysis} disabled={!image || !channelConfirmed || busy || loading || Boolean(image?.displayOnly && !allowDisplayOnly)}>{busy ? '正在计算…' : image && !channelConfirmed ? '先确认通道' : image ? `运行${isColoc ? '共定位' : '强度'}分析` : '载入图像后分析'} <span>→</span></button>
          {!desk && <p className="run-note">{thresholdLabels[thresholdMethod]} · {backgroundLabels[backgroundMethod]}</p>}
        </aside>
        {!isColoc && intensityMode !== 'initial' && <div className="cic-panel-host" style={{ display: cicMode ? 'block' : 'none' }}>
          {error && <p className="error-message" role="alert">{error}</p>}
          <CicPairPanel image={image} channelConfirmed={channelConfirmed && !loading} allowDisplayOnly={allowDisplayOnly}
            displayChannels={cicDisplayChannels} />
        </div>}
        {desk && (error || downloadReady) && <div className="desk-notice">
          {messages}
          <button type="button" aria-label="关闭消息" onClick={() => { setError(''); setDownloadReady(null); }}>×</button>
        </div>}
      </section>

      <section className="detail-section" id="results" style={cicMode ? { display: 'none' } : undefined}>
        <div className="section-title"><h2>{isColoc ? '共定位结果' : '强度结果'}</h2>{analysis && <div className="export-actions"><button disabled={!channelConfirmed} onClick={exportRows}>指标 CSV</button><button disabled={!channelConfirmed} onClick={exportJson}>完整 JSON</button>{analysis.profile && <button disabled={!channelConfirmed} onClick={exportProfile}>线扫 CSV</button>}</div>}</div>
        {desk && (error || downloadReady) && messages}

        {isColoc && <div className="result-grid">
          <article className="result-card scatter-card"><header><div><span>共定位散点图</span><small>黄线：阈值 · 洋红线：Costes 回归</small></div><b>{analysis?.coloc ? thresholdLabels[thresholdMethod] : '等待分析'}</b></header><canvas ref={scatterCanvas} aria-label="通道 A 与 B 的强度散点图" /><div className="legend"><span><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorA].css }} />X：{channelALabel}</span><span><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorB].css }} />Y：{channelBLabel}</span></div></article>
          <article className="result-card coefficients"><header><div><span>共定位指标</span><small>相关与共现分开报告</small></div></header><dl><div><dt>Pearson（无阈值）</dt><dd>{analysis?.coloc ? format(analysis.coloc.pearson) : '—'}</dd></div><div><dt>Pearson（阈值下）</dt><dd>{analysis?.coloc ? format(analysis.coloc.pearsonBelow) : '—'}</dd></div><div><dt>Pearson（阈值上）</dt><dd>{analysis?.coloc ? format(analysis.coloc.pearsonAbove) : '—'}</dd></div><div><dt>Manders M1 / M2</dt><dd>{analysis?.coloc ? `${format(analysis.coloc.m1)} / ${format(analysis.coloc.m2)}` : '—'}</dd></div><div><dt>Manders tM1 / tM2</dt><dd>{analysis?.coloc ? `${format(analysis.coloc.tm1)} / ${format(analysis.coloc.tm2)}` : '—'}</dd></div><div><dt>Manders overlap</dt><dd>{analysis?.coloc ? format(analysis.coloc.overlap) : '—'}</dd></div><div><dt>Li ICQ</dt><dd>{analysis?.coloc ? format(analysis.coloc.icq) : '—'}</dd></div><div><dt>双阳性像素</dt><dd>{analysis?.coloc ? `${analysis.coloc.colocPixels.toLocaleString()} (${format(analysis.coloc.colocAreaPct, 2)}%)` : '—'}</dd></div></dl></article>
        </div>}

        {!isColoc && <>
          <article className="result-card intensity-card"><header><div><span>正方形 ROI 荧光强度</span><small>所有已勾选通道分别计算；RawIntDen、背景校正与 CTCF 基于原始像素值</small></div><b>{roi ? `ROI ${roiText}` : '全图'}</b></header><div className="table-wrap"><table><thead><tr><th>通道</th><th>像素数</th><th>Mean</th><th>Median</th><th>SD</th><th>Min–Max</th><th>RawIntDen</th><th>Background</th><th>Corrected Mean</th><th>CTCF</th><th>饱和</th></tr></thead><tbody>{intensityRows.map(({ channel, setting, stats }) => <tr key={channel.id}><td><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[setting.color].css }} />{setting.label || channel.label}</td><td>{stats ? stats.pixels.toLocaleString() : '—'}</td><td>{stats ? format(stats.mean, 2) : '—'}</td><td>{stats ? format(stats.median, 2) : '—'}</td><td>{stats ? format(stats.sd, 2) : '—'}</td><td>{stats ? `${format(stats.min, 1)}–${format(stats.max, 1)}` : '—'}</td><td>{stats ? format(stats.sum, 1) : '—'}</td><td>{stats ? format(stats.backgroundMean, 2) : '—'}</td><td>{stats ? format(stats.correctedMean, 2) : '—'}</td><td>{stats ? format(stats.ctcf, 1) : '—'}</td><td>{stats ? `${format(stats.saturationPct, 2)}%` : '—'}</td></tr>)}</tbody></table></div></article>
          <article className="result-card profile-card"><header><div><span>荧光线扫描</span><small>沿线每 1 px 双线性采样；线宽内取 mean ± sample SD</small></div>{profileControls}</header>{!scanLine && <p className="profile-empty">选择“线扫描”工具，在图像上拖出一条线；然后运行分析。</p>}<canvas ref={profileCanvas} aria-label="通道 A 与 B 的线扫描曲线" /><div className="legend"><span><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorA].css }} />通道 A · {channelALabel}</span><span><i className="dot" style={{ backgroundColor: PSEUDOCOLORS[displayColorB].css }} />通道 B · {channelBLabel}</span><span>横轴：{pixelSize ? `µm（${pixelSize} µm/px）` : 'pixel（未标定）'}</span><span>{sigma > 0 ? `显示 Gaussian σ=${sigma}px；CSV 保留原始曲线` : '未平滑'}</span></div></article>
        </>}

        <div className="qa-grid">
          <article className="qa-card"><span>输入</span>{image ? <p>{image.fileName} · {image.width} × {image.height} px · {image.channels.length} 通道 · {image.channels.map(channel => `${channel.bitDepth}-bit`).join(' / ')}{pixelSize > 0 ? ` · ${pixelSize} µm/px` : ''}</p> : <p>尚未载入图像。</p>}</article>
          <article className="qa-card warning"><span>提示</span><ul>{visibleWarnings.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}{isColoc && <li>共定位不能证明分子相互作用。</li>}<li>跨样本比较须保持采集参数一致。</li></ul></article>
        </div>
      </section>
      <footer><span>FluoroScope</span><span className="footer-links"><a href="../">首页</a><a href="https://github.com/weigenwu/IFA" target="_blank" rel="noreferrer">GitHub ↗</a></span></footer>
    </main>
  );
}
