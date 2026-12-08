import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ALGORITHMS,
  CLUSTER_SIZE,
  ErofsReader,
  PAGE_SIZE,
  PAGES_PER_CLUSTER,
} from '../lib/index.js';
import {
  collectEvents,
  deterministicFile,
  eventNames,
  makeImage,
  mulberry32,
  pageOf,
} from '../test-support/helpers.js';

test('随机页读取：每次都返回权威内容，第二次读取命中缓存且字节一致', () => {
  const random = mulberry32(20261207);
  const file = deterministicFile('random.bin', 6, random);
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);
  const events = collectEvents(reader);

  const touchedClusters = new Set();
  const order = [3, 0, 5, 2, 5, 1, 3, 0];
  for (const pageIndex of order) {
    const clusterIndex = Math.floor(pageIndex / PAGES_PER_CLUSTER);
    const pageOffset = pageIndex % PAGES_PER_CLUSTER;
    touchedClusters.add(clusterIndex);
    const got = reader.readClusterPage(clusterIndex, pageOffset);
    assert.deepEqual(got, pageOf(file.data, pageIndex));
  }

  const misses = events.filter((event) => event.name === 'cache:miss');
  const hits = events.filter((event) => event.name === 'cache:hit');
  const expectedMisses = touchedClusters.size;
  assert.equal(misses.length, expectedMisses, '每个不同 cluster 各解压一次');
  assert.equal(hits.length, order.length - expectedMisses, '重复读取全部走缓存');
  assert.ok(eventNames(events).includes('decompress:complete'));
  assert.ok(eventNames(events).includes('read:complete'));
});

test('跨页请求：单 cluster 内跨页边界读取与源数据一致', () => {
  const random = mulberry32(11);
  const file = deterministicFile('cross-page.bin', 2, random);
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);

  const offset = PAGE_SIZE - 64;
  const length = 256;
  const got = reader.readClusterPage(0, 0, length);
  assert.equal(got.length, length);
  assert.deepEqual(got, file.data.subarray(0, length));

  const spanning = reader.readClusterPage(0, 0, CLUSTER_SIZE);
  assert.deepEqual(spanning, file.data.subarray(0, CLUSTER_SIZE));

  const partial = reader.readClusterPage(0, 3, 128);
  assert.deepEqual(partial, file.data.subarray(3 * PAGE_SIZE, 3 * PAGE_SIZE + 128));
});

test('readFile 处理跨 cluster 的长请求，并按文件尾部截断', () => {
  const random = mulberry32(99);
  const file = deterministicFile('big.bin', 5, random);
  const { buffer } = makeImage([file]);
  const reader = new ErofsReader(buffer);

  const offset = CLUSTER_SIZE + PAGE_SIZE + 37;
  const length = 2 * CLUSTER_SIZE + 123;
  const got = reader.readFile('big.bin', offset, length);
  assert.deepEqual(got, file.data.subarray(offset, offset + length));

  const tail = reader.readFile('big.bin', file.data.length - 100);
  assert.equal(tail.length, 100);
  assert.deepEqual(tail, file.data.subarray(file.data.length - 100));

  const whole = reader.readFile('big.bin');
  assert.deepEqual(whole, file.data);
});

test('共享 cluster：多个文件引用同一压缩 blob，读取结果各自正确', () => {
  const random = mulberry32(7);
  const shared = deterministicFile('shared-cluster', 1, random).data;
  const tail = Buffer.from('distinct tail content for file B');
  const fileA = { name: 'a.bin', data: Buffer.concat([shared]) };
  const fileB = { name: 'b.bin', data: Buffer.concat([shared, tail]) };
  const { image, buffer } = makeImage([fileA, fileB]);

  const sharedEntry = image.entries.find((entry) => entry.sharedCount >= 2);
  assert.ok(sharedEntry, '构建器应识别出共享 cluster');

  const reader = new ErofsReader(buffer);
  assert.deepEqual(reader.readFile('a.bin'), fileA.data);
  assert.deepEqual(reader.readFile('b.bin'), fileB.data);
  assert.deepEqual(
    reader.readClusterPage(0, 0),
    shared.subarray(0, PAGE_SIZE),
  );
});

for (const algorithm of ALGORITHMS.keys()) {
  test(`压缩算法 ${algorithm} 下随机读内容一致`, () => {
    const random = mulberry32(algorithm.length * 31 + 5);
    const file = deterministicFile(`algo-${algorithm}.bin`, 3, random);
    const { buffer } = makeImage([file], { algorithm });
    const reader = new ErofsReader(buffer);

    for (let pageIndex = 0; pageIndex < 3 * PAGES_PER_CLUSTER; pageIndex += 1) {
      const got = reader.readClusterPage(
        Math.floor(pageIndex / PAGES_PER_CLUSTER),
        pageIndex % PAGES_PER_CLUSTER,
      );
      assert.deepEqual(got, pageOf(file.data, pageIndex));
    }
  });
}
