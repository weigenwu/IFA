'use client';

import { lazy, Suspense, useEffect, useState } from 'react';
import { emptySheet } from '../lib/panel-model';
import { addIntensityField, type IntensityTransfer } from '../lib/panel-transfer';
import Analyzer from './analyzer';

const PanelAnalyzer = lazy(() => import('./panel-analyzer'));
type Page = 'intensity' | 'panel';

/** Both tools share a tab. Navigation never serializes private pixel buffers to disk or the URL. */
export default function IntensityAnalyzer({ initialPage = 'intensity' }: { initialPage?: Page }) {
  const [page, setPage] = useState(initialPage);
  const [sheet, update] = useState(emptySheet);
  const [transfers, setTransfers] = useState(0);
  const [visited, setVisited] = useState(false);

  useEffect(() => {
    const restore = () => {
      setVisited(true);
      setPage(/\/panel\/?$/.test(window.location.pathname) ? 'panel' : 'intensity');
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  useEffect(() => {
    document.title = (page === 'panel' ? '荧光组图' : '荧光强度与线扫描') + '｜FluoroScope';
  }, [page]);

  function navigate(next: Page) {
    if (page === next) return;
    const path = window.location.pathname.replace(/\/(intensity|panel)\/?$/, '/' + next + '/');
    if (path !== window.location.pathname && window.location.protocol !== 'file:') {
      window.history.pushState(null, '', path + window.location.search);
    }
    setVisited(true);
    setPage(next);
    window.scrollTo(0, 0);
  }
  function add(input: IntensityTransfer) {
    update(addIntensityField(sheet, input));
    setTransfers(n => n + 1);
    navigate('panel');
  }

  return <>
    {(visited || page === 'intensity') && <div hidden={page !== 'intensity'}>
      <Analyzer mode="intensity" onAddToPanel={add} panelCount={sheet.fields.length} onViewPanel={() => navigate('panel')} />
    </div>}
    {(visited || page === 'panel') && <div hidden={page !== 'panel'}>
      <Suspense fallback={<p>正在载入荧光组图…</p>}>
        <PanelAnalyzer sheet={sheet} update={update} transfers={transfers} onIntensity={() => navigate('intensity')} />
      </Suspense>
    </div>}
  </>;
}
