/** x and y are the top-left of the viewport as fractions of the full image. */
export type PreviewViewport = { zoom: number; x: number; y: number };
export const FIT_VIEW: PreviewViewport = { zoom: 1, x: 0, y: 0 };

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
