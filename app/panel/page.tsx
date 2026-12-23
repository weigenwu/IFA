import type { Metadata } from 'next';
import IntensityAnalyzer from '../intensity-analyzer';

export const metadata: Metadata = {
  title: '荧光组图｜FluoroScope',
  description: '本地导入共聚焦及荧光图像，按视野和通道排版，裁剪、加标尺并导出。',
};

export default function PanelPage() { return <IntensityAnalyzer initialPage="panel" />; }
