import { useRef, useState, type DragEvent } from 'react';
import { groupPanelFiles, loadPanelGroup } from '../lib/panel-import';
import { openLif, type LifSeries } from '../lib/panel-lif';
import { openCzi } from '../lib/panel-czi';
import type { LoadedImage } from '../lib/image';

type Input = { name: string; image: LoadedImage };
type Candidate = { name: string; load: () => Promise<LoadedImage> };
type Series = LifSeries & { file: string; checked: boolean; z: number; t: number };
type Choice = { series: Series[]; other: Candidate[]; messages: string[] };

export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

async function directoryFiles(entry: FileSystemEntry, files: File[]) {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    if (entry.fullPath.includes('/', 1)) Object.defineProperty(file, 'webkitRelativePath', { value: entry.fullPath.slice(1) });
    files.push(file);
  } else if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const item of batch) await directoryFiles(item, files);
    }
  }
}

function SeriesPicker({ choice, close, submit }: {
  choice: Choice; close: () => void; submit: (c: Choice) => void;
}) {
  const [series, setSeries] = useState(choice.series);
  const [other, setOther] = useState(choice.other);
  function patch(index: number, edit: Partial<Series>) {
    setSeries(series.map((s, i) => i === index ? { ...s, ...edit } : s));
  }
  const count = series.filter(s => s.checked).length + other.length;
  const all = count === series.length + choice.other.length;
  return <div className="fp-shade">
    <section className="fp-dialog" role="dialog" aria-modal="true" aria-label="选择视野">
      <div className="fp-line"><h2>选择视野</h2>
        <button className="fp-plain" onClick={() => { setOther(choice.other); setSeries(series.map(s => ({ ...s, checked: s.recommended }))); }}>推荐</button>
        <button onClick={() => { setOther(all ? [] : choice.other); setSeries(series.map(s => ({ ...s, checked: !all }))); }}>{all ? '全不选' : '全选'}</button>
      </div>
      <div className="fp-series">
        {!!choice.other.length && <>
          <h3 className="fp-line">图像文件 · {choice.other.length}
            <button className="fp-plain" onClick={() => setOther(other.length ? [] : choice.other)}>{other.length ? '取消本组' : '选中本组'}</button>
          </h3>
          {choice.other.map((job, i) => <div className="fp-series-row" key={i}>
            <label><input type="checkbox" checked={other.includes(job)} onChange={e => setOther(e.target.checked ? other.concat(job) : other.filter(j => j !== job))} />{job.name}</label>
          </div>)}
        </>}
        {series.map((s, i) => <div key={i}>
          {(!i || s.file !== series[i - 1].file) && <h3 className="fp-line">{s.file}
            <button className="fp-plain" onClick={() => {
              const clear = series.some(v => v.file === s.file && v.checked);
              setSeries(series.map(v => v.file === s.file ? { ...v, checked: !clear && v.recommended } : v));
            }}>{series.some(v => v.file === s.file && v.checked) ? '取消本组' : '选中推荐'}</button>
          </h3>}
          <div className="fp-series-row">
            <label><input type="checkbox" checked={s.checked} onChange={e => patch(i, { checked: e.target.checked })} />
              <span>{s.label}<small>{s.width} × {s.height} · {s.channelCount} 通道 · {s.channelLabels.join(' / ')}</small></span>
            </label>
            {(['z', 't'] as const).map(axis => {
              const limit = axis === 'z' ? s.sizeZ : s.sizeT;
              return limit > 1 && <label key={axis}>{axis.toUpperCase()}
                <input type="number" min={1} max={limit} value={s[axis]} onChange={e => patch(i, { [axis]: Math.min(limit, Math.max(1, Math.round(+e.target.value))) })} /> / {limit}
              </label>;
            })}
          </div>
        </div>)}
      </div>
      <div className="fp-line"><small>仅载入勾选的视野</small>
        <button onClick={close}>取消</button>
        <button disabled={!count} className="fp-primary" onClick={() => submit({ ...choice, series, other: choice.other.filter(j => other.includes(j)) })}>导入 {count} 个视野</button>
      </div>
    </section>
  </div>;
}

export function usePanelImporter(onLoad: (inputs: Input[], messages: string[]) => void, report: (msg: string) => void) {
  const files = useRef<HTMLInputElement>(null), folder = useRef<HTMLInputElement>(null);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState('');
  const [drag, setDrag] = useState(false);

  async function decode({ series, other, messages }: Choice) {
    setChoice(null);
    const jobs = other.concat(series.filter(s => s.checked).map(s => ({
      name: s.label + (s.sizeZ > 1 ? ' Z' + s.z : '') + (s.sizeT > 1 ? ' T' + s.t : ''),
      load: () => s.load(s.z - 1, s.t - 1),
    })));
    if (!jobs.length) { report(messages.join(' ') || '未找到支持的图像，请选择原图或包含图像的文件夹。'); setBusy(''); return; }
    const loaded: Input[] = [];
    try {
      for (const [index, job] of jobs.entries()) {
        setBusy('读取 ' + (index + 1) + ' / ' + jobs.length + ' · ' + job.name);
        await new Promise(resolve => setTimeout(resolve, 0));
        try {
          const image = await job.load();
          loaded.push({ name: job.name, image });
        } catch (e) { messages.push(job.name + ' 未导入：' + errorText(e)); }
      }
      if (loaded.length) onLoad(loaded, messages);
      else report(messages.join(' '));
    } catch (e) { report(errorText(e)); }
    finally { setBusy(''); }
  }

  async function prepare(selected: File[]) {
    if (!selected.length) { setBusy(''); return; }
    setBusy('正在匹配通道…');
    try {
      // A folder may contain hidden cache thumbnails and unrelated chat attachments.
      const visible = selected.filter(f => !(f.webkitRelativePath || '').split('/').slice(1, -1).some(part => part.startsWith('.')));
      const { groups, warnings } = groupPanelFiles(visible);
      const series: Series[] = [];
      for (const file of visible.filter(f => /\.(lif|czi)$/i.test(f.name) && !f.name.startsWith('._'))) {
        try {
          const entries = await (/\.lif$/i.test(file.name) ? openLif(file) : openCzi(file));
          series.push(...entries.map(s => ({ ...s, file: file.webkitRelativePath || file.name, checked: s.recommended, z: 1, t: 1 })));
        } catch (e) { warnings.push(file.name + ' 未导入：' + errorText(e)); }
      }
      const data = { series, messages: warnings, other: groups.map(g => ({ name: g.label, load: () => loadPanelGroup(g) })) };
      const chooseSeries = series.length > 0 && (series.length + groups.length > 1 || series.some(s => s.sizeT > 1 || s.sizeZ > 1));
      if (chooseSeries || groups.length > 12) { setChoice(data); setBusy(''); }
      else await decode(data);
    } catch (e) { setBusy(''); report(errorText(e)); }
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault(); setDrag(false);
    if (busy || choice) return;
    try {
      const list = Array.from(e.dataTransfer.files);
      const entries = Array.from(e.dataTransfer.items).map(item => item.webkitGetAsEntry?.());
      if (!entries.some(entry => entry?.isDirectory)) return await prepare(list);
      setBusy('正在读取文件夹…');
      const selected: File[] = [];
      for (const entry of entries) if (entry) await directoryFiles(entry, selected);
      await prepare(selected);
    } catch (e) { setBusy(''); report('拖入失败，请点击选择文件夹。' + errorText(e)); }
  }

  function selected(input: HTMLInputElement) {
    const list = Array.from(input.files ?? []);
    input.value = '';
    void prepare(list);
  }
  const inputs = <>
    <input hidden ref={files} type="file" multiple accept=".oir,.lif,.czi,.tif,.tiff,.png,.jpg,.jpeg,.txt" onChange={e => selected(e.target)} />
    <input hidden ref={folder} type="file" multiple {...{ webkitdirectory: '' }} onChange={e => selected(e.target)} />
    {choice && <SeriesPicker choice={choice} close={() => setChoice(null)} submit={decode} />}
    {(busy || drag) && <div className={'fp-shade' + (drag ? ' fp-drag' : '')} role="status"><b>{busy || '松开以导入图像'}</b></div>}
  </>;
  return {
    inputs, chooseFiles: () => files.current?.click(), chooseFolder: () => folder.current?.click(),
    events: {
      onDrop, onDragOver: (e: DragEvent) => { e.preventDefault(); if (!busy && !choice && e.dataTransfer.types.includes('Files')) setDrag(true); },
      onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false); },
    },
  };
}
