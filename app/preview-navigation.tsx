'use client';

import { useEffect, useRef, useState, type Dispatch, type PointerEvent, type ReactNode, type SetStateAction } from 'react';
import { FIT_VIEW, panBy, previewWheelAction, zoomAt, type PreviewViewport } from '../lib/preview-viewport';

const levels = [1, 1.5, 2, 3, 4, 6, 8, 12, 16];

type PanGesture = { id: number; x: number; y: number; start: PreviewViewport; width: number; height: number };

interface PreviewProps {
  viewport: PreviewViewport;
  setViewport: Dispatch<SetStateAction<PreviewViewport>>;
  tool: string;
  hand: boolean;
  setHand: Dispatch<SetStateAction<boolean>>;
  onToggleBrush?: () => void;
  children: ReactNode;
  actions?: ReactNode;
  enabled: boolean;
}

function stepZoom(view: PreviewViewport, direction: number, u = 0.5, v = 0.5) {
  const index = levels.indexOf(view.zoom) + direction;
  return levels[index] ? zoomAt(view, levels[index], u, v) : view;
}

export default function PreviewNavigation({ viewport, setViewport, tool, hand, setHand, onToggleBrush, children, actions, enabled }: PreviewProps) {
  const area = useRef<HTMLDivElement>(null);
  const pan = useRef<PanGesture | null>(null);
  const drawing = useRef<number | null>(null);
  const panFrame = useRef<number | null>(null);
  const [space, setSpace] = useState(false);
  const canPan = enabled && viewport.zoom > 1;
  const moving = canPan && (hand || space);

  useEffect(() => {
    const frame = area.current;
    if (!frame || !enabled) return;
    function wheel(event: WheelEvent) {
      const action = previewWheelAction(tool, pan.current !== null || drawing.current !== null, event);
      if (action === 'page') return;
      if (action === 'block') {
        event.preventDefault();
        return;
      }
      const stack = frame?.querySelector('.canvas-stack');
      if (!stack || !stack.contains(event.target as Node)) return;
      event.preventDefault();
      const box = stack.getBoundingClientRect();
      const u = (event.clientX - box.left) / box.width;
      const v = (event.clientY - box.top) / box.height;
      setViewport(view => stepZoom(view, -Math.sign(event.deltaY), u, v));
      setHand(false);
    }
    function press(event: KeyboardEvent) {
      if (event.code !== 'Space' || !canPan || !frame?.matches(':hover') || drawing.current !== null) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches('input,select,textarea')) && !event.target.closest('.preview-navigation')) return;
      event.preventDefault();
      setSpace(true);
    }
    function release(event: KeyboardEvent) {
      if (event.code === 'Space') setSpace(false);
    }
    function blur() { setSpace(false); }
    frame.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', press);
    window.addEventListener('keyup', release);
    window.addEventListener('blur', blur);
    return () => {
      if (panFrame.current !== null) cancelAnimationFrame(panFrame.current);
      frame.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', press);
      window.removeEventListener('keyup', release);
      window.removeEventListener('blur', blur);
    };
  }, [canPan, enabled, setHand, setViewport, tool]);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!enabled || !event.isPrimary) return;
    if (!canPan || (!moving && event.button !== 1)) {
      if (event.button === 0 && event.target instanceof HTMLCanvasElement) drawing.current = event.pointerId;
      return;
    }
    if (event.button !== 0 && event.button !== 1) return;
    const box = area.current?.querySelector('.canvas-stack')?.getBoundingClientRect();
    if (!box?.width || !box.height) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    pan.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: viewport, width: box.width, height: box.height };
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const gesture = pan.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    event.stopPropagation();
    const next = panBy(gesture.start, (event.clientX - gesture.x) / gesture.width, (event.clientY - gesture.y) / gesture.height);
    if (panFrame.current !== null) cancelAnimationFrame(panFrame.current);
    if (event.type === 'pointerup') {
      panFrame.current = null;
      setViewport(next);
    } else {
      panFrame.current = requestAnimationFrame(() => {
        panFrame.current = null;
        setViewport(next);
      });
    }
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    if (drawing.current === event.pointerId) drawing.current = null;
    if (pan.current?.id !== event.pointerId) return;
    if (panFrame.current !== null) cancelAnimationFrame(panFrame.current);
    panFrame.current = null;
    if (event.type === 'pointerup') drag(event);
    pan.current = null;
    setHand(false);
  }

  function changeZoom(zoom: number) {
    if (pan.current || drawing.current !== null) return;
    setViewport(view => zoom === 1 ? FIT_VIEW : zoomAt(view, zoom));
    setHand(false);
  }

  const index = levels.indexOf(viewport.zoom);
  return <>
    {enabled && <div className="preview-navigation" role="toolbar" aria-label="图像缩放与移动">
      <div className="zoom-buttons">
        <button type="button" aria-label="缩小图像" disabled={!canPan} onClick={() => changeZoom(levels[index - 1])}>−</button>
        <select aria-label="预览放大倍数" title="画笔模式下可用滚轮对准细节缩放" value={viewport.zoom} onChange={event => changeZoom(Number(event.target.value))}>
          {levels.map(value => <option key={value} value={value}>{value}×</option>)}
        </select>
        <button type="button" aria-label="放大图像" disabled={index === levels.length - 1} onClick={() => changeZoom(levels[index + 1])}>+</button>
      </div>
      <button type="button" onClick={() => changeZoom(1)} disabled={!canPan}>适应全图</button>
      <button type="button" disabled={!canPan} aria-pressed={moving} onClick={() => setHand(!hand)}
        title="拖动一次后自动返回原工具，也可按住空格拖动">{hand ? '准备拖动' : '拖动图像'}</button>
      {actions}
    </div>}
    <div ref={area} className={`canvas-area tool-${tool}${moving ? ' pan-mode' : ''}${canPan ? ' zoomed' : ''}`}
      onContextMenu={event => {
        if (!enabled || !onToggleBrush || event.button !== 2 || !(event.target instanceof HTMLCanvasElement)) return;
        event.preventDefault();
        if (pan.current || drawing.current !== null || (event.buttons & 1)) return;
        onToggleBrush();
      }}
      onPointerDownCapture={start} onPointerMoveCapture={drag}
      onPointerUpCapture={finish} onPointerCancelCapture={finish} onLostPointerCapture={finish}>
      {children}
    </div>
  </>;
}
