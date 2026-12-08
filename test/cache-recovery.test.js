import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CacheSnapshotError,
  CorruptIndexError,
  DecompressionCache,
  ErofsReader,
  PAGES_PER_CLUSTER,
} from '../lib/index.js';
import { collectEvents, deterministicFile, makeImage, makeTempDir, pageOf } from '../test-support/helpers.js';

test('持久化缓存：新进程恢复后直接命中，读取内容仍然权威', () => {
  const temp = makeTempDir();
  try {
    const file = deterministicFile('persist.bin', 3, deterministicRandom());
    const { buffer } = makeImage([file]);
    const cachePath = temp.cachePath();

    const first = new ErofsReader(buffer, { cachePath });
    const firstEvents = collectEvents(first);
    first.readFile('persist.bin');
    assert.ok(firstEvents.some((event) => event.name === 'cache:miss'));
    first.persistCache();

    const second = new ErofsReader(buffer, { cachePath });
    const secondEvents = collectEvents(second);
    for (let pageIndex = 0; pageIndex < 3 * PAGES_PER_CLUSTER; pageIndex += 1) {
      const got = second.readClusterPage(
        Math.floor(pageIndex / PAGES_PER_CLUSTER),
        pageIndex % PAGES_PER_CLUSTER,
      );
      assert.deepEqual(got, pageOf(file.data, pageIndex));
    }
    assert.equal(
      secondEvents.filter((event) => event.name === 'cache:miss').length,
      0,
      '恢复后不应再解压',
    );
    assert.ok(secondEvents.some((event) => event.name === 'cache:hit'));
  } finally {
    temp.cleanup();
  }
});

test('缓存污染：内容被篡改的条目在恢复后被拒绝并重新解压', () => {
  const temp = makeTempDir();
  try {
    const file = deterministicFile('polluted.bin', 2, deterministicRandom());
    const { buffer } = makeImage([file]);
    const cachePath = temp.cachePath();

    const first = new ErofsReader(buffer, { cachePath });
    first.readClusterPage(0, 0);
    first.persistCache();

    const snapshot = JSON.parse(readSnapshot(cachePath));
    const key = Object.keys(snapshot.entries)[0];
    const polluted = Buffer.from(snapshot.entries[key].data, 'base64');
    polluted[0] ^= 0xff;
    snapshot.entries[key].data = polluted.toString('base64');
    writeFileSync(cachePath, JSON.stringify(snapshot));

    const second = new ErofsReader(buffer, { cachePath });
    const events = collectEvents(second);
    const got = second.readClusterPage(0, 0);

    assert.deepEqual(got, pageOf(file.data, 0), '污染条目必须被替换为权威内容');
    assert.ok(events.some((event) => event.name === 'cache:reject'));
    assert.ok(events.some((event) => event.name === 'decompress:complete'));
  } finally {
    temp.cleanup();
  }
});

test('外来缓存条目：属于其他镜像的 key 永远不会命中', () => {
  const fileA = deterministicFile('a.bin', 2, deterministicRandom());
  const fileB = deterministicFile('b.bin', 2, deterministicRandom(2));
  const imageA = makeImage([fileA]);
  const imageB = makeImage([fileB]);

  const readerA = new ErofsReader(imageA.buffer);
  readerA.readClusterPage(0, 0);

  const readerB = new ErofsReader(imageB.buffer, { cache: readerA.cache });
  const events = collectEvents(readerB);
  const got = readerB.readClusterPage(0, 0);

  assert.deepEqual(got, pageOf(fileB.data, 0));
  assert.ok(events.some((event) => event.name === 'cache:miss'));
  assert.equal(events.some((event) => event.name === 'cache:hit'), false);
});

test('损坏快照：无法解析或版本不符时抛出 CacheSnapshotError', () => {
  const temp = makeTempDir();
  try {
    const { buffer } = makeImage([deterministicFile('x.bin', 1, deterministicRandom())]);
    const broken = temp.cachePath('broken.json');
    writeFileSync(broken, '{not-json');
    assert.throws(() => new ErofsReader(buffer, { cachePath: broken }), CacheSnapshotError);

    const badVersion = temp.cachePath('bad-version.json');
    writeFileSync(badVersion, JSON.stringify({ v: 999, entries: {} }));
    assert.throws(() => new ErofsReader(buffer, { cachePath: badVersion }), CacheSnapshotError);
  } finally {
    temp.cleanup();
  }
});

test('损坏索引：缺失/越界 cluster 索引抛出 CorruptIndexError', () => {
  const { buffer } = makeImage([deterministicFile('idx.bin', 2, deterministicRandom())]);
  const reader = new ErofsReader(buffer);

  assert.throws(() => reader.readClusterPage(99, 0), CorruptIndexError);
  assert.throws(() => reader.readClusterPage(-1, 0), CorruptIndexError);
  assert.throws(() => reader.readClusterPage(0, 99), CorruptIndexError);
  assert.throws(() => reader.readClusterPage(0, 0, 0), CorruptIndexError);
});

test('空缓存路径不存在时自动恢复为空缓存', () => {
  const temp = makeTempDir();
  try {
    const { buffer } = makeImage([deterministicFile('fresh.bin', 1, deterministicRandom())]);
    const reader = new ErofsReader(buffer, { cachePath: temp.cachePath('missing.json') });
    assert.equal(reader.cache.size, 0);
    assert.ok(reader.readClusterPage(0, 0));
  } finally {
    temp.cleanup();
  }
});

test('DecompressionCache 直接暴露的键包含镜像身份与 checksum', () => {
  const cache = new DecompressionCache();
  const key = DecompressionCache.keyFor('image-1', 3, 'a'.repeat(64));
  assert.equal(key, `image-1:3:${'a'.repeat(64)}`);
  assert.notEqual(
    DecompressionCache.keyFor('image-2', 3, 'a'.repeat(64)),
    key,
  );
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

function readSnapshot(path) {
  return readFileSync(path, 'utf8');
}
