import type { LoadedImage } from './image';

const size = 512;
const tau = 2 * Math.PI;

// A small optical spot, also used to build fine curved fibres. Coordinates and
// intensities are synthetic; no microscope images or saved user state are read.
function spot(plane: Float32Array, x: number, y: number, sigma: number, peak: number) {
  const radius = 2.8 * sigma, variance = 2 * sigma * sigma;
  const x1 = Math.min(size - 1, x + radius), y1 = Math.min(size - 1, y + radius);
  for (let j = Math.max(0, Math.ceil(y - radius)); j <= y1; j++) {
    const row = peak * Math.exp(-((j - y) ** 2) / variance);
    for (let i = Math.max(0, Math.ceil(x - radius)); i <= x1; i++) {
      plane[j * size + i] += row * Math.exp(-((i - x) ** 2) / variance);
    }
  }
}

function field(fileName: string, seed: number, orientation: number): LoadedImage {
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const [blue, green, red] = Array.from({ length: 3 }, () => new Float32Array(size * size));
  const centers: [number, number][] = [];
  for (let attempt = 0; attempt < 400 && centers.length < 22; attempt++) {
    const x = random() * (size + 40) - 20, y = random() * (size + 40) - 20;
    if (centers.every(([a, b]) => (a - x) ** 2 + (b - y) ** 2 > 90 ** 2)) centers.push([x, y]);
  }
  for (const [cx, cy] of centers) {
    const angle = orientation + 2.3 * (random() - .5);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const rx = 65 + random() * 43, ry = 37 + random() * 22;
    const a = 20 + random() * 10, b = 15 + random() * 7;
    const phase = random() * tau, bend = (random() - .5) * .75;
    const mark = (plane: Float32Array, u: number, v: number, sigma: number, signal: number) =>
      spot(plane, cx + u * cos - v * sin, cy + v * cos + u * sin, sigma, signal);

    // Irregular nuclear envelope, chromatin and dimmer nucleoli.
    const stain = 88 + 50 * random();
    for (let j = -34; j <= 34; j++) for (let i = -34; i <= 34; i++) {
      const x = Math.round(cx) + i, y = Math.round(cy) + j;
      if (x < 0 || x >= size || y < 0 || y >= size) continue;
      const u = (i * cos + j * sin) / a, v = (j * cos - i * sin) / b;
      const t = Math.atan2(v, u);
      const r = Math.hypot(u, v) + .05 * Math.sin(3 * t + phase) + .032 * Math.cos(5 * t - phase);
      blue[y * size + x] += stain * (1 + .22 * r) / (1 + Math.exp(23 * (r - 1)));
    }
    for (let i = 0; i < 100; i++) {
      const t = random() * tau, r = .88 * Math.sqrt(random());
      mark(blue, a * r * Math.cos(t), b * r * Math.sin(t), i < 5 ? 2.6 : .7 + random() * 1.6,
        i < 5 ? -65 : 85 * (random() - .32));
    }

    // Tapered stress fibres, bowed around the nucleus, with brighter edge bundles.
    for (let f = 0; f < 40; f++) {
      const lane = 2 * random() - 1, slope = (random() - .5) * .74;
      const span = .65 + .45 * random() - .28 * lane ** 2;
      const offset = (random() - .5) * .36, wave = random() * tau;
      const peak = (9 + random() ** 3 * 56) * (1 + Math.abs(lane) * .45) * (.95 + .24 * Math.cos(phase));
      const sigma = .55 + random() * .55;
      for (let k = -Math.ceil(rx * span); k <= rx * span; k++) {
        const t = k / (rx * span), envelope = Math.max(0, 1 - t * t);
        const bow = lane * (.4 + .6 * envelope) + slope * t + bend * t * t;
        const v = ry * bow + 1.6 * Math.sin(4 * t + wave) + .75 * Math.sin(9 * t + wave);
        const u = k + rx * offset;
        const dimming = Math.min(1, .16 + .65 * ((u / a) ** 2 + (v / b) ** 2));
        mark(green, u, v, sigma, peak * dimming * Math.sqrt(envelope) * (.55 + .7 * random()));
      }
    }
    // Perinuclear puncta with a diffuse halo and occasional satellites.
    for (let i = 0; i < 72; i++) {
      const t = random() * tau, d = random() ** 1.6;
      const u = Math.cos(t) * (a + 3 + d * (rx - a) * .88);
      const v = Math.sin(t) * (b + 3 + d * (ry - b) * .94) + bend * ry * (u / rx) ** 2;
      const sigma = .75 + random() ** 2 * 1.65, peak = (45 + 180 * random()) * (.95 + .28 * Math.sin(phase));
      mark(red, u, v, sigma, peak);
      mark(red, u, v, sigma * 2.8, peak * .09);
      if (random() < .4) mark(red, u + random() * 9 - 4.5, v + random() * 9 - 4.5, .85, peak * .65);
    }
  }
  const channels = [blue, green, red].map((plane, i) => {
    const data = new Uint8Array(plane.length);
    for (let p = 0; p < plane.length; p++) {
      const value = Math.max(0, plane[p]);
      const signal = 250 * (1 - Math.exp(-value / 175));
      data[p] = Math.min(255, signal + Math.sqrt(signal) * (random() - .5) * 2 + random() * 3);
    }
    return { id: 'demo-' + i, label: ['DAPI', 'Phalloidin', 'LAMP1'][i], sourceColor: ['blue', 'green', 'red'][i],
      data, maxValue: 255, bitDepth: 8, integer: true };
  });
  return { fileName, sourceFiles: [], format: '模拟荧光', width: size, height: size, channels,
    hash: 'synthetic-v1-' + fileName, pageCount: 3, pixelSizeUm: .25, displayOnly: true, warnings: [] };
}

/** Reproducible trial images for testing the layout editor only. */
export function panelDemo(): LoadedImage[] {
  return [field('Demo A', 29005, -.65), field('Demo B', 41729, .72)];
}
