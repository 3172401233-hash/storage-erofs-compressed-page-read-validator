import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildImage,
  CLUSTER_SIZE,
  ErofsReader,
  FileSliceSource,
  PAGES_PER_CLUSTER,
  serializeImage,
  SimulatedImage,
  scanImage,
  sliceBufferToFiles,
} from '../lib/index.js';
import { makeTempDir, mulberry32, pageOf } from '../test-support/helpers.js';

test('切片写出与跨切片随机读取和原镜像逐字节一致', () => {
  const temp = makeTempDir();
  try {
    const random = mulberry32(606);
    const original = Buffer.alloc(300 * 1024);
    for (let i = 0; i < original.length; i += 1) original[i] = Math.floor(random() * 256);
    const dir = join(temp.dir, 'slices');
    const manifest = sliceBufferToFiles(original, dir, { sliceSize: 64 * 1024 });
    assert.equal(manifest.slices.length, 5);

    const source = new FileSliceSource(dir);
    assert.equal(source.length, original.length);
    const ranges = [
      [0, 100],
      [64 * 1024 - 37, 200],
      [128 * 1024 + 4096, 8192],
      [original.length - 1234, 1234],
    ];
    for (const [offset, length] of ranges) {
      assert.deepEqual(source.readAt(offset, length), original.subarray(offset, offset + length));
    }
    source.close();
  } finally {
    temp.cleanup();
  }
});

test('切片源上的 ErofsReader 随机读、缓存恢复与切片损坏定位', () => {
  const temp = makeTempDir();
  try {
    const random = mulberry32(707);
    const data = Buffer.alloc(8 * CLUSTER_SIZE);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.floor(random() * 256);
    const buffer = serializeImage(buildImage([{ name: 'slice-file.bin', data }]));
    const dir = join(temp.dir, 'img-slices');
    sliceBufferToFiles(buffer, dir, { sliceSize: 128 * 1024 });
    const cachePath = temp.cachePath('slice-cache.json');

    const source = new FileSliceSource(dir);
    const reader = new ErofsReader(source, { imageId: 'slice-test', cachePath });
    for (let page = 0; page < 8 * PAGES_PER_CLUSTER; page += 1) {
      const got = reader.readClusterPage(Math.floor(page / PAGES_PER_CLUSTER), page % PAGES_PER_CLUSTER);
      assert.deepEqual(got, pageOf(data, page));
    }
    reader.persistCache();
    source.close();

    const restoredSource = new FileSliceSource(dir);
    const restored = new ErofsReader(restoredSource, { imageId: 'slice-test', cachePath });
    const got = restored.readClusterPage(3, 1);
    assert.deepEqual(got, pageOf(data, 3 * PAGES_PER_CLUSTER + 1));
    restoredSource.close();

    // 破坏第 2 个 cluster 的 blob 字节所在切片，扫描器应跨切片定位。
    const probe = new FileSliceSource(dir);
    const image = new SimulatedImage(probe);
    const target = 2;
    const absolute = image.metadataEnd + image.blobOffsets[target] + 3;
    const sliceIndex = Math.floor(absolute / 128 / 1024);
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const sliceEntry = manifest.slices[sliceIndex];
    const within = absolute - sliceEntry.offset;
    const slicePath = join(dir, sliceEntry.name);
    const bytes = readFileSync(slicePath);
    bytes[within] ^= 0xff;
    writeFileSync(slicePath, bytes);
    probe.close();

    const corruptSource = new FileSliceSource(dir);
    const report = scanImage(corruptSource);
    assert.ok(report.findings.some((finding) => finding.clusterIndex === target), `slice corruption located: ${JSON.stringify(report.findings)}`);
    corruptSource.close();
  } finally {
    temp.cleanup();
  }
});
