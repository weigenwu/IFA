'use client';

import { useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { sourcePoint, type PreviewViewport } from '../lib/preview-viewport';

type Point = { x: number; y: number };

interface BrushProps {
  width: number;
  height: number;
  preview: { width: number; height: number };
  viewport: PreviewViewport;
  diameter: number;
  onStroke: (points: Point[]) => void;
}

export default function DisplayBrush({ width, height, preview, viewport, diameter, onStroke }: BrushProps) {
  const stroke = useRef<{ id: number; points: Point[]; ended: boolean } | null>(null);
  const cursor = useRef<HTMLSpanElement>(null);

  function sample(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = event.currentTarget;
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const active = stroke.current;
    const context = canvas.getContext('2d');
    if (!context || (active && (active.ended || active.id !== event.pointerId))) return;
    const samples = event.nativeEvent.getCoalescedEvents?.() ?? [];
    const points = [...samples, event.nativeEvent];
    context.setTransform(canvas.width * viewport.zoom / width, 0, 0, canvas.height * viewport.zoom / height, 0, 0);
    context.translate(-viewport.x * width, -viewport.y * height);
    context.strokeStyle = context.fillStyle = '#ffad55';
    context.lineWidth = diameter;
    context.lineCap = 'round';
    for (const sample of points) {
      const u = (sample.clientX - box.left) / box.width;
      const v = (sample.clientY - box.top) / box.height;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) {
        // Pointer capture continues outside the viewport. End here to avoid a line across re-entry.
        if (active) active.ended = true;
        if (cursor.current) cursor.current.hidden = true;
        break;
      }
      const source = sourcePoint(viewport, u, v, width, height);
      const x = Math.floor(source.x) + 0.5;
      const y = Math.floor(source.y) + 0.5;
      if (active) {
        const last = active.points.at(-1);
        if (!last || last.x !== x || last.y !== y) {
          context.beginPath();
          if (last) {
            context.moveTo(last.x, last.y);
            context.lineTo(x, y);
            context.stroke();
          } else {
            context.arc(x, y, diameter / 2, 0, Math.PI * 2);
            context.fill();
          }
          active.points.push({ x, y });
        }
      }
      if (cursor.current) {
        cursor.current.style.left = `${100 * (x / width - viewport.x) * viewport.zoom}%`;
        cursor.current.style.top = `${100 * (y / height - viewport.y) * viewport.zoom}%`;
        cursor.current.hidden = false;
      }
    }
  }

  function finish(event: ReactPointerEvent<HTMLCanvasElement>, commit: boolean) {
    const active = stroke.current;
    if (!active || active.id !== event.pointerId) return;
    if (commit) sample(event);
    stroke.current = null;
    const canvas = event.currentTarget;
    const context = canvas.getContext('2d');
    context?.setTransform(1, 0, 0, 1, 0, 0);
    context?.clearRect(0, 0, canvas.width, canvas.height);
    if (cursor.current && (!commit || event.pointerType === 'touch')) cursor.current.hidden = true;
    if (commit && active.points.length) onStroke(active.points);
  }

  return <>
    <span key={`${viewport.x},${viewport.y},${viewport.zoom}`} ref={cursor} aria-hidden="true" hidden className="brush-tip"
      style={{ width: `${diameter * viewport.zoom / width * 100}%`, height: `${diameter * viewport.zoom / height * 100}%` }} />
    <canvas className="brush-draft" width={preview.width} height={preview.height} aria-label="画笔遮罩画布"
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || stroke.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        stroke.current = { id: event.pointerId, points: [], ended: false };
        sample(event);
      }}
      onPointerMove={event => { if (event.isPrimary) sample(event); }}
      onPointerUp={event => finish(event, true)} onPointerCancel={event => finish(event, false)}
      onLostPointerCapture={event => finish(event, false)}
      onPointerLeave={() => { if (cursor.current) cursor.current.hidden = true; }} />
  </>;
}
