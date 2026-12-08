import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CLUSTER_SIZE,
  deterministicBuffer,
  flipBlobByte,
  patchImageMetadata,
  scanImage,
} from '../lib/index.js';
import { makeImage, mulberry32 } from '../test-support/helpers.js';

test('完整镜像扫描通过：所有 cluster 与文件引用一致', () => {
  const file = { name: 'scan.bin', data: deterministicBuffer(8 * CLUSTER_SIZE, mulberry32(101)) };
  const { buffer } = makeImage([file]);
  const report = scanImage(buffer);
  assert.equal(report.ok, true);
  assert.equal(report.corruptionCount, 0);
  assert.equal(report.scannedClusters, report.totalClusters);
});

test('blob 位腐烂被精确定位到对应 cluster（快速模式 + 3 秒 SLA）', () => {
  const clusters = 512;
  const file = { name: 'loc.bin', data: deterministicBuffer(clusters * CLUSTER_SIZE, mulberry32(202)) };
  const { buffer } = makeImage([file]);
  for (const target of [0, 255, 511]) {
    const corrupted = Buffer.from(buffer);
    flipBlobByte(corrupted, target, 4);
    const report = scanImage(corrupted);
    assert.equal(report.ok, false);
    assert.ok(
      report.findings.some((finding) => finding.clusterIndex === target && finding.code === 'BLOB_CHECKSUM_MISMATCH'),
      `target ${target} not localized: ${JSON.stringify(report.findings.slice(0, 2))}`,
    );
    assert.ok(report.durationMs < 3000, `localization ${report.durationMs}ms exceeds 3s`);
  }
});

test('cluster 版本不一致被扫描识别为 CLUSTER_VERSION_MISMATCH', () => {
  const file = { name: 'ver.bin', data: deterministicBuffer(4 * CLUSTER_SIZE, mulberry32(303)) };
  const { buffer } = makeImage([file]);
  const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
    metadata.entries[2].clusterVersion = 42;
  });
  const report = scanImage(tampered);
  assert.ok(report.findings.some((finding) => finding.code === 'CLUSTER_VERSION_MISMATCH' && finding.clusterIndex === 2));
});

test('deep 扫描识别合法十六进制但错误的 checksum（语义元数据损坏）', () => {
  const file = { name: 'sem.bin', data: deterministicBuffer(4 * CLUSTER_SIZE, mulberry32(404)) };
  const { buffer } = makeImage([file]);
  const tampered = patchImageMetadata(Buffer.from(buffer), (metadata) => {
    const original = metadata.entries[1].checksum;
    metadata.entries[1].checksum = original.startsWith('a') ? `b${original.slice(1)}` : `a${original.slice(1)}`;
  });
  const fast = scanImage(tampered);
  assert.equal(fast.findings.some((f) => f.code === 'CHECKSUM_MISMATCH'), false, '快速模式不应解压');
  const deep = scanImage(tampered, { deep: true });
  assert.ok(deep.findings.some((finding) => finding.code === 'CHECKSUM_MISMATCH' && finding.clusterIndex === 1));
});

test('镜像头损坏时扫描返回 fatal 发现而不是抛出', () => {
  const file = { name: 'hdr.bin', data: deterministicBuffer(2 * CLUSTER_SIZE, mulberry32(505)) };
  const { buffer } = makeImage([file]);
  const truncated = buffer.subarray(0, 8);
  const report = scanImage(truncated);
  assert.equal(report.ok, false);
  assert.ok(report.findings.some((finding) => finding.fatal === true));
});
