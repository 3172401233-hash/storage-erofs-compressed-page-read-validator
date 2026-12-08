import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runRandomReadBenchmark } from '../lib/index.js';

test('随机读基准：三序列探针一致且比值为有限正数', () => {
  const report = runRandomReadBenchmark({
    logicalBytes: 4 * 16 * 1024,
    operations: 2000,
    rounds: 1,
    warmupOperations: 200,
  });
  assert.equal(report.sinkMatch, true);
  assert.ok(report.compressedReader.mebibytesPerSecond > 0);
  assert.ok(report.uncompressedReader.mebibytesPerSecond > 0);
  assert.ok(report.rawBaseline.mebibytesPerSecond > 0);
  assert.ok(Number.isFinite(report.ratios.compressedVsUncompressedReader));
  assert.ok(report.ratios.compressedVsUncompressedReader > 0.5, '压缩/未压缩同栈比值不应异常低');
});

test('基准 SLO 阈值字段默认为 0.8', () => {
  const report = runRandomReadBenchmark({
    logicalBytes: 2 * 16 * 1024,
    operations: 500,
    rounds: 1,
    warmupOperations: 50,
  });
  assert.equal(report.thresholdRatio, 0.8);
});
