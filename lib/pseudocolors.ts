export type Pseudocolor = 'green' | 'red' | 'blue' | 'cyan' | 'magenta' | 'yellow' | 'orange' | 'violet' | 'gray';

export const PSEUDOCOLORS: Record<Pseudocolor, { label: string; css: string; rgb: [number, number, number] }> = {
  green: { label: '绿色', css: '#00ff00', rgb: [0, 1, 0] },
  red: { label: '红色', css: '#ff0000', rgb: [1, 0, 0] },
  blue: { label: '蓝色', css: '#0000ff', rgb: [0, 0, 1] },
  cyan: { label: '青色', css: '#00ffff', rgb: [0, 1, 1] },
  magenta: { label: '洋红', css: '#ff00ff', rgb: [1, 0, 1] },
  yellow: { label: '黄色', css: '#ffff00', rgb: [1, 1, 0] },
  orange: { label: '橙色', css: '#ff9338', rgb: [1, 0.52, 0.12] },
  violet: { label: '紫色', css: '#9b6dff', rgb: [0.61, 0.43, 1] },
  gray: { label: '白色 / 灰度', css: '#ffffff', rgb: [1, 1, 1] },
};
const FALLBACK_COLORS: Pseudocolor[] = ['blue', 'green', 'red', 'magenta', 'cyan', 'yellow', 'orange', 'violet', 'gray'];

export function isTransmittedLight(id: string, label: string) {
  const value = `${id} ${label}`.toLowerCase();
  return /(^|[\s_./-])(td\d*|transmitted|transmission|bright[\s_-]*field|bf|dic|phase)(?=$|[\s_./-])|透射|明场/.test(value);
}

export function suggestedColor(id: string, label: string, sourceColor: string | null | undefined, index: number): Pseudocolor {
  const lut = sourceColor?.toLowerCase() ?? '';
  if (/magenta/.test(lut)) return 'magenta';
  if (/violet|purple/.test(lut)) return 'violet';
  if (/orange/.test(lut)) return 'orange';
  if (/yellow/.test(lut)) return 'yellow';
  if (/cyan/.test(lut)) return 'cyan';
  if (/blue/.test(lut)) return 'blue';
  if (/green/.test(lut)) return 'green';
  if (/red/.test(lut)) return 'red';
  if (/gr[ae]y|white/.test(lut)) return 'gray';
  const value = `${id} ${label}`.toLowerCase();
  if (isTransmittedLight(id, label)) return 'gray';
  if (/dapi|hoechst|405|核/.test(value)) return 'blue';
  if (/488|fitc|gfp|alexa[^0-9]*488/.test(value)) return 'green';
  if (/647|640|633|cy5|alexa[^0-9]*647/.test(value)) return 'magenta';
  if (/555|561|568|594|tritc|cy3|alexa[^0-9]*(555|568|594)/.test(value)) return 'red';
  if (/(^|[\s_./-])(red|r)(?=$|[\s_./-])|红色/.test(value)) return 'red';
  if (/(^|[\s_./-])(green|g)(?=$|[\s_./-])|绿色/.test(value)) return 'green';
  if (/(^|[\s_./-])(blue|b)(?=$|[\s_./-])|蓝色/.test(value)) return 'blue';
  return FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}
