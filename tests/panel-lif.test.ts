import assert from 'node:assert/strict';
import test from 'node:test';
import { openLif } from '../lib/panel-lif.ts';

type Sample = { id: string; label: string; channels: string; dimensions: string; data: number[] };

const channel = (color: string, offset: number, bits = 8) =>
  '<ChannelDescription LUTName="' + color + '" DataType="0" Resolution="' + bits + '" BytesInc="' + offset + '" BitInc="0"/>';
const dim = (id: number, count: number, stride: number, length = 0.00000025) =>
  '<DimensionDescription DimID="' + id + '" NumberOfElements="' + count + '" Length="' + length + '" Unit="m" BytesInc="' + stride + '" BitInc="0"/>';
const xy = dim(1, 2, 1) + dim(2, 2, 2);
const single: Sample = { id: 'A', label: 'Image001', dimensions: xy, channels: channel('Red', 0), data: [1, 2, 3, 4] };

function sampleFile(samples: Sample[], version = 2) {
  const word = (value: number) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value);
    return buf;
  };
  const marker = Buffer.of(42);
  const text = (s: string) => Buffer.concat([marker, word(s.length), Buffer.from(s, 'utf16le')]);
  const header = (payload: Buffer) => Buffer.concat([word(0x70), word(payload.length), payload]);
  const rows = samples.map(s => '<Element Name="' + s.label + '"><Data><Image><Attachment><Memory MemoryBlockID="IGNORED"/></Attachment>' +
    '<ImageDescription><Channels>' + s.channels + '</Channels><Dimensions>' + s.dimensions +
    '</Dimensions></ImageDescription></Image></Data><Memory MemoryBlockID="' + s.id + '" Size="' + s.data.length + '"/></Element>');
  const xml = '<LMSDataContainerHeader Version="' + version + '"><Element Name="Folder"><Children>' +
    rows.join('') + '</Children></Element></LMSDataContainerHeader>';
  // Put blocks in a different order from the catalog and include an unrelated block.
  const blocks = [...samples, { id: 'extra', data: [255] }].reverse().flatMap(s => [
    header(Buffer.concat([marker, word(s.data.length), version === 2 ? word(0) : Buffer.alloc(0), text(s.id)])),
    Buffer.from(s.data),
  ]);
  return new File([new Uint8Array(Buffer.concat([header(text(xml)), ...blocks]))], 'test.lif');
}

test('LIF catalog seeks past pixels and recommends matching Overlay fields without discarding the original images', async () => {
  const green = { ...single, id: 'B', label: 'Image002', channels: channel('Green', 0), data: [5, 6, 7, 8] };
  const overlay = { ...single, id: 'C', label: 'Overlay001', channels: single.channels + channel('Green', 4), data: [...single.data, ...green.data] };
  const file = sampleFile([single, green, overlay, { ...single, id: 'D', label: 'X &amp; Y' }]);
  const reads: [number, number][] = [];
  const slice = file.slice.bind(file);
  file.slice = (start = 0, end = file.size) => {
    reads.push([start, end]);
    return slice(start, end);
  };
  file.arrayBuffer = async () => { throw new Error('whole file read'); };
  const series = await openLif(file);
  assert.deepEqual(series.map(s => [s.label, s.recommended]), [
    ['Image001', false], ['Image002', false], ['Overlay001', true], ['X & Y', true],
  ]);
  assert.equal(reads.reduce((sum, [a, b]) => sum + b - a, 0), file.size - 1 - 4 - 4 - 8 - 4);
  reads.length = 0;
  const view = await series[2].load();
  assert.deepEqual(reads.map(([a, b]) => b - a), [4, 4]);
  assert.equal(view.pixelSizeUm, 0.25);
  assert.equal(view.fileName, 'test_Overlay001.lif');
  assert.deepEqual(view.sourceFiles, ['test.lif']);
  assert.deepEqual(view.channels.map(c => [c.sourceColor, [...c.data]]), [['red', single.data], ['green', green.data]]);
  assert.deepEqual([...(await series[1].load()).channels[0].data], green.data);
});

test('LIF v1 reads an explicitly selected Z and time from padded 12-bit little-endian images', async () => {
  const planes = Array.from({ length: 4 }, (_, p) => [p, 0, p, 1, 0, 0, p, 2, p, 15, 0, 0]);
  const file = sampleFile([{
    ...single, dimensions: dim(1, 2, 2) + dim(2, 2, 6) + dim(3, 2, 12) + dim(4, 2, 24),
    channels: channel('Blue', 0, 12), data: planes.flat(),
  }], 1);
  const [s] = await openLif(file);
  assert.deepEqual([s.width, s.height, s.sizeZ, s.sizeT], [2, 2, 2, 2]);
  const image = await s.load(0, 1);
  const c = image.channels[0];
  assert.ok(c.data instanceof Uint16Array);
  assert.equal(c.maxValue, 4095);
  assert.deepEqual([...c.data], [2, 258, 514, 3842]);
  assert.equal(image.fileName, 'test_Image001_Z1_T2.lif');
  const other = await s.load(1, 0);
  assert.equal(other.channels[0].data[0], 1);
  assert.notEqual(image.hash, other.hash);
  await assert.rejects(s.load(2, 0), /超出范围/);
  await assert.rejects(s.load(0, -1), /超出范围/);
  await assert.rejects(s.load(1.5, 0), /超出范围/);
});

test('interleaved channels use their own offsets and non-square pixels do not silently receive a horizontal scale', async () => {
  const [s] = await openLif(sampleFile([{
    ...single, dimensions: dim(1, 2, 2) + dim(2, 2, 4, 0.0000005),
    channels: channel('Yellow', 1) + channel('Cyan', 0), data: [11, 1, 12, 2, 13, 3, 14, 4],
  }]));
  const view = await s.load();
  assert.equal(s.pixelSizeUm, null);
  assert.equal(view.warnings.length, 1);
  assert.deepEqual(view.channels.map(c => [...c.data]), [[1, 2, 3, 4], [11, 12, 13, 14]]);
});

test('LIF errors on truncation, out-of-block pixels, packed bits, unknown axes and overlapping strides', async () => {
  const file = sampleFile([single]);
  await assert.rejects(openLif(new File([file.slice(0, file.size - 1)], file.name)), /数据块/);
  await assert.rejects(openLif(new File([new Uint8Array(50)], file.name)), /文件头/);
  for (const invalid of [
    { data: [1, 2, 3] },
    { channels: single.channels.replace('BitInc="0"', 'BitInc="1"') },
    { dimensions: xy + dim(10, 2, 4) },
    { dimensions: dim(1, 2, 1) + dim(2, 2, 1) },
  ]) {
    const [s] = await openLif(sampleFile([{ ...single, ...invalid }]));
    await assert.rejects(s.load(), /LIF/);
  }
});
