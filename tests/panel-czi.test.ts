import assert from 'node:assert/strict';
import test from 'node:test';
import { openCzi } from '../lib/panel-czi.ts';

type Packet = {
  c?: number; z?: number; t?: number; s?: number; x?: number;
  bits?: number; compression?: number; plane?: number[]; reduced?: boolean;
  badDirectory?: boolean; m?: number; filePart?: number;
};

function wrap(id: string, payload: Buffer) {
  const result = Buffer.alloc(32 + Math.ceil(payload.length / 32) * 32);
  result.write(id);
  result.writeUInt32LE(result.length - 32, 16);
  result.writeUInt32LE(payload.length, 24);
  payload.copy(result, 32);
  return result;
}

const metadata = '<ImageDocument><Metadata><Information><Image><Dimensions><Channels>' +
  '<Channel Id="Channel:0" Name="DAPI"><Color>#FF0000FF</Color></Channel>' +
  '<Channel Id="Channel:1" Name="GFP"><Color>#FF00FF00</Color></Channel>' +
  '</Channels><S><Scenes><Scene Index="1" Name="Field B"/></Scenes></S></Dimensions></Image></Information>' +
  '<Scaling><Items><Distance Id="X"><Value>2.1e-7</Value></Distance><Distance Id="Y"><Value>2.1e-7</Value></Distance></Items></Scaling>' +
  '</Metadata></ImageDocument>';

function czi(packets: Packet[], xml = metadata) {
  const file = Buffer.alloc(512);
  file.writeInt32LE(1, 0);
  const entries: Buffer[] = [];
  const blocks: Buffer[] = [];
  let offset = file.length + 32;
  for (const part of packets) {
    const dims = [
      ['X', part.x ?? -3, 2], ['Y', 5, 2], ['C', part.c ?? 0, 1],
      ['Z', part.z ?? 0, 1], ['T', part.t ?? 0, 1], ['S', part.s ?? 0, 1], ['M', part.m ?? 0, 1],
    ] as const;
    const entry = Buffer.alloc(32 + dims.length * 20);
    entry.write('DV');
    entry.writeInt32LE(part.bits === 16 ? 1 : 0, 2);
    entry.writeUInt32LE(offset, 6);
    entry.writeInt32LE(part.filePart ?? 0, 14);
    entry.writeInt32LE(part.compression ?? 0, 18);
    entry.writeUInt32LE(dims.length, 28);
    dims.forEach(([axis, start, count], i) => {
      const at = 32 + i * 20;
      entry.write(axis, at);
      entry.writeInt32LE(start, at + 4);
      entry.writeInt32LE(count, at + 8);
      entry.writeInt32LE(part.reduced ? 1 : 0, at + 16);
    });
    entries.push(entry);
    const sub = Buffer.alloc(256);
    const annotation = Buffer.from('<Metadata/>');
    const pixels = Buffer.from(part.plane ?? [1, 2, 3, 4]);
    sub.writeInt32LE(annotation.length, 0);
    sub.writeInt32LE(3, 4);
    sub.writeInt32LE(pixels.length, 8);
    entry.copy(sub, 16);
    if (part.badDirectory) sub.writeInt32LE(42, 16 + 32 + 4);
    const block = wrap('ZISRAWSUBBLOCK', Buffer.concat([sub, annotation, pixels, Buffer.of(1, 2, 3)]));
    blocks.push(block);
    offset += block.length;
  }
  const directory = Buffer.alloc(128);
  directory.writeUInt32LE(entries.length);
  const dir = wrap('ZISRAWDIRECTORY', Buffer.concat([directory, ...entries.reverse()]));
  file.writeUInt32LE(offset, 52);
  const info = Buffer.alloc(256);
  info.writeUInt32LE(Buffer.byteLength(xml), 0);
  const meta = wrap('ZISRAWMETADATA', Buffer.concat([info, Buffer.from(xml)]));
  file.writeUInt32LE(offset + dir.length, 60);
  return new File([new Uint8Array(Buffer.concat([wrap('ZISRAWFILE', file), ...blocks, dir, meta]))], 'test.czi');
}

test('CZI reads full-resolution channels in order from separate scenes with scaling, without scanning pixels', async () => {
  const file = czi([{ s: 0 }, { s: 0, reduced: true, plane: [99] }, { s: 1 }, { s: 1, c: 1, plane: [21, 22, 23, 24] }]);
  file.arrayBuffer = async () => { throw new Error('whole file read'); };
  const slice = file.slice.bind(file);
  const reads: number[] = [];
  file.slice = (start, end) => {
    const part = slice(start, end);
    reads.push(part.size);
    return part;
  };
  const scenes = await openCzi(file);
  assert.equal(reads.filter(n => n === 4).length, 1); // XML length only
  assert.deepEqual(scenes.map(s => [s.label, s.width, s.height, s.channelCount]), [['Scene 1', 2, 2, 1], ['Field B', 2, 2, 2]]);
  assert.equal(scenes[0].pixelSizeUm, 0.21);
  reads.length = 0;
  const image = await scenes[1].load();
  assert.equal(reads.filter(n => n === 4).length, 2);
  assert.deepEqual(image.channels.map(c => [c.label, c.sourceColor, [...c.data]]), [
    ['DAPI', 'blue', [1, 2, 3, 4]], ['GFP', 'green', [21, 22, 23, 24]],
  ]);
  assert.equal(image.fileName, 'test_Field B.czi');
  assert.deepEqual(image.sourceFiles, ['test.czi']);
  assert.equal(image.displayOnly, false);
  assert.equal((await scenes[0].load()).channels[0].data[0], 1);
});

test('CZI uses zero-based Z/T selections and preserves unsigned little-endian 16-bit pixels', async () => {
  const packets = [0, 1, 2, 3].map(i => ({ t: Math.floor(i / 2), z: i % 2, bits: 16, plane: [i, 0, i, 1, i, 16, 255, 255] }));
  const [s] = await openCzi(czi(packets, metadata.replace('Id="Y"><Value>2.1', 'Id="Y"><Value>4.1')));
  assert.deepEqual([s.sizeZ, s.sizeT, s.pixelSizeUm], [2, 2, null]);
  const image = await s.load(0, 1);
  assert.deepEqual([...image.channels[0].data], [2, 258, 4098, 65535]);
  assert.ok(image.channels[0].data instanceof Uint16Array);
  assert.equal(image.fileName, 'test_Scene 1_Z1_T2.czi');
  assert.notEqual(image.hash, (await s.load(1, 0)).hash);
  assert.equal(image.warnings.length, 1);
  await assert.rejects(s.load(2, 0), /超出范围/);
  await assert.rejects(s.load(0, -1), /超出范围/);
});

test('CZI rejects compression, incomplete channels, incorrect descriptors, missing base images and tiled or split files', async () => {
  for (const packets of [
    [{ compression: 4 }], [{}, { c: 2 }], [{}, { c: 1, x: 8 }], [{ reduced: true }],
    [{ m: 1 }], [{}, {}], [{ filePart: 1 }], [{}, { z: 1, t: 1 }],
  ]) await assert.rejects(openCzi(czi(packets)), /CZI/);
  for (const packet of [{ plane: [0] }, { badDirectory: true }]) {
    const [s] = await openCzi(czi([packet]));
    await assert.rejects(s.load(), /CZI/);
  }
  const original = czi([{}]);
  await assert.rejects(openCzi(new File([original.slice(0, original.size - 1)], 'test.czi')), /CZI/);
});
