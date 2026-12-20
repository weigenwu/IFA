import type { Rect } from './analysis';

/** x and y are the top-left of the viewport as fractions of the full image. */
export type PreviewViewport = { zoom: number; x: number; y: number };
export const FIT_VIEW: PreviewViewport = { zoom: 1, x: 0, y: 0 };

/** A wheel gesture must never change the coordinate system during a drag. */
export function previewWheelAction(tool: string, dragging: boolean, event: Pick<WheelEvent, 'deltaY' | 'ctrlKey' | 'metaKey' | 'buttons'>) {
  if (dragging || event.buttons) return 'block';
  if (tool !== 'brush' || !event.deltaY || event.ctrlKey || event.metaKey) return 'page';
  return 'zoom';
}

type Point = { x: number; y: number };

/** Keep the middle of even a very small crop available for moving the square. */
export function cropHandleAt(rect: Rect, point: Point, screenScale: number, touch: boolean) {
  const directionX = point.x < rect.x + rect.width / 2 ? -1 : 1;
  const directionY = point.y < rect.y + rect.height / 2 ? -1 : 1;
  const x = directionX < 0 ? rect.x : rect.x + rect.width;
  const y = directionY < 0 ? rect.y : rect.y + rect.height;
  const inside = point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
  const radius = Math.min((touch ? 16 : 9) / screenScale, inside ? Math.min(rect.width, rect.height) / 4 : Infinity);
  if (Math.hypot(point.x - x, point.y - y) > radius) return null;
  return {
    directionX, directionY,
    anchor: { x: x - directionX * rect.width, y: y - directionY * rect.height },
    // Retain the grab offset so a click near a handle never changes the side length.
    offset: { x: x - point.x, y: y - point.y },
    cursor: directionX === directionY ? 'nwse-resize' : 'nesw-resize',
  } as const;
}

function boundedView(zoom: number, x: number, y: number): PreviewViewport {
  if (zoom === 1) return FIT_VIEW;
  const limit = 1 - 1 / zoom;
  return { zoom, x: Math.max(0, Math.min(limit, x)), y: Math.max(0, Math.min(limit, y)) };
}

/** Keep the source point underneath the given viewport position stationary where possible. */
export function zoomAt(view: PreviewViewport, zoom: number, u = 0.5, v = 0.5): PreviewViewport {
  const nextZoom = Math.min(16, Math.max(1, zoom));
  const shift = 1 / view.zoom - 1 / nextZoom;
  return boundedView(nextZoom, view.x + u * shift, view.y + v * shift);
}

/** Dragging the image to the right moves the viewport to the left. */
export function panBy(view: PreviewViewport, du: number, dv: number): PreviewViewport {
  return boundedView(view.zoom, view.x - du / view.zoom, view.y - dv / view.zoom);
}

/** Return continuous source coordinates, including captured pointer positions outside the image. */
export function sourcePoint(view: PreviewViewport, u: number, v: number, width: number, height: number) {
  return { x: (view.x + u / view.zoom) * width, y: (view.y + v / view.zoom) * height };
}
