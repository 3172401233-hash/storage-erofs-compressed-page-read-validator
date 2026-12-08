import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CompressionCorruptionError,
  CorruptIndexError,
  ErofsError,
  ErofsReader,
  flipBlobByte,
  patchImageMetadata,
  PAGES_PER_CLUSTER,
  SimulatedImage,
} from '../lib/index.js';
import { collectEvents, deterministicFile, makeImage, makeTempDir, pageOf } from '../test-support/helpers.js';

test('压缩 blob 位腐烂：解压失败或 checksum 不匹配，绝不返回旧缓存内容', () => {
  const file = deterministicFile('rot.bin', 2, deterministicRandom());
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);
  const good = reader.readClusterPage(0, 0);
  assert.deepEqual(good, pageOf(file.data, 0));

  const corrupted = Buffer.from(buffer);
  flipBlobByte(corrupted, 0);

  const repaired = new ErofsReader(corrupted, { cache: reader.cache });
  assert.throws(
    () => repaired.readClusterPage(0, 0),
    CompressionCorruptionError,
  );
});

test('checksum 被篡改：缓存键变化导致旧内容无法命中，新读取权威失败', () => {
  const temp = makeTempDir();
  try {
    const file = deterministicFile('meta.bin', 2, deterministicRandom());
    const { buffer } = makeImage([file]);
    const cachePath = temp.cachePath();

    const first = new ErofsReader(buffer, { cachePath });
    first.readClusterPage(0, 0);
    first.persistCache();

    const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
      const original = metadata.entries[0].checksum;
      metadata.entries[0].checksum = original.startsWith('0')
        ? `c${original.slice(1)}`
        : `0${original.slice(1)}`;
    });

    const second = new ErofsReader(tampered, { cachePath });
    const events = collectEvents(second);
    assert.throws(() => second.readClusterPage(0, 0), CompressionCorruptionError);
    assert.equal(
      events.some((event) => event.name === 'cache:hit'),
      false,
      '元数据变更后旧缓存必须失效',
    );
  } finally {
    temp.cleanup();
  }
});

test('损坏索引：算法字段被破坏时抛出 CorruptIndexError', () => {
  const { buffer } = makeImage([deterministicFile('bad-algo.bin', 1, deterministicRandom())]);
  const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
    metadata.entries[0].algorithm = 'mystery-lz';
  });
  const reader = new ErofsReader(tampered);
  assert.throws(() => reader.readClusterPage(0, 0), CorruptIndexError);
});

test('损坏索引：长度字段非法时抛出 CorruptIndexError', () => {
  const { buffer } = makeImage([deterministicFile('bad-size.bin', 1, deterministicRandom())]);
  const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
    metadata.entries[0].uncompressedSize = -7;
  });
  const reader = new ErofsReader(tampered);
  assert.throws(() => reader.readClusterPage(0, 0), CorruptIndexError);
});

test('损坏索引：文件引用越界 cluster 时 readFile 抛出 CorruptIndexError', () => {
  const { buffer } = makeImage([deterministicFile('dangling.bin', 1, deterministicRandom())]);
  const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
    metadata.files[0].clusters[0] = 4242;
  });
  const reader = new ErofsReader(tampered);
  assert.throws(() => reader.readFile('dangling.bin'), CorruptIndexError);
});

test('共享 cluster 损坏：仅受影响的索引报错，未共享的 cluster 仍可读取', () => {
  const random = deterministicRandom();
  const shared = deterministicFile('shared', 1, random).data;
  const other = deterministicFile('other', 1, deterministicRandom(123)).data;
  const { image, buffer } = makeImage([
    { name: 'a.bin', data: Buffer.from(shared) },
    { name: 'b.bin', data: Buffer.from(shared) },
    { name: 'c.bin', data: Buffer.from(other) },
  ]);

  const sharedIndex = image.entries.findIndex((entry) => entry.sharedCount >= 2);
  assert.notEqual(sharedIndex, -1);
  const healthyIndex = image.entries.findIndex((entry) => entry.sharedCount === 1);
  assert.notEqual(healthyIndex, -1);

  const tampered = Buffer.from(buffer);
  flipBlobByte(tampered, sharedIndex);
  const reader = new ErofsReader(tampered);

  assert.throws(() => reader.readClusterPage(sharedIndex, 0), CompressionCorruptionError);
  assert.deepEqual(
    reader.readClusterPage(healthyIndex, 0),
    other.subarray(0, 4096),
  );
});

test('反复随机读取后注入损坏：下一次读取立即失败，不会回放历史内容', () => {
  const file = deterministicFile('repeat.bin', 3, deterministicRandom(77));
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);
  for (let round = 0; round < 3; round += 1) {
    for (let pageIndex = 0; pageIndex < 3 * PAGES_PER_CLUSTER; pageIndex += 1) {
      assert.deepEqual(
        reader.readClusterPage(
          Math.floor(pageIndex / PAGES_PER_CLUSTER),
          pageIndex % PAGES_PER_CLUSTER,
        ),
        pageOf(file.data, pageIndex),
      );
    }
  }

  const tampered = Buffer.from(buffer);
  flipBlobByte(tampered, 1);
  const victim = new ErofsReader(tampered, { cache: reader.cache });
  assert.throws(() => victim.readClusterPage(1, 0), CompressionCorruptionError);
  assert.throws(() => victim.readClusterPage(1, 2), CompressionCorruptionError);
});

test('镜像本身结构性损坏：加载时抛出明确错误', () => {
  const { buffer } = makeImage([deterministicFile('struct.bin', 1, deterministicRandom())]);
  assert.throws(() => SimulatedImage.load(buffer.subarray(0, 8)), ErofsError);

  const badMagic = Buffer.from(buffer);
  badMagic.writeUInt32BE(0xdeadbeef, 0);
  assert.throws(() => new ErofsReader(badMagic), /bad magic/);
});

function deterministicRandom(seed = 42) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
