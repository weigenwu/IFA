'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { safeFilePart } from '../lib/export-archive';
import { saveFile, type PreparedDownload } from '../lib/save-file';
import { appendFields, displayedColumn, emptySheet, isRgb, moveItem, restoreSheet, serializeSheet, type Field, type Sheet } from '../lib/panel-model';
import { drawPanelPreview, exportPanel, layoutPanel, layoutPanelSlide, type PanelFigure, type PanelFormat, type PanelLayout } from '../lib/panel-export';
import { adjustmentPreview, createPreviewRenderer, fullField, renderSheet } from '../lib/panel-render';
import { panelDemo } from '../lib/panel-demo';
import { errorText, usePanelImporter } from './panel-importer';
import PanelControls, { type Tab } from './panel-controls';
import PanelRoi from './panel-roi';
import './panel.css';

const formats = {
  png: ['PNG', 'image/png'], tiff: ['TIFF', 'image/tiff'], jpg: ['JPG', 'image/jpeg'],
  svg: ['SVG · Illustrator', 'image/svg+xml'], pptx: ['PPTX · 多页可编辑', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
};

function Icon({ name }: { name: 'folder' | 'image' | 'download' | 'lock' | 'save' | 'remove' | 'grid' }) {
  const paths = {
    folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18',
    image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M3 17l5-5 4 4 4-5 5 5 M8 7a1.25 1.25 0 1 0 .01 0',
    download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
    lock: 'M5 10h14v11H5Z M8 10V7a4 4 0 1 1 8 0v3 M12 14v3',
    save: 'M3 3h14l4 4v14H3Z M7 3v6h9V3 M7 21v-8h10v8',
    remove: 'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7',
    grid: 'M3 3h7v7H3Z M14 3h7v7h-7Z M3 14h7v7H3Z M14 14h7v7h-7Z',
  };
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function Start({ files, folder, openDemo, editing, setEditing }: {
  files: () => void; folder: () => void; openDemo: (s: Sheet) => void; editing: boolean; setEditing: (edit: boolean) => void;
}) {
  const strip = useRef<HTMLCanvasElement>(null);
  const sample = useRef<Sheet | null>(null);
  function demo() {
    return sample.current ??= appendFields(emptySheet, panelDemo().map(image => ({ image, name: image.fileName })));
  }
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!strip.current) return;
      const sheet = demo();
      const row = renderSheet({ ...sheet, fields: sheet.fields.slice(0, 1) }).rows[0];
      const ctx = strip.current.getContext('2d');
      row.cells.forEach((cell, i) => { if (cell) ctx?.drawImage(cell, 76, 76, 360, 360, i * 372, 0, 360, 360); });
    }, 30);
    return () => clearTimeout(timer);
  }, []);
  return <section className="fp-start">
    <div className="fp-intro">
      <h1>导入荧光图</h1>
      <p>拖入图片或文件夹，自动匹配视野和通道</p>
      <div className="fp-sample">
        <canvas ref={strip} width="1476" height="360" aria-label="模拟示例，蓝、绿、红通道及合并图" />
        <div>{['DAPI', 'Phalloidin', 'LAMP1', 'Merge'].map(c => <span key={c}>{c}</span>)}</div>
      </div>
      <div className="fp-group fp-choice">
        <button aria-pressed={editing} onClick={() => setEditing(true)}>先调图</button>
        <button aria-pressed={!editing} onClick={() => setEditing(false)}>直接组图</button>
      </div>
      <div className="fp-start-buttons">
        <button className="fp-primary" onClick={files}><Icon name="image" />选择图片</button>
        <button onClick={folder}><Icon name="folder" />选择文件夹</button>
      </div>
      <small>OIR · LIF · CZI（未压缩） · TIFF · PNG · JPG</small>
      <button className="fp-plain fp-try" onClick={() => openDemo(demo())}><Icon name="grid" />试用模拟示例 <span>→</span></button>
    </div>
  </section>;
}

function CropEditor({ field, columns, change }: { field: Field; columns: Sheet['columns']; change: (f: Field) => void }) {
  const { image, bindings, adjustments, exclusions } = field;
  const source = useMemo(() => fullField({ image, bindings, adjustments, exclusions, roi: null, name: '', pixelSizeUm: null }, columns), [image, bindings, adjustments, exclusions, columns]);
  if (!source) return <p>请启用当前视野的通道。</p>;
  return <PanelRoi image={source} width={image.width} height={image.height} roi={field.roi} onChange={roi => change({ ...field, roi })} />;
}

type View = '单通道' | 'Merge' | '原始灰度';
function SinglePreview({ field, columns, col, view, setView, next }: {
  field: Field; columns: Sheet['columns']; col: number; view: View; setView: (view: View) => void; next: () => void;
}) {
  const source = useMemo(() => view === 'Merge' ? fullField(field, columns)
    : adjustmentPreview(field, columns[col], view === '原始灰度'), [field, columns, col, view]);
  return <>
    <div className="fp-crop">
      {source ? <PanelRoi readOnly image={source} width={field.image.width} height={field.image.height} />
        : <p>当前视野没有该通道，请切换通道或检查来源。</p>}
    </div>
    <div className="fp-switch">
      {(['单通道', 'Merge', '原始灰度'] as const).map(v => <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{v}</button>)}
      <button onClick={next} disabled={columns.filter(c => c.enabled && field.bindings.includes(c.key)).length < 2}>下一通道 →</button>
    </div>
  </>;
}

function Preview({ figure, layout, select, slides }: { figure: PanelFigure; layout: PanelLayout; select: (row: number, column: number) => void; slides: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(1);
  useLayoutEffect(() => { if (canvas.current) drawPanelPreview(figure, canvas.current, 2400, layout); }, [figure, layout]);
  return <>
    <div className="fp-viewport">
      <div className="fp-paper" style={{ width: (100 * zoom) + '%', height: (100 * zoom) + '%' }}>
        <canvas ref={canvas} aria-label="荧光组图预览" title="点击图像选择视野和通道" onClick={e => {
          const box = e.currentTarget.getBoundingClientRect();
          const x = (e.clientX - box.left) * layout.width / box.width;
          const y = (e.clientY - box.top) * layout.height / box.height;
          const tile = layout.tiles.find(t => x >= t.x && x < t.x + t.width && y >= t.y && y < t.y + t.height);
          if (tile) select(tile.row, tile.column);
        }} />
      </div>
    </div>
    <div className="fp-zoom">
      <button aria-label="缩小组图" disabled={zoom <= 1} onClick={() => setZoom(zoom - .5)}>−</button>
      <button title="适应窗口" onClick={() => setZoom(1)}>{zoom === 1 ? '适应窗口' : zoom + '×'}</button>
      <button aria-label="放大组图" disabled={zoom >= 5} onClick={() => setZoom(zoom + .5)}>+</button>
    </div>
    <small className="fp-dimensions">{slides ? 'PowerPoint　·　16:9　·　图片与文字可编辑'
      : <>{layout.widthMm} × {layout.heightMm.toFixed(1)} mm　·　{layout.width} × {layout.height} px　·　{layout.options.dpi} DPI</>}</small>
  </>;
}

type PanelProps = {
  sheet: Sheet; update: (sheet: Sheet) => void; transfers: number; onIntensity: () => void;
};

export default function PanelAnalyzer({ sheet, update, transfers, onIntensity }: PanelProps) {
  const [seenTransfers, setSeenTransfers] = useState(0);
  const [row, setRow] = useState(0), [col, setCol] = useState(0);
  const [tab, setTab] = useState<Tab>('通道');
  const [editing, setEditing] = useState(true);
  const [view, setView] = useState<View>('单通道');
  const [notice, report] = useState('');
  const [format, setFormat] = useState<PanelFormat>('png');
  const [perSlide, setPerSlide] = useState(1);
  const [busy, setBusy] = useState('');
  const [usePicker, setUsePicker] = useState(false);
  const [ready, setReady] = useState<PreparedDownload | null>(null);
  const json = useRef<HTMLInputElement>(null);
  const rows = useRef<HTMLDivElement>(null);
  const { fields, columns, merge, singles } = sheet;
  const field = fields[row];
  const demo = field?.image.format === '模拟荧光';
  const cropping = tab === '裁剪';
  const ppt = format === 'pptx';
  const pageSize = ppt ? perSlide : 0;
  const page = pageSize ? Math.floor(row / pageSize) : 0;
  const pages = pageSize ? Math.ceil(fields.length / pageSize) : 1;
  const start = page * pageSize;
  function selectTab(next: Tab) {
    setTab(next);
    if (next === '排版' || next === '标尺' || next === '文字') setEditing(false);
  }
  function selectChannel(index: number) {
    setCol(index); setView('单通道');
  }
  function nextChannel() {
    for (let i = 1; i <= columns.length; i++) {
      const index = (col + i) % columns.length, c = columns[index];
      if (c.enabled && field.bindings.includes(c.key)) return selectChannel(index);
    }
  }
  const importer = usePanelImporter((inputs, messages) => {
    const base = demo ? emptySheet : sheet;
    const next = appendFields(base, inputs);
    const first = next.fields[base.fields.length];
    setRow(base.fields.length); setCol(Math.max(0, next.columns.findIndex(c => c.enabled && first.bindings.includes(c.key))));
    setView(isRgb(first.image) ? 'Merge' : '单通道'); setTab('通道'); update(next); setReady(null);
    report(messages.join(' '));
  }, report);
  useEffect(() => () => { if (ready) URL.revokeObjectURL(ready.url); }, [ready]);
  useLayoutEffect(() => {
    rows.current?.children[row]?.scrollIntoView({ block: 'nearest' });
  }, [row, fields.length, transfers]);
  const pageSheet = useMemo(() => pageSize
    ? { ...sheet, fields: sheet.fields.slice(start, start + pageSize) } : sheet, [sheet, start, pageSize]);
  const drawPreview = useMemo(() => createPreviewRenderer(), []);
  const preview = useMemo(() => {
    if (!pageSheet.fields.length || cropping || editing || transfers !== seenTransfers) return null;
    try {
      const figure = drawPreview(pageSheet);
      return { figure, layout: pageSize ? layoutPanelSlide(figure, pageSize) : layoutPanel(figure) };
    } catch (e) { return { error: errorText(e) }; }
  }, [pageSheet, pageSize, cropping, editing, transfers, seenTransfers, drawPreview]);

  // An incoming field is a new selection, even if it is another crop of the same source.
  if (transfers !== seenTransfers) {
    const last = fields.length - 1;
    setSeenTransfers(transfers);
    setRow(last);
    setCol(Math.max(0, columns.findIndex(c => c.enabled && fields[last].bindings.includes(c.key))));
    setView('单通道'); setTab('排版'); setEditing(false); setReady(null); report('');
    return null;
  }

  function selectRow(index: number) {
    setRow(index);
    const keys = fields[index].bindings;
    if (!keys.includes(columns[col].key)) setCol(Math.max(0, columns.findIndex(c => c.enabled && keys.includes(c.key))));
  }

  function changeField(next: Field) {
    update({ ...sheet, fields: fields.map(f => f === field ? next : f) });
  }
  function move(step: number) {
    update({ ...sheet, fields: moveItem(fields, row, step) }); setRow(row + step);
  }
  function remove() {
    const rest = fields.filter(f => f !== field);
    const remaining = columns.filter(c => rest.some(f => f.bindings.includes(c.key)));
    update(rest.length ? { ...sheet, fields: rest, columns: remaining } : emptySheet);
    setCol(0); setRow(Math.max(0, Math.min(rest.length - 1, row))); report(''); setReady(null);
  }
  async function save(kind: PanelFormat | 'json') {
    setReady(null); report('');
    const name = safeFilePart(field.image.format === '模拟荧光' ? '模拟示例' : fields[0].name).slice(0, 70) + '_组图.' + kind;
    try {
      await saveFile(name, kind === 'json' ? 'application/json' : formats[kind][1], async () => {
        setBusy('正在准备文件…');
        if (kind === 'json') return new Blob([serializeSheet(sheet)], { type: 'application/json' });
        await new Promise(resolve => setTimeout(resolve, 15));
        if (kind === 'pptx' && perSlide) {
          const { panelPptxBlob } = await import('../lib/panel-pptx');
          return panelPptxBlob(sheet, perSlide, (current, total) => {
            setBusy('正在生成 PPTX · 第 ' + current + ' / ' + total + ' 页');
          });
        }
        const layout = preview?.layout ?? layoutPanel(renderSheet(sheet));
        return exportPanel(renderSheet(sheet, layout), kind);
      }, setReady, usePicker ? 'picker' : 'download');
    } catch (e) { report(errorText(e)); }
    finally { setBusy(''); }
  }
  async function importLayout(file: File) {
    try {
      if (file.size > 4_000_000) throw new Error('请选择导出的排版 JSON。');
      const restored = restoreSheet(await file.text(), sheet);
      update(restored); setReady(null); setRow(0); setCol(0); selectTab('排版'); report('已恢复排版、显示参数和裁剪区域。');
    } catch (e) { report(errorText(e)); }
  }

  return <main className="fp" {...importer.events}>
    <header className="fp-header">
      <a href="../" aria-label="返回 FluoroScope 首页" className="brand"><span className="brand-mark"><i /></span><span>FluoroScope</span></a>
      <span className="fp-title">荧光组图</span>
      <button className="fp-back" onClick={onIntensity} title="保留组图，回到荧光强度继续追加视野">
        {transfers ? '← 返回荧光强度' : '荧光强度'}
      </button>
      {demo && <small className="fp-demo-tag">模拟示例</small>}
      <div className="fp-spacer" />
      {field ? <>
        <div className="fp-layout-actions">
          <button className="fp-plain" title="重新导入原图后，打开之前保存的排版文件" onClick={() => json.current?.click()}>打开排版</button>
          <input type="file" accept=".json" ref={json} hidden onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void importLayout(file); }} />
          <button title="保存排版 JSON，不含原图" onClick={() => save('json')}><Icon name="save" />保存排版</button>
        </div>
        {editing ? <button className="fp-primary" onClick={() => selectTab('排版')}><Icon name="grid" />进入组图</button> : <>
        <button onClick={() => { setEditing(true); setTab('通道'); setView('单通道'); }}>返回调图</button>
        <select className="fp-format" aria-label="导出格式" value={format} onChange={e => {
          setFormat(e.target.value as PanelFormat); setReady(null);
          if (cropping) selectTab('排版');
        }}>
          {Object.entries(formats).map(([key, [name]]) => <option key={key} value={key}>{name}</option>)}
        </select>
        <button className="fp-primary" disabled={!!busy || !!preview?.error} onClick={() => save(format)}><Icon name="download" />{ppt ? '导出 PPTX' : '导出组图'}</button>
        </>}
      </> : <small className="fp-private"><Icon name="lock" />仅在本机处理</small>}
    </header>
    {importer.inputs}
    {busy && <div className="fp-shade" role="status"><b>{busy}</b></div>}
    {(notice || ready) && <div className="fp-notice" role="status">
      <span>{notice}</span>{ready && <a download={ready.name} href={ready.url}>未自动下载？点此保存 {ready.name}</a>}
      <button className="fp-plain" aria-label="关闭提示" onClick={() => { report(''); setReady(null); }}>×</button>
    </div>}
    {!field ? <Start files={importer.chooseFiles} folder={importer.chooseFolder} editing={editing} setEditing={setEditing} openDemo={s => { update(s); report(''); setTab('通道'); setView('单通道'); }} /> :
      <section className="fp-work">
        <aside className="fp-left">
          <div className="fp-add">
            <button onClick={importer.chooseFiles}><Icon name="image" />{demo ? '导入图片' : '添加视野'}</button>
            <button onClick={importer.chooseFolder} aria-label="选择文件夹" title="选择文件夹"><Icon name="folder" /></button>
          </div>
          <div className="fp-line"><h3>视野 <span>{fields.length}</span></h3>
            <button className="fp-plain" disabled={!row} aria-label="视野上移" title="上移" onClick={() => move(-1)}>↑</button>
            <button className="fp-plain" disabled={row === fields.length - 1} aria-label="视野下移" title="下移" onClick={() => move(1)}>↓</button>
            <button className="fp-plain" aria-label="移除当前视野" title="移除当前视野" onClick={remove}><Icon name="remove" /></button>
          </div>
          <div className="fp-rows" ref={rows}>{fields.map((f, i) => <button key={i} aria-pressed={i === row} title={f.image.fileName}
            onClick={() => selectRow(i)}>
            <span>{String(i + 1).padStart(2, '0')}</span><b>{f.name || '未命名'}</b>{f.roi && <small>ROI</small>}
          </button>)}</div>
          <input type="text" aria-label="视野名称" placeholder="视野名称" value={field.name} onChange={e => changeField({ ...field, name: e.target.value })} />
          <small>{field.image.width} × {field.image.height} px · {field.image.channels.length} 通道</small>
          {!!field.exclusions?.length && <small className="fp-mark">已应用展示遮罩</small>}
          <div className="fp-divider" />
          <h3>通道</h3>
          <div className="fp-channels">{columns.map((c, i) => <div key={c.key} className={i === col ? 'current' : ''}>
            <input type="checkbox" aria-label={'显示 ' + c.name} checked={c.enabled} onChange={e => update({ ...sheet, columns: columns.map(v => v === c ? { ...v, enabled: e.target.checked } : v) })} />
            <button title={c.name} onClick={() => { selectChannel(i); setTab('通道'); }}><i style={{ background: displayedColumn(field, c).color }} /><b>{c.name || '通道 ' + (i + 1)}</b></button>
          </div>)}</div>
          <div className="fp-output">
            <label className="fp-check"><input type="checkbox" checked={singles} disabled={!merge} onChange={e => update({ ...sheet, singles: e.target.checked })} />单通道</label>
            <label className="fp-check"><input type="checkbox" checked={merge} disabled={!singles} onChange={e => update({ ...sheet, merge: e.target.checked })} />Merge</label>
          </div>
          <details className="fp-info"><summary>图像信息</summary><small>{field.image.format} · {field.image.sourceFiles.join(' / ')}<br />{field.image.warnings.join(' ')}</small></details>
        </aside>
        <section className="fp-center">
          <div className="fp-caption">
            <span>{cropping ? '裁剪' : editing ? '单图调整' : '组图预览'}</span><b>{field.name}</b>
            {editing && !cropping && <strong>{view === 'Merge' ? 'Merge' : columns[col].name}</strong>}
            {cropping && <button onClick={() => setTab(editing ? '通道' : '排版')}>{editing ? '返回调图' : '返回组图'}</button>}
          </div>
          {ppt && !editing && !cropping && <div className="fp-pagination">
            <select aria-label="PPT 每页视野数" value={perSlide} onChange={e => { setPerSlide(+e.target.value); setReady(null); }}>
              {[1, 2, 3].map(n => <option key={n} value={n}>每页 {n} 个视野</option>)}
              <option value="0">整张组图一页</option>
            </select>
            <button aria-label="PPT 上一页" disabled={!page} onClick={() => selectRow(start - pageSize)}>‹</button>
            <span aria-live="polite">第 {page + 1} / {pages} 页</span>
            <button aria-label="PPT 下一页" disabled={page + 1 >= pages} onClick={() => selectRow(start + pageSize)}>›</button>
          </div>}
          {cropping ? <div className="fp-crop"><CropEditor key={row} field={field} columns={columns} change={changeField} /></div>
            : editing ? <SinglePreview key={row} field={field} columns={columns} col={col} view={view} setView={setView} next={nextChannel} />
            : preview?.figure ? <Preview figure={preview.figure} layout={preview.layout} slides={!!pageSize} select={(r, c) => {
              setRow(start + r);
              const selected = singles && columns.filter(v => v.enabled)[c];
              if (selected) { setCol(columns.indexOf(selected)); if (tab !== '文字') setTab('通道'); }
            }} /> : <p>{preview?.error}</p>}
          {preview?.layout && sheet.options.scaleBar !== 'none' && pageSheet.fields.some(f => !f.pixelSizeUm && f.referencePixelSizeUm) &&
            <small className="fp-mark">含参考标尺，仅供示意，请在「标尺」中核对。</small>}
          {!!preview?.layout?.warnings.length && <details className="fp-warnings">
            <summary>{preview.layout.warnings.length} 条提示 · {preview.layout.warnings[0]}</summary>
            {preview.layout.warnings.slice(1).map((message, i) => <div key={i}>{message}</div>)}
          </details>}
        </section>
        <PanelControls sheet={sheet} update={update} row={row} col={col} setCol={selectChannel} tab={tab} setTab={selectTab} report={report}
          usePicker={usePicker} setUsePicker={setUsePicker} />
      </section>}
  </main>;
}
