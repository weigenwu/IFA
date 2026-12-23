import PptxGenJS from 'pptxgenjs';
import { addPanelSlide, layoutPanelSlide, writePanelPptx, type PanelFigure, type PanelLayout } from './panel-export.ts';
import type { Sheet } from './panel-model.ts';
import { renderSheet } from './panel-render.ts';

function release(figure: PanelFigure) {
  for (const row of figure.rows) for (const cell of row.cells) if (cell) cell.width = 0;
}

function appendPage(deck: PptxGenJS, sheet: Sheet, rowsPerSlide: number) {
  const preview = renderSheet(sheet);
  let layout: PanelLayout;
  try {
    layout = layoutPanelSlide(preview, rowsPerSlide);
  } finally {
    release(preview);
  }

  const figure = renderSheet(sheet, layout);
  try {
    addPanelSlide(deck, figure, layout, 1 / layout.options.dpi);
  } finally {
    release(figure);
  }
}

/** Serialize each page before rendering the next so canvases never span the whole experiment. */
export async function panelPptxBlob(sheet: Sheet, rowsPerSlide: number,
  onProgress?: (current: number, total: number) => void): Promise<Blob> {
  if (!sheet.fields.length) throw new Error('请先添加组图图像。');
  if (![1, 2, 3].includes(rowsPerSlide)) throw new Error('每页请选择 1、2 或 3 个视野。');
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.author = 'FluoroScope';
  deck.title = '荧光组图';
  const total = Math.ceil(sheet.fields.length / rowsPerSlide);
  for (let i = 0; i < total; i++) {
    onProgress?.(i + 1, total);
    await new Promise(resolve => setTimeout(resolve, 0));
    const fields = sheet.fields.slice(i * rowsPerSlide, (i + 1) * rowsPerSlide);
    appendPage(deck, { ...sheet, fields }, rowsPerSlide);
  }
  return writePanelPptx(deck);
}
