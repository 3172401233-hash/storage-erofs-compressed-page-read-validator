import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CompressionCorruptionError,
  CorruptIndexError,
  ErofsError,
  ErofsReader,
  VersionMismatchError,
  flipBlobByte,
  patchImageMetadata,
  PAGES_PER_CLUSTER,
} from '../lib/index.js';
import { deterministicFile, makeImage, makeTempDir, mulberry32, pageOf } from '../test-support/helpers.js';

test('健康镜像：缓存路径与绕过缓存路径对同一随机序列返回完全一致内容', () => {
  const random = mulberry32(72421);
  const file = deterministicFile('cohere.bin', 4, random);
  const { buffer } = makeImage([file]);
  const cached = new ErofsReader(buffer);
  const bypass = new ErofsReader(buffer);
  const order = [7, 0, 15, 3, 11, 0, 15, 2, 9];
  for (const pageIndex of order) {
    const clusterIndex = Math.floor(pageIndex / PAGES_PER_CLUSTER);
    const pageOffset = pageIndex % PAGES_PER_CLUSTER;
    const fromCache = cached.readClusterPage(clusterIndex, pageOffset);
    const fromBypass = bypass.readClusterPage(clusterIndex, pageOffset, 4096, { cache: false });
    assert.deepEqual(fromCache, fromBypass);
    assert.deepEqual(fromCache, pageOf(file.data, pageIndex));
  }
});

test('第二次重复随机读不会返回旧页：多轮固定序列逐页比对权威源', () => {
  const random = mulberry32(20261209);
  const file = deterministicFile('stale.bin', 6, random);
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);
  const order = [3, 0, 5, 2, 5, 1, 3, 0, 20, 17, 20, 6];
  for (let round = 0; round < 10; round += 1) {
    for (const pageIndex of order) {
      const got = reader.readClusterPage(
        Math.floor(pageIndex / PAGES_PER_CLUSTER),
        pageIndex % PAGES_PER_CLUSTER,
      );
      assert.deepEqual(got, pageOf(file.data, pageIndex), `round ${round} page ${pageIndex}`);
    }
  }
});

test('cluster 版本不一致抛出 VersionMismatchError（也是 CorruptIndexError）', () => {
  const file = deterministicFile('version.bin', 2, mulberry32(5));
  const { buffer } = makeImage([file]);
  const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
    metadata.entries[0].clusterVersion = 999;
  });
  const reader = new ErofsReader(tampered);
  assert.throws(() => reader.readClusterPage(0, 0), VersionMismatchError);
  assert.throws(() => reader.readClusterPage(0, 0), CorruptIndexError);
});

test('blob 损坏后：共享暖缓存的新读取器与绕过缓存读取器都失败，绝不返回旧内容', () => {
  const file = deterministicFile('rot-cohere.bin', 3, mulberry32(8));
  const { buffer } = makeImage([file]);
  const warm = new ErofsReader(buffer);
  warm.readCluster(1);

  const corrupted = Buffer.from(buffer);
  flipBlobByte(corrupted, 1, 9);

  const sharedCached = new ErofsReader(corrupted, { cache: warm.cache });
  const bypass = new ErofsReader(corrupted);
  assert.throws(() => sharedCached.readClusterPage(1, 0), CompressionCorruptionError);
  assert.throws(() => sharedCached.readClusterPage(1, 2), CompressionCorruptionError);
  assert.throws(() => bypass.readClusterPage(1, 1, 4096, { cache: false }), CompressionCorruptionError);

  // 未损坏的 cluster 仍可正常读取（故障隔离）。
  assert.deepEqual(sharedCached.readClusterPage(0, 0), pageOf(file.data, 0));
});

test('readClusterPageInto 写入复用缓冲，内容与返回式读取一致', () => {
  const file = deterministicFile('into.bin', 2, mulberry32(13));
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);
  const target = Buffer.alloc(4096);
  const written = reader.readClusterPageInto(0, 2, target);
  assert.equal(written, 4096);
  assert.deepEqual(target, pageOf(file.data, 2));
  const returned = reader.readClusterPage(0, 2);
  assert.deepEqual(target, returned);
  assert.throws(() => reader.readClusterPageInto(0, 0, Buffer.alloc(10)), /target buffer too small/);
});

test('元数据 checksum 篡改后，持久化缓存命中路径与绕过路径结果一致（都权威失败）', () => {
  const temp = makeTempDir();
  try {
    const file = deterministicFile('meta-cohere.bin', 2, mulberry32(21));
    const { buffer } = makeImage([file]);
    const cachePath = temp.cachePath('meta.json');
    const first = new ErofsReader(buffer, { cachePath });
    first.readCluster(0);
    first.persistCache();

    const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
      const original = metadata.entries[0].checksum;
      metadata.entries[0].checksum = original.startsWith('0') ? `c${original.slice(1)}` : `0${original.slice(1)}`;
    });
    const cachedReader = new ErofsReader(tampered, { cachePath });
    const bypassReader = new ErofsReader(tampered);
    assert.throws(() => cachedReader.readClusterPage(0, 0), CompressionCorruptionError);
    assert.throws(() => bypassReader.readClusterPage(0, 0, 4096, { cache: false }), CompressionCorruptionError);
  } finally {
    temp.cleanup();
  }
});

test('ErofsError 携带 code', () => {
  const { buffer } = makeImage([deterministicFile('x.bin', 1, mulberry32(1))]);
  const reader = new ErofsReader(buffer);
  assert.throws(() => reader.readClusterPage(0, 0, 0), (error) => error instanceof CorruptIndexError && error.code === 'BAD_LENGTH');
  assert.ok(ErofsError.prototype instanceof Error);
});
