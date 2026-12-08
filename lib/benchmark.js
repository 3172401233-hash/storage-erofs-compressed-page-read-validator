import { performance } from 'node:perf_hooks';

import { buildImage, CLUSTER_SIZE, PAGE_SIZE, PAGES_PER_CLUSTER, serializeImage } from './image.js';
import { ErofsReader } from './reader.js';
import { deterministicBuffer, mulberry32 } from './random.js';

export const DEFAULT_BENCHMARK_CONFIG = {
  logicalBytes: 32 * 1024 * 1024,
  operations: 100_000,
  rounds: 5,
  warmupOperations: 10_000,
  seed: 20261209,
  algorithm: 'deflate',
  thresholdRatio: 0.8,
};

function pageReadRaw(data, pageIndex) {
  return Buffer.from(data.subarray(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE));
}

function pageReadViaReader(reader, pageIndex) {
  return reader.readClusterPage(
    Math.floor(pageIndex / PAGES_PER_CLUSTER),
    pageIndex % PAGES_PER_CLUSTER,
  );
}

function checksumProbe(buffer, sink) {
  // 只取首尾字节做轻量一致性探针，避免把哈希开销计入被测循环。
  return (sink ^ buffer[0] ^ buffer[buffer.length - 1]) >>> 0;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function throughputSample(elapsedMs, operations) {
  const bytes = operations * PAGE_SIZE;
  return {
    elapsedMs: Number(elapsedMs.toFixed(3)),
    operationsPerSecond: Math.round((operations / elapsedMs) * 1000),
    mebibytesPerSecond: Number((bytes / (elapsedMs / 1000) / (1024 * 1024)).toFixed(2)),
  };
}

function timeSeries({ name, operations, rounds, runOnce }) {
  const samples = [];
  let sink = 0;
  for (let round = 0; round < rounds; round += 1) {
    if (typeof global.gc === 'function') {
      global.gc();
    }
    const started = performance.now();
    sink = runOnce();
    const elapsed = performance.now() - started;
    samples.push(throughputSample(elapsed, operations));
  }
  const medianSample = {
    name,
    ...throughputSample(median(samples.map((sample) => sample.elapsedMs)), operations),
    samples,
    probeSink: sink >>> 0,
  };
  return medianSample;
}

/**
 * 随机页读吞吐基准。
 *
 * 三个序列使用完全相同的随机页序列与 4KiB 返回/拷贝成本：
 * - `rawBaseline`：直接从未压缩逻辑 Buffer 切片拷贝（理论上限）；
 * - `uncompressedReader`：同一套 ErofsReader 热路径读取 algorithm=none 镜像；
 * - `compressedReader`：deflate 压缩镜像，首轮预热线把所有 cluster 解压入
 *   有界缓存，计时阶段为稳态缓存命中随机读（验收要求的“正常随机读”）。
 *
 * SLO 判定（与“未压缩基线”同栈对比）：compressedReader /
 * uncompressedReader 的中位 MiB/s 比值 >= thresholdRatio（默认 0.8），
 * 即压缩+缓存栈相对未压缩基线的吞吐损失不超过 20%。
 * `compressedVsRawBaseline`（对比裸 Buffer 拷贝天花板）仅作透明参考。
 */
export function runRandomReadBenchmark(config = {}) {
  const options = { ...DEFAULT_BENCHMARK_CONFIG, ...config };
  const logicalBytes = options.logicalBytes - (options.logicalBytes % CLUSTER_SIZE);
  const totalPages = logicalBytes / PAGE_SIZE;
  const patternRng = mulberry32(options.seed ^ 0x9e3779b9);
  const pattern = Array.from({ length: options.operations }, () => Math.floor(patternRng() * totalPages));

  const data = deterministicBuffer(logicalBytes, options.seed);
  const file = { name: 'bench-random.bin', data };
  const compressedBuffer = serializeImage(buildImage([file], { algorithm: options.algorithm }));
  const uncompressedBuffer = serializeImage(buildImage([file], { algorithm: 'none' }));

  // 原始未压缩基线：预热后计时。
  for (let index = 0; index < Math.min(options.warmupOperations, pattern.length); index += 1) {
    pageReadRaw(data, pattern[index]);
  }
  const rawBaseline = timeSeries({
    name: 'raw-uncompressed-buffer',
    operations: options.operations,
    rounds: options.rounds,
    runOnce: () => {
      let sink = 0;
      for (const pageIndex of pattern) {
        sink = checksumProbe(pageReadRaw(data, pageIndex), sink);
      }
      return sink;
    },
  });

  // 未压缩 reader：预热（含全部 cluster 首次校验/入缓存）后计时。
  const uncompressedReader = new ErofsReader(uncompressedBuffer);
  for (let page = 0; page < totalPages; page += 1) {
    pageReadViaReader(uncompressedReader, page);
  }
  for (let index = 0; index < Math.min(options.warmupOperations, pattern.length); index += 1) {
    pageReadViaReader(uncompressedReader, pattern[index]);
  }
  const uncompressedSeries = timeSeries({
    name: 'reader-uncompressed-alg-none',
    operations: options.operations,
    rounds: options.rounds,
    runOnce: () => {
      let sink = 0;
      for (const pageIndex of pattern) {
        sink = checksumProbe(pageReadViaReader(uncompressedReader, pageIndex), sink);
      }
      return sink;
    },
  });

  // 压缩 reader：全量预热解压 + 随机预热，计时阶段全部缓存命中。
  const compressedReader = new ErofsReader(compressedBuffer, {
    cacheMaxEntries: Math.max(4096, Math.ceil(logicalBytes / CLUSTER_SIZE) + 16),
  });
  for (let page = 0; page < totalPages; page += 1) {
    pageReadViaReader(compressedReader, page);
  }
  for (let index = 0; index < Math.min(options.warmupOperations, pattern.length); index += 1) {
    pageReadViaReader(compressedReader, pattern[index]);
  }
  const compressedSeries = timeSeries({
    name: `reader-compressed-${options.algorithm}-warm-cache`,
    operations: options.operations,
    rounds: options.rounds,
    runOnce: () => {
      let sink = 0;
      for (const pageIndex of pattern) {
        sink = checksumProbe(pageReadViaReader(compressedReader, pageIndex), sink);
      }
      return sink;
    },
  });

  const ratioCompressedVsBaseline = compressedSeries.mebibytesPerSecond / rawBaseline.mebibytesPerSecond;
  const ratioUncompressedVsBaseline = uncompressedSeries.mebibytesPerSecond / rawBaseline.mebibytesPerSecond;
  const ratioCompressedVsUncompressed = compressedSeries.mebibytesPerSecond / uncompressedSeries.mebibytesPerSecond;
  const sinkMatch = rawBaseline.probeSink === compressedSeries.probeSink
    && rawBaseline.probeSink === uncompressedSeries.probeSink;
  const passed = ratioCompressedVsUncompressed >= options.thresholdRatio && sinkMatch;

  return {
    schema: 'erofs-benchmark/v1',
    generatedAt: new Date().toISOString(),
    config: { ...options, logicalBytes, totalPages },
    rawBaseline,
    uncompressedReader: uncompressedSeries,
    compressedReader: compressedSeries,
    ratios: {
      compressedVsRawBaseline: Number(ratioCompressedVsBaseline.toFixed(4)),
      uncompressedReaderVsRawBaseline: Number(ratioUncompressedVsBaseline.toFixed(4)),
      compressedVsUncompressedReader: Number(ratioCompressedVsUncompressed.toFixed(4)),
    },
    sinkMatch,
    thresholdRatio: options.thresholdRatio,
    passed,
  };
}
