import { useState } from 'react';
import { fitSquareRoi, resizeSquareAtCenter, type DisplayPreset } from '../lib/analysis';
import { adjustDisplay, bindChannel, CAPTION_LENGTH, columnRange, displayedColumn, isRgb, moveItem, panelCaption, validCrop, type Column, type Display, type Field, type Sheet } from '../lib/panel-model';
import { PSEUDOCOLORS } from '../lib/pseudocolors';
import type { PanelOptions } from '../lib/panel-export';

export const tabs = ['通道', '排版', '文字', '裁剪', '标尺'] as const;
export type Tab = typeof tabs[number];

function Caption({ label, hint, value, change }: {
  label: string; hint: string; value?: string; change: (value: string) => void;
}) {
  return <label className="fp-caption-input">{label}
    <textarea rows={2} aria-label={label} value={value ?? ''} placeholder={hint} maxLength={CAPTION_LENGTH}
      onChange={e => change(panelCaption(e.target.value))} />
  </label>;
}

function Numeric({ label, value, min, max, change, step = 'any', unit = '' }: {
  label: string; value: number | null; min: number; max: number; change: (value: number) => void; step?: number | 'any'; unit?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return <label className="fp-value">{label}
    <input aria-label={label} type="number" value={draft ?? (value === null ? '' : +value.toPrecision(9))} min={min} max={max} step={step}
      placeholder="未标定" onChange={e => setDraft(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(null); }}
      onBlur={() => {
        if (draft && Number.isFinite(+draft)) change(Math.min(max, Math.max(min, step === 1 ? Math.round(+draft) : +draft)));
        setDraft(null);
      }} />
    {unit && <span>{unit}</span>}
  </label>;
}

interface Props {
  usePicker: boolean; setUsePicker: (enabled: boolean) => void;
  sheet: Sheet; update: (next: Sheet) => void; row: number; col: number; setCol: (i: number) => void;
  tab: Tab; setTab: (tab: Tab) => void; report: (message: string) => void;
}

export default function PanelControls({ sheet, update, row, col, setCol, tab, setTab, report, usePicker, setUsePicker }: Props) {
  const { fields, columns, options: o } = sheet;
  const field = fields[row], column = displayedColumn(field, columns[col]);
  const [local, setLocal] = useState(false);
  const single = local || fields.some(f => f.adjustments.some(a => a.key === column.key));
  const { image, roi } = field;
  const src = image.channels[field.bindings.indexOf(column.key)];
  const scale = src?.maxValue || 1;
  const step = src?.integer ? 1 : scale / 1000;
  const lo = column.low * scale, hi = column.high * scale;
  const min = Math.min(0, lo), max = Math.max(scale, hi);
  const side = Math.min(image.width, image.height);
  function patchField(patch: Partial<Field>) {
    update({ ...sheet, fields: fields.map(f => f === field ? { ...f, ...patch } : f) });
  }
  function patchCol(patch: Partial<Column>) {
    update({ ...sheet, columns: columns.map((c, i) => i === col ? { ...c, ...patch } : c) });
  }
  function adjust(patch: Partial<Display>) { update(adjustDisplay(sheet, row, col, patch, single)); }
  function options(patch: Partial<PanelOptions>) { update({ ...sheet, options: { ...o, ...patch } }); }
  function move(step: number) {
    update({ ...sheet, columns: moveItem(columns, col, step) });
    setCol(col + step);
  }
  function setSide(size: number) {
    const rect = resizeSquareAtCenter(image.width, image.height, roi && { ...roi, width: roi.side, height: roi.side }, size);
    patchField({ roi: { x: rect.x, y: rect.y, side: rect.width } });
  }
  function syncRoi() {
    if (!roi) return;
    if (fields.some(f => !validCrop(f.image, roi))) return report('部分视野放不下此选区，未同步。请先减小边长或调整位置。');
    update({ ...sheet, fields: fields.map(f => ({ ...f, roi })) });
    report('已同步 ' + fields.length + ' 个视野的像素坐标与边长。');
  }
  return <aside className="fp-right">
    <nav className="fp-tabs" aria-label="组图参数">{tabs.map(t => <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>{t}</button>)}</nav>
    <div className="fp-settings" key={tab + row}>
      {tab === '通道' && <>
        <div className="fp-line">
          <select aria-label="编辑通道" value={col} onChange={e => setCol(+e.target.value)}>
            {columns.map((c, i) => <option key={c.key} value={i}>{c.name || '通道 ' + (i + 1)}</option>)}
          </select>
          <button title="通道前移" aria-label="通道前移" disabled={!col} onClick={() => move(-1)}>←</button>
          <button title="通道后移" aria-label="通道后移" disabled={col === columns.length - 1} onClick={() => move(1)}>→</button>
        </div>
        <label className="fp-field">列标题<input type="text" value={column.name} onChange={e => patchCol({ name: e.target.value })} /></label>
        <div className="fp-group fp-scope">
          <button aria-pressed={single} onClick={() => setLocal(true)}>仅当前视野</button>
          <button aria-pressed={!single} disabled={!src} title="将此通道的亮度和伪彩应用到所有视野" onClick={() => {
            if (single) update(adjustDisplay(sheet, row, col, {}, false));
            setLocal(false);
          }}>同列同步</button>
        </div>
        <div className="fp-palette">
          {Object.values(PSEUDOCOLORS).map(c => <button key={c.css} title={c.label} aria-label={c.label} aria-pressed={column.color === c.css}
            style={{ background: c.css }} disabled={!src} onClick={() => adjust({ color: c.css })} />)}
          <input type="color" aria-label="自定义伪彩" title="自定义伪彩" value={column.color} disabled={!src} onChange={e => adjust({ color: e.target.value })} />
        </div>
        <label className="fp-field">当前视野来源
          <select value={field.bindings.indexOf(column.key)} onChange={e => patchField(bindChannel(field, column.key, +e.target.value))}>
            <option disabled value={-1}>缺失 · 留空</option>
            {image.channels.map((c, i) => <option value={i} key={i}>{c.label} · {c.bitDepth} bit</option>)}
          </select>
        </label>
        {isRgb(image) && <small>RGB 是展示分量，无法还原原始荧光通道。</small>}
        {!column.enabled && <button onClick={() => patchCol({ enabled: true })}>启用此通道</button>}
        {src ? <>
          <div className="fp-divider" />
          {(['low', 'high', 'gamma'] as const).map((key, i) => {
            const label = ['黑场', '白场', 'Gamma'][i];
            const lower = [min, lo + step, .2][i], upper = [hi - step, max, 4][i];
            const value = [lo, hi, column.gamma][i];
            const change = (v: number) => adjust({ [key]: Math.max(lower, Math.min(upper, v)) / (i === 2 ? 1 : scale) });
            return <div key={key} className="fp-slider">
              <Numeric label={label} min={lower} max={upper} value={value} change={change} />
              <input aria-label={'调' + label} type="range" min={i === 2 ? .2 : min} max={i === 2 ? 4 : max} step={i === 2 ? .05 : step}
                value={value} onChange={e => change(+e.target.value)} />
            </div>;
          })}
          <div className="fp-group">{(['raw', 'auto', 'imagej'] as DisplayPreset[]).map((preset, i) =>
            <button key={preset} onClick={() => adjust({ ...columnRange(image, src, preset), gamma: 1 })}>{['原始', '自动', 'ImageJ'][i]}</button>)}</div>
          <small>{single ? '仅调整此视野，点「同列同步」可应用到整列。' : '亮度和伪彩同步到同列，原始像素不变。'}</small>
          {columns.some((c, i) => i !== col && c.enabled && field.bindings.includes(c.key) && displayedColumn(field, c).color === column.color) &&
            <small className="fp-color-tip">另有通道使用同色，可在上方更换伪彩。</small>}
        </> : <small>该视野没有这一路。选择已有来源可调换对应列。</small>}
      </>}
      {tab === '排版' && <>
        <div className="fp-group">{['视野按行', '视野按列'].map((t, i) => <button key={t} aria-pressed={o.transpose === !!i} onClick={() => options({ transpose: !!i })}>{t}</button>)}</div>
        <div className="fp-group">{[89, 120, 183].map(w => <button key={w} aria-pressed={o.widthMm === w} onClick={() => options({ widthMm: w })}>{w} mm</button>)}</div>
        <Numeric label="总宽" min={30} max={500} value={o.widthMm} change={widthMm => options({ widthMm })} unit="mm" />
        <Numeric label="间距" min={0} max={10} value={o.gapMm} change={gapMm => options({ gapMm })} unit="mm" />
        <Numeric label="字号" min={4} max={32} value={o.fontPt} change={fontPt => options({ fontPt })} unit="pt" />
        <label className="fp-field">分辨率<select value={o.dpi} onChange={e => options({ dpi: +e.target.value })}>
          {[150, 300, 600, 1200].map(d => <option key={d} value={d}>{d} DPI</option>)}</select></label>
        <div className="fp-group"><button aria-pressed={o.background === 'white'} onClick={() => options({ background: 'white' })}>白底</button>
          <button aria-pressed={o.background === 'black'} onClick={() => options({ background: 'black' })}>黑底</button></div>
        <label className="fp-check"><input type="checkbox" checked={o.labels} onChange={e => options({ labels: e.target.checked })} />显示行列标题</label>
        {'showSaveFilePicker' in window && <label className="fp-check"><input type="checkbox" checked={usePicker} onChange={e => setUsePicker(e.target.checked)} />导出时选择保存位置</label>}
      </>}
      {tab === '文字' && <>
        <h3 className="fp-text-name" title={field.name}>当前视野 · {field.name || row + 1}</h3>
        <Caption label="上方文字" hint="组别或处理名称" value={field.above} change={above => patchField({ above })} />
        <Caption label="下方文字" hint="浓度、时间等处理条件" value={field.below} change={below => patchField({ below })} />
        <label className="fp-check"><input type="checkbox" checked={!o.hideFieldNames && o.labels} disabled={!o.labels}
          onChange={e => options({ hideFieldNames: !e.target.checked })} />显示视野名称</label>
        <div className="fp-divider" />
        <h3>所有页通用</h3>
        <Caption label="页顶标题" hint="实验标题" value={o.header} change={header => options({ header })} />
        <Caption label="页底说明" hint="共同处理条件或备注" value={o.footer} change={footer => options({ footer })} />
        <Numeric label="字号" min={4} max={32} value={o.fontPt} change={fontPt => options({ fontPt })} unit="pt" />
        <small>每个文本框最多两行、{CAPTION_LENGTH} 字。</small>
      </>}
      {tab === '裁剪' && <>
        <h3>正方形选区</h3>
        <small>拖动框选，拉角缩放。当前视野各通道同步。</small>
        <Numeric label="边长" value={roi?.side ?? side} min={1} max={side} step={1} change={setSide} unit="px" />
        {field.pixelSizeUm && <Numeric label="实际边长" value={+((roi?.side ?? side) * field.pixelSizeUm).toFixed(5)} min={field.pixelSizeUm}
          max={side * field.pixelSizeUm} change={v => setSide(v / field.pixelSizeUm!)} unit="µm" />}
        {roi ? <>
          {(['x','y'] as const).map(axis => <Numeric key={axis} label={'左上角 ' + axis.toUpperCase()} min={0} max={(axis === 'x' ? image.width : image.height) - roi.side} step={1} value={roi[axis]}
            change={v => { const r = fitSquareRoi(image.width, image.height, axis === 'x' ? v : roi.x, axis === 'y' ? v : roi.y, roi.side); patchField({ roi: { ...roi, x: r.x, y: r.y } }); }} unit="px" />)}
          <button disabled={fields.length < 2} onClick={syncRoi}>同步位置和边长到全部视野</button>
          <button onClick={() => patchField({ roi: null })}>当前视野恢复全图</button>
        </> : <button onClick={() => setSide(side / 2)}>居中框选</button>}
        <button className="fp-primary" onClick={() => setTab('排版')}>查看组图</button>
      </>}
      {tab === '标尺' && <>
        <label className="fp-field">显示位置<select value={o.scaleBar} onChange={e => options({ scaleBar: e.target.value as PanelOptions['scaleBar'] })}>
          <option value="last">{sheet.merge ? '仅 Merge' : '最后一个通道'}</option><option value="all">所有图像</option><option value="none">不显示</option>
        </select></label>
        <Numeric label="标尺长度" value={o.barUm} min={.001} max={100000} change={barUm => options({ barUm })} unit="µm" />
        <div className="fp-divider" />
        <h3>当前视野</h3>
        <Numeric label="像素尺寸" value={field.pixelSizeUm} min={1e-9} max={1e6} change={pixelSizeUm => patchField({ pixelSizeUm })} unit="µm/px" />
        <small>{image.pixelSizeUm ? '文件标定为 ' + (+image.pixelSizeUm.toPrecision(8)) + ' µm/px'
          : field.referencePixelSizeUm ? '未标定时使用参考值 ' + field.referencePixelSizeUm + ' µm/px，仅供示意。'
          : '未读取到标定。请按采集记录填写，留空时不画标尺。'}</small>
        <button disabled={field.pixelSizeUm === image.pixelSizeUm} onClick={() => patchField({ pixelSizeUm: image.pixelSizeUm })}>恢复文件标定</button>
        <button disabled={!field.pixelSizeUm || !fields.some(f => !f.pixelSizeUm)} onClick={() => update({ ...sheet,
          fields: fields.map(f => f.pixelSizeUm ? f : { ...f, pixelSizeUm: field.pixelSizeUm }) })}>应用到未标定视野</button>
      </>}
    </div>
  </aside>;
}
