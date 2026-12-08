import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { DecompressionCache } from '../lib/index.js';
import { makeTempDir } from '../test-support/helpers.js';

function entryFor(index, size = 4) {
  return {
    clusterIndex: index,
    algorithm: 'deflate',
    uncompressedSize: size,
    checksum: `c${String(index).padStart(63, '0')}`,
    blobChecksum: null,
    clusterVersion: 1,
  };
}

test('LRU 条目数上限：超出后淘汰最久未用记录，且计数不无限增长', () => {
  const cache = new DecompressionCache({ maxEntries: 4, maxBytes: 1024 * 1024 });
  for (let index = 0; index < 6; index += 1) {
    cache.put('img', index, entryFor(index), Buffer.from([index, 1, 2, 3]));
  }
  assert.equal(cache.size, 4);
  assert.ok(cache.stats.evictions >= 2);
  assert.equal(cache.getKey(DecompressionCache.keyFor('img', 0, entryFor(0).checksum)), null);
  assert.equal(cache.getKey(DecompressionCache.keyFor('img', 1, entryFor(1).checksum)), null);
  assert.ok(cache.getKey(DecompressionCache.keyFor('img', 5, entryFor(5).checksum)));

  // 命中会刷新最近使用顺序：访问 cluster 2 后再插入新条目，2 不应被淘汰。
  cache.getKey(DecompressionCache.keyFor('img', 2, entryFor(2).checksum));
  cache.put('img', 6, entryFor(6), Buffer.from([6, 1, 2, 3]));
  assert.ok(cache.getKey(DecompressionCache.keyFor('img', 2, entryFor(2).checksum)));
  assert.equal(cache.size, 4);
});

test('字节上限：总字节超过 maxBytes 时按 LRU 收敛', () => {
  const cache = new DecompressionCache({ maxEntries: 100, maxBytes: 20 });
  for (let index = 0; index < 3; index += 1) {
    cache.put('img', index, entryFor(index, 8), Buffer.alloc(8, index));
  }
  assert.ok(cache.byteSize <= 20);
  assert.equal(cache.size, 2);
});

test('快照只序列化保留条目；恢复后仍受上限约束', () => {
  const temp = makeTempDir();
  try {
    const cachePath = temp.cachePath('bounded.json');
    const cache = new DecompressionCache({ maxEntries: 3, maxBytes: 1024 * 1024 });
    for (let index = 0; index < 8; index += 1) {
      cache.put('img', index, entryFor(index), Buffer.alloc(4, index));
    }
    assert.equal(cache.size, 3);
    cache.snapshot(cachePath);
    const snapshot = JSON.parse(readFileSync(cachePath, 'utf8'));
    assert.equal(Object.keys(snapshot.entries).length, 3);

    const restored = DecompressionCache.restore(cachePath, { maxEntries: 1 });
    assert.equal(restored.size, 1);

    // 向恢复后的缓存继续写入大量不同 cluster，大小始终不超过上限。
    for (let index = 100; index < 140; index += 1) {
      restored.put('img', index, entryFor(index), Buffer.alloc(4, index));
      assert.ok(restored.size <= 1);
    }
    restored.snapshot(cachePath);
    const second = JSON.parse(readFileSync(cachePath, 'utf8'));
    assert.equal(Object.keys(second.entries).length, 1);
  } finally {
    temp.cleanup();
  }
});

test('损坏快照 JSON 与版本不符仍抛出 CacheSnapshotError', () => {
  const temp = makeTempDir();
  try {
    const broken = temp.cachePath('broken.json');
    writeFileSync(broken, '{not-json');
    assert.throws(() => DecompressionCache.restore(broken), /not valid JSON/);

    const badVersion = temp.cachePath('v.json');
    writeFileSync(badVersion, JSON.stringify({ v: 42, entries: {} }));
    assert.throws(() => DecompressionCache.restore(badVersion), /unsupported cache snapshot/);
  } finally {
    temp.cleanup();
  }
});
