'use client';

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { fitSquareRoi, resizeSquareFromAnchor, type Rect } from '../lib/analysis';
import { cropHandleAt, FIT_VIEW, panBy, sourcePoint, zoomAt, type PreviewViewport } from '../lib/preview-viewport';
import './panel-roi.css';

type Square = { x: number; y: number; side: number };
type Props = {
  image: HTMLCanvasElement;
  width: number;
  height: number;
} & (
  | { readOnly?: false; roi: Square | null; onChange: (next: Square) => void }
  | { readOnly: true; roi?: Square | null; onChange?: (next: Square) => void }
);
type Point = { x: number; y: number };
type Handle = NonNullable<ReturnType<typeof cropHandleAt>>;
type Drag = {
  id: number;
  box: DOMRect;
  view: PreviewViewport;
  start: Point;
  original: Square | null;
  last: Square | null;
  mode: 'draw' | 'move' | 'pan' | Handle;
};
const levels = [1, 1.5, 2, 3, 4, 6, 8, 12, 16];
const toSquare = ({ x, y, width }: Rect) => ({ x, y, side: width });

function resize(drag: Drag, p: Point, width: number, height: number) {
  const { mode, start, original } = drag;
  if (typeof mode === 'object' && original) {
    const { anchor, directionX, directionY } = mode;
    const dx = directionX * (p.x - start.x), dy = directionY * (p.y - start.y);
    // Pulling a corner along just one axis must also allow shrinking the square.
    const side = original.side + (Math.abs(dx) > Math.abs(dy) ? dx : dy);
    return resizeSquareFromAnchor(width, height, anchor, {
      x: anchor.x + side * directionX, y: anchor.y + side * directionY,
    }, directionX, directionY);
  }
  if (mode === 'move' && original) {
    return fitSquareRoi(width, height, original.x + p.x - start.x, original.y + p.y - start.y, original.side);
  }
  const anchor = { x: Math.round(start.x), y: Math.round(start.y) };
  const left = anchor.x === width || (anchor.x > 0 && p.x < start.x);
  const up = anchor.y === height || (anchor.y > 0 && p.y < start.y);
  return resizeSquareFromAnchor(width, height, anchor, p, left ? -1 : 1, up ? -1 : 1);
}

export default function PanelRoi({ image, width, height, roi: region, onChange, readOnly }: Props) {
  const roi = readOnly ? null : region;
  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<Drag | null>(null);
  const [view, setView] = useState(FIT_VIEW);
  const [hand, setHand] = useState(false);
  const [space, setSpace] = useState(false);
  const [cursor, setCursor] = useState('crosshair');
  const canPan = view.zoom > 1;
  const pan = canPan && (readOnly || hand || space);
  const level = levels.indexOf(view.zoom);

  useLayoutEffect(() => {
    const area = stage.current!, surface = frame.current!;
    const fit = () => {
      const scale = Math.max(0, Math.min((area.clientWidth - 24) / width, (area.clientHeight - 24) / height));
      surface.style.width = width * scale + 'px';
      surface.style.height = height * scale + 'px';
    };
    const observer = new ResizeObserver(fit);
    observer.observe(area);
    fit();
    return () => observer.disconnect();
  }, [width, height]);

  useLayoutEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, image.width, image.height);
    ctx.drawImage(image, view.x * image.width, view.y * image.height, image.width / view.zoom, image.height / view.zoom,
      0, 0, image.width, image.height);
  }, [view, image]);

  useEffect(() => {
    if (readOnly) return;
    function down(e: KeyboardEvent) {
      if (e.code !== 'Space' || !canPan || drag.current || !stage.current?.matches(':hover')) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.matches('input,button,select,textarea'))) return;
      e.preventDefault();
      setSpace(true);
    }
    const release = () => setSpace(false);
    const up = (e: KeyboardEvent) => { if (e.code === 'Space') release(); };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', release);
    };
  }, [canPan, readOnly]);

  function zoom(next: number) {
    if (!next || drag.current) return;
    let target = zoomAt(view, next);
    if (roi && next > view.zoom) {
      const u = (roi.x + roi.side / 2) / width, v = (roi.y + roi.side / 2) / height;
      target = panBy(target, (target.x - u) * next + .5, (target.y - v) * next + .5);
    }
    setHand(false);
    setView(target);
  }

  function point(e: PointerEvent, box: DOMRect, camera: PreviewViewport) {
    return sourcePoint(camera, (e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height, width, height);
  }

  function hit(e: PointerEvent, p: Point, box: DOMRect): Drag['mode'] {
    if (pan || (canPan && e.button === 1)) return 'pan';
    if (!roi) return 'draw';
    const corner = cropHandleAt({ x: roi.x, y: roi.y, width: roi.side, height: roi.side }, p, box.width * view.zoom / width, e.pointerType === 'touch');
    if (corner) return corner;
    return p.x >= roi.x && p.x <= roi.x + roi.side && p.y >= roi.y && p.y <= roi.y + roi.side ? 'move' : 'draw';
  }

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (readOnly && !canPan) return;
    if (drag.current || !e.isPrimary || (e.button !== 0 && !(canPan && e.button === 1))) return;
    const box = frame.current!.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const start = point(e, box, view);
    const mode = hit(e, start, box);
    if (typeof mode === 'string' && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, box, view, start, original: roi, last: roi, mode };
    if (mode === 'pan') setCursor('grabbing');
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d) {
      if (readOnly || e.pointerType === 'touch') return;
      const box = frame.current!.getBoundingClientRect();
      const mode = hit(e, point(e, box, view), box);
      setCursor(typeof mode === 'object' ? mode.cursor : mode === 'move' ? 'move' : 'crosshair');
      return;
    }
    if (d.id !== e.pointerId) return;
    const p = point(e, d.box, d.view);
    const du = (p.x - d.start.x) * d.view.zoom / width;
    const dv = (p.y - d.start.y) * d.view.zoom / height;
    if (d.mode === 'pan') {
      setView(panBy(d.view, du, dv));
      return;
    }
    if (readOnly || (d.mode === 'draw' && Math.hypot(du * d.box.width, dv * d.box.height) < 2)) return;
    const next = toSquare(resize(d, p, width, height));
    if (next.x === d.last?.x && next.y === d.last.y && next.side === d.last.side) return;
    d.last = next;
    onChange(next);
  }

  function finish(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== e.pointerId) return;
    if (e.type === 'pointerup') move(e);
    drag.current = null;
    setCursor('crosshair');
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  const selection = roi && {
    left: (roi.x / width - view.x) * view.zoom * 100 + '%',
    top: (roi.y / height - view.y) * view.zoom * 100 + '%',
    width: roi.side / width * view.zoom * 100 + '%',
    height: roi.side / height * view.zoom * 100 + '%',
  };
  return <div className="fp-roi-editor">
    <div ref={stage} className={readOnly && !canPan ? 'fp-roi-stage fp-roi-fit' : 'fp-roi-stage'}
      tabIndex={readOnly && !canPan ? -1 : 0} role="group"
      aria-label={readOnly ? '图像预览，放大后可拖动或用方向键平移' : '裁剪区域，拖动画框，方向键微调位置'}
      style={{ cursor: cursor === 'grabbing' ? cursor : pan ? 'grab' : readOnly ? 'default' : cursor }}
      onPointerDown={begin} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onKeyDown={e => {
        if (drag.current || (readOnly ? !canPan : !roi) || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        if (readOnly) setView(panBy(view, -dx / 20, -dy / 20));
        else if (roi) onChange(toSquare(fitSquareRoi(width, height, roi.x + dx, roi.y + dy, roi.side)));
      }}>
      <div ref={frame} className="fp-roi-frame">
        <canvas ref={canvas} width={image.width} height={image.height} aria-label={readOnly ? '图像预览' : '合并图裁剪预览'} />
        {selection && <>
          <div className="fp-roi-mask"><div className="fp-roi-outline" style={selection}/></div>
          <div className="fp-roi-grips"><div style={selection}><i/><i/><i/><i/></div></div>
        </>}
      </div>
    </div>
    <div className="fp-roi-tools">
      {!readOnly && <>
        <span className="fp-roi-size">{roi ? `边长 ${roi.side} px` : '拖动框选'}</span>
        <button type="button" title="平移图像，也可按住空格拖动" disabled={!canPan} aria-pressed={hand} onClick={() => setHand(!hand)}>平移</button>
      </>}
      <div className="fp-roi-zoom">
        <button type="button" aria-label="缩小预览" disabled={!canPan} onClick={() => zoom(levels[level - 1])}>−</button>
        <button type="button" title={readOnly ? '预览适应窗口' : '预览适应窗口，保留选区'} aria-label="预览适应窗口" onClick={() => zoom(1)}>{view.zoom}×</button>
        <button type="button" aria-label="放大预览" disabled={level === levels.length - 1} onClick={() => zoom(levels[level + 1])}>+</button>
      </div>
    </div>
  </div>;
}
