import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir, cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { ErofsReader } from './reader.js';
import { scanImage } from './scan.js';
import { runRandomReadBenchmark } from './benchmark.js';
import { FileSliceSource, sliceBufferToFiles } from './slices.js';
import { runRealErofsProbe } from './realimage.js';
import {
  buildImage,
  flipBlobByte,
  patchImageMetadata,
  serializeImage,
  CLUSTER_SIZE,
  PAGE_SIZE,
  PAGES_PER_CLUSTER,
  SimulatedImage,
} from './image.js';
import { CompressionCorruptionError, CorruptIndexError } from './errors.js';
import { deterministicBuffer, mulberry32 } from './random.js';

export const ACCEPTANCE_PRESETS = {
  quick: {
    correctnessOps: 3000,
    stressOps: 2500,
    benchmark: { logicalBytes: 8 * 1024 * 1024, operations: 12_000, rounds: 2, warmupOperations: 2000 },
    localizationClusters: 1024,
    sliceBytes: 4 * 1024 * 1024,
    sliceSize: 256 * 1024,
    sliceStressOps: 2000,
    boundedClusters: 256,
    boundedMaxEntries: 32,
    boundedRounds: 2,
  },
  standard: {
    correctnessOps: 12_000,
    stressOps: 12_000,
    benchmark: { logicalBytes: 32 * 1024 * 1024, operations: 100_000, rounds: 5, warmupOperations: 10_000 },
    localizationClusters: 4096,
    sliceBytes: 12 * 1024 * 1024,
    sliceSize: 256 * 1024,
    sliceStressOps: 6000,
    boundedClusters: 512,
    boundedMaxEntries: 96,
    boundedRounds: 3,
  },
  full: {
    correctnessOps: 30_000,
    stressOps: 30_000,
    benchmark: { logicalBytes: 128 * 1024 * 1024, operations: 200_000, rounds: 5, warmupOperations: 20_000 },
    localizationClusters: 16_384,
    sliceBytes: 32 * 1024 * 1024,
    sliceSize: 1024 * 1024,
    sliceStressOps: 12_000,
    boundedClusters: 2048,
    boundedMaxEntries: 256,
    boundedRounds: 3,
  },
};

const LOCALIZATION_LIMIT_MS = 3000;
const THROUGHPUT_RATIO_LIMIT = 0.8;

function makeImageBuffer(files, options) {
  return serializeImage(buildImage(files, options));
}

function randomFileRead(reader, name, dataLength, rng, maxLength = 64 * 1024) {
  const offset = Math.floor(rng() * dataLength);
  const length = Math.min(1 + Math.floor(rng() * maxLength), dataLength - offset);
  return { offset, length, got: reader.readFile(name, offset, length) };
}

function outcomeOfRead(reader, clusterIndex) {
  try {
    const pages = [];
    for (let pageOffset = 0; pageOffset < PAGES_PER_CLUSTER; pageOffset += 1) {
      pages.push(reader.readClusterPage(clusterIndex, pageOffset));
    }
    return { ok: true, bytes: Buffer.concat(pages) };
  } catch (error) {
    return { ok: false, name: error.name, code: error.code ?? null, message: error.message };
  }
}

function sameFailureClass(a, b) {
  if (a.ok || b.ok) return a.ok === b.ok;
  if (a.name === b.name) return true;
  const corruptionClasses = [CompressionCorruptionError.name, CorruptIndexError.name];
  return corruptionClasses.includes(a.name) && corruptionClasses.includes(b.name)
    && (a.code === b.code || a.code === null || b.code === null);
}

function matchesExpectedError(errorName, expectedName) {
  if (!expectedName) return true;
  if (errorName === expectedName) return true;
  // VersionMismatchError 是 CorruptIndexError 的子类，验收按基类断言。
  if (expectedName === CorruptIndexError.name && errorName === 'VersionMismatchError') {
    return true;
  }
  return false;
}

export function runAcceptance(options = {}) {
  const presetName = options.preset ?? 'standard';
  const preset = ACCEPTANCE_PRESETS[presetName] ?? ACCEPTANCE_PRESETS.standard;
  const logger = options.logger ?? (() => {});
  const startedAt = Date.now();
  const checks = [];
  const metrics = {};
  const tempRoot = mkdtempSync(join(tmpdir(), 'erofs-acceptance-'));

  function check(name, detailBuilder) {
    const started = performance.now();
    logger(`[..] ${name}`);
    try {
      const detail = detailBuilder() ?? {};
      const record = {
        name,
        status: 'PASS',
        durationMs: Number((performance.now() - started).toFixed(1)),
        ...detail,
      };
      checks.push(record);
      logger(`[PASS] ${name}${detail.summary ? ` — ${detail.summary}` : ''} (${record.durationMs}ms)`);
      return record;
    } catch (error) {
      const record = {
        name,
        status: 'FAIL',
        durationMs: Number((performance.now() - started).toFixed(1)),
        error: error.message,
        code: error.code ?? null,
      };
      checks.push(record);
      logger(`[FAIL] ${name} — ${error.message}`);
      return record;
    }
  }

  function skip(name, reason) {
    const record = { name, status: 'SKIP', reason, durationMs: 0 };
    checks.push(record);
    logger(`[SKIP] ${name} — ${reason}`);
    return record;
  }

  try {
    // 1. 随机读正确性 + 第二次读取陈旧页回归 + 返回缓冲别名检查。
    check('random-read-oracle-and-stale-regression', () => {
      const rng = mulberry32(72421);
      const files = [
        { name: 'random.bin', data: deterministicBuffer(24 * CLUSTER_SIZE, mulberry32(1)) },
        { name: 'text.log', data: Buffer.from('EROFS random read acceptance line\n'.repeat(4096), 'utf8') },
        { name: 'mixed.dat', data: deterministicBuffer(17 * CLUSTER_SIZE, mulberry32(2)) },
      ];
      const sources = new Map(files.map((file) => [file.name, file.data]));
      const buffer = makeImageBuffer(files);
      const reader = new ErofsReader(buffer);

      let operations = 0;
      for (let round = 0; round < 4; round += 1) {
        for (let i = 0; i < preset.correctnessOps / 4; i += 1) {
          const file = files[Math.floor(rng() * files.length)];
          const { offset, length, got } = randomFileRead(reader, file.name, file.data.length, rng);
          const expected = file.data.subarray(offset, offset + length);
          if (!got.equals(expected)) {
            throw new Error(`read mismatch for ${file.name}@${offset}+${length}`);
          }
          operations += 1;
        }
      }

      // 精确复现“同一文件连续随机读，第二次偶尔返回旧页”的序列：
      // 固定页序重复两轮，且每次都与权威源逐字节比较。
      const fixedOrder = [3, 0, 5, 2, 5, 1, 3, 0, 7, 4, 7, 2];
      const single = files[0];
      for (let round = 0; round < 5; round += 1) {
        for (const pageIndex of fixedOrder) {
          const got = reader.readClusterPage(
            Math.floor(pageIndex / PAGES_PER_CLUSTER),
            pageIndex % PAGES_PER_CLUSTER,
          );
          if (!got.equals(single.data.subarray(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE))) {
            throw new Error(`stale/incorrect page on repeat round ${round} page ${pageIndex}`);
          }
        }
      }

      // 返回缓冲必须是独立拷贝：篡改返回值不得污染缓存或后续读取。
      const page = reader.readClusterPage(0, 0);
      page[0] ^= 0xff;
      const again = reader.readClusterPage(0, 0);
      if (again[0] === page[0]) {
        throw new Error('returned buffer aliases the cache; caller mutation leaked');
      }
      if (!again.equals(single.data.subarray(0, PAGE_SIZE))) {
        throw new Error('cache content changed after caller mutation');
      }

      metrics.correctnessOperations = operations + fixedOrder.length * 5;
      return { summary: `${metrics.correctnessOperations} reads matched oracle; repeat-order and aliasing checks passed` };
    });

    // 2. 损坏/版本不一致矩阵：缓存命中 vs 绕过缓存结果必须一致，旧内容永不返回。
    check('cache-bypass-coherence-after-corruption', () => {
      const rng = mulberry32(99);
      const files = [{ name: 'victim.bin', data: deterministicBuffer(12 * CLUSTER_SIZE, rng) }];
      const source = files[0].data;
      const goodBuffer = makeImageBuffer(files);
      const cachePath = join(tempRoot, 'coherence-cache.json');
      const warm = new ErofsReader(goodBuffer, { cachePath });
      for (let cluster = 0; cluster < 12; cluster += 1) {
        warm.readCluster(cluster);
      }
      warm.persistCache();

      const matrix = [];
      const assertConsistent = (label, corruptedBuffer, victimCluster, expectClass) => {
        const cachedReader = new ErofsReader(corruptedBuffer, { cachePath });
        const cachedOutcome = outcomeOfRead(cachedReader, victimCluster);
        // bypass 必须显式走 cache:false 的权威路径。
        const bypassReader2 = new ErofsReader(corruptedBuffer);
        const bypassOutcome2 = outcomeOfReadWithOptions(bypassReader2, victimCluster, { cache: false });
        const consistent = sameFailureClass(cachedOutcome, bypassOutcome2);
        let oracleLeak = false;
        if (cachedOutcome.ok) {
          oracleLeak = !cachedOutcome.bytes.equals(source.subarray(
            victimCluster * CLUSTER_SIZE,
            (victimCluster + 1) * CLUSTER_SIZE,
          ));
        }
        if (!consistent) {
          throw new Error(`${label}: cached=${JSON.stringify(cachedOutcome)} bypass=${JSON.stringify(bypassOutcome2)}`);
        }
        if (oracleLeak) {
          throw new Error(`${label}: cached path returned non-authoritative (old) content`);
        }
        if (expectClass && !cachedOutcome.ok && !matchesExpectedError(cachedOutcome.name, expectClass)) {
          throw new Error(`${label}: expected ${expectClass}, got ${cachedOutcome.name}/${cachedOutcome.code}`);
        }
        matrix.push({ label, cached: cachedOutcome.ok ? 'ok' : `${cachedOutcome.name}:${cachedOutcome.code}`, bypass: bypassOutcome2.ok ? 'ok' : `${bypassOutcome2.name}:${bypassOutcome2.code}`, consistent: true });
      };

      function outcomeOfReadWithOptions(reader, clusterIndex, readOptions) {
        try {
          const pages = [];
          for (let pageOffset = 0; pageOffset < PAGES_PER_CLUSTER; pageOffset += 1) {
            pages.push(reader.readClusterPage(clusterIndex, pageOffset, PAGE_SIZE, readOptions));
          }
          return { ok: true, bytes: Buffer.concat(pages) };
        } catch (error) {
          return { ok: false, name: error.name, code: error.code ?? null, message: error.message };
        }
      }

      // 2a. 压缩 blob 位腐烂（副本 + 持久化缓存，镜像身份随整图哈希变化）。
      const blobCorrupt = Buffer.from(goodBuffer);
      flipBlobByte(blobCorrupt, 1, 11);
      assertConsistent('blob-bit-rot', blobCorrupt, 1, CompressionCorruptionError.name);

      // 2b. 共享内存缓存跨损坏副本：新 reader 必须重新校验并失败，不得回放旧数据。
      const sharedCache = warm.cache;
      const rotCopy = Buffer.from(goodBuffer);
      flipBlobByte(rotCopy, 2, 5);
      const sharedCached = new ErofsReader(rotCopy, { cache: sharedCache });
      const sharedOutcome = outcomeOfRead(sharedCached, 2);
      if (sharedOutcome.ok || sharedOutcome.name !== CompressionCorruptionError.name) {
        throw new Error(`shared-cache rot not detected: ${JSON.stringify(sharedOutcome)}`);
      }
      matrix.push({ label: 'shared-memory-cache-blob-rot', cached: `${sharedOutcome.name}:${sharedOutcome.code}`, bypass: 'same-authoritative-path', consistent: true });

      // 2c. 元数据 checksum 被改成另一个合法十六进制值：指纹失效 + 权威校验失败。
      const checksumTampered = patchImageMetadata(Buffer.from(goodBuffer), (metadata) => {
        const original = metadata.entries[3].checksum;
        metadata.entries[3].checksum = original.startsWith('0') ? `c${original.slice(1)}` : `0${original.slice(1)}`;
      });
      assertConsistent('metadata-checksum-tamper', checksumTampered, 3, CompressionCorruptionError.name);

      // 2d. 算法字段破坏：元数据结构校验先于缓存，两条路径都抛 CorruptIndexError。
      const algoTampered = patchImageMetadata(Buffer.from(goodBuffer), (metadata) => {
        metadata.entries[4].algorithm = 'mystery-lz';
      });
      assertConsistent('metadata-algorithm-tamper', algoTampered, 4, CorruptIndexError.name);

      // 2e. cluster 版本不一致：必须识别为 VersionMismatch（CorruptIndexError 子类）。
      const versionTampered = patchImageMetadata(Buffer.from(goodBuffer), (metadata) => {
        metadata.entries[5].clusterVersion = 99;
      });
      assertConsistent('cluster-version-mismatch', versionTampered, 5, CorruptIndexError.name);

      // 2f. 长度字段非法。
      const sizeTampered = patchImageMetadata(Buffer.from(goodBuffer), (metadata) => {
        metadata.entries[6].uncompressedSize = -7;
      });
      assertConsistent('metadata-size-tamper', sizeTampered, 6, CorruptIndexError.name);

      // 2g. 文件引用悬空 cluster。
      const dangling = patchImageMetadata(Buffer.from(goodBuffer), (metadata) => {
        metadata.files[0].clusters[0] = 4242;
      });
      const danglingReader = new ErofsReader(dangling);
      let danglingError = null;
      try {
        danglingReader.readFile('victim.bin');
      } catch (error) {
        danglingError = error;
      }
      if (!danglingError || danglingError.name !== CorruptIndexError.name) {
        throw new Error('dangling file cluster reference was not rejected');
      }
      matrix.push({ label: 'dangling-file-reference', cached: `${danglingError.name}:${danglingError.code}`, bypass: 'same', consistent: true });

      // 2h. 持久化缓存条目内容被污染：恢复后拒绝并自愈，返回权威内容。
      const snapshot = JSON.parse(readFileSync(cachePath, 'utf8'));
      const pollutedKey = Object.keys(snapshot.entries).find((key) => key.includes(':0:')) ?? Object.keys(snapshot.entries)[0];
      const polluted = Buffer.from(snapshot.entries[pollutedKey].data, 'base64');
      polluted[0] ^= 0xff;
      snapshot.entries[pollutedKey].data = polluted.toString('base64');
      writeFileSync(cachePath, JSON.stringify(snapshot));
      const healed = new ErofsReader(goodBuffer, { cachePath });
      const healedEvents = [];
      healed.on('cache:reject', (detail) => healedEvents.push(detail));
      const healedPage = healed.readClusterPage(0, 0);
      if (!healedPage.equals(source.subarray(0, PAGE_SIZE))) {
        throw new Error('polluted cache was not healed with authoritative content');
      }
      if (healedEvents.length === 0) {
        throw new Error('polluted cache entry did not emit cache:reject');
      }
      matrix.push({ label: 'polluted-snapshot-self-heal', cached: 'reject+decompress+oracle', bypass: 'oracle', consistent: true });

      // 2i. 快照里的版本指纹被改：旧记录拒绝后权威读取成功。
      const snapshot2 = JSON.parse(readFileSync(cachePath, 'utf8'));
      const key2 = Object.keys(snapshot2.entries)[0];
      snapshot2.entries[key2].clusterVersion = 99;
      writeFileSync(cachePath, JSON.stringify(snapshot2));
      const versionedCacheReader = new ErofsReader(goodBuffer, { cachePath });
      const versionedEvents = [];
      versionedCacheReader.on('cache:reject', (detail) => versionedEvents.push(detail));
      const versionedPage = versionedCacheReader.readClusterPage(Number(key2.split(':')[1]), 0);
      if (!versionedPage.equals(source.subarray(Number(key2.split(':')[1]) * CLUSTER_SIZE, Number(key2.split(':')[1]) * CLUSTER_SIZE + PAGE_SIZE))) {
        throw new Error('version-fingerprinted cache entry was not correctly re-resolved');
      }
      if (versionedEvents.length === 0) {
        throw new Error('version-mismatched cache entry was not rejected');
      }
      matrix.push({ label: 'cache-fingerprint-version-change', cached: 'reject+heal', bypass: 'oracle', consistent: true });

      metrics.coherenceMatrix = matrix;
      return { summary: `${matrix.length} corruption/coherence scenarios; cached and bypass outcomes agree; no stale content served`, matrixSize: matrix.length };
    });

    // 3. 缓存有界：读取次数增长时条目数/字节数/快照大小都有上限。
    check('cache-bounded-not-linear-with-reads', () => {
      const clusterCount = preset.boundedClusters;
      const data = deterministicBuffer(clusterCount * CLUSTER_SIZE, mulberry32(31337));
      const buffer = makeImageBuffer([{ name: 'bounded.bin', data }]);
      const cachePath = join(tempRoot, 'bounded-cache.json');
      const reader = new ErofsReader(buffer, { cachePath, cacheMaxEntries: preset.boundedMaxEntries });
      const rng = mulberry32(555);
      const checkpoints = [];
      let maxSize = 0;
      for (let round = 0; round < preset.boundedRounds; round += 1) {
        const order = Array.from({ length: clusterCount }, (_, index) => index);
        for (let i = order.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rng() * (i + 1));
          [order[i], order[j]] = [order[j], order[i]];
        }
        for (const cluster of order) {
          reader.readCluster(cluster);
          maxSize = Math.max(maxSize, reader.cache.size);
          if (reader.cache.size > preset.boundedMaxEntries) {
            throw new Error(`cache entries ${reader.cache.size} exceed cap ${preset.boundedMaxEntries}`);
          }
          if (reader.cache.byteSize > preset.boundedMaxEntries * CLUSTER_SIZE + CLUSTER_SIZE) {
            throw new Error('cache byte footprint exceeds entries cap * cluster size');
          }
        }
        checkpoints.push({ round, size: reader.cache.size, bytes: reader.cache.byteSize });
      }
      reader.persistCache();
      const snapshotEntries = Object.keys(JSON.parse(readFileSync(cachePath, 'utf8')).entries).length;
      if (snapshotEntries > preset.boundedMaxEntries) {
        throw new Error(`persisted snapshot has ${snapshotEntries} entries > cap ${preset.boundedMaxEntries}`);
      }

      // “恢复后”的新读取器：恢复收敛 + 继续随机读仍不增长。
      const restored = new ErofsReader(buffer, { cachePath, cacheMaxEntries: preset.boundedMaxEntries });
      if (restored.cache.size > preset.boundedMaxEntries) {
        throw new Error('restored cache exceeded cap');
      }
      for (let i = 0; i < clusterCount * 2; i += 1) {
        restored.readCluster(Math.floor(rng() * clusterCount));
        if (restored.cache.size > preset.boundedMaxEntries) {
          throw new Error('restored cache grew beyond cap during reads');
        }
      }
      restored.persistCache();
      const snapshotAfter = Object.keys(JSON.parse(readFileSync(cachePath, 'utf8')).entries).length;
      if (snapshotAfter > preset.boundedMaxEntries) {
        throw new Error('re-persisted snapshot exceeded cap');
      }

      if (global.gc) {
        global.gc();
      }
      const memory = process.memoryUsage();
      metrics.cacheBound = {
        capEntries: preset.boundedMaxEntries,
        maxObservedEntries: maxSize,
        snapshotEntries,
        snapshotEntriesAfterReread: snapshotAfter,
        checkpoints,
        heapUsedMB: Number((memory.heapUsed / 1024 / 1024).toFixed(1)),
        rssMB: Number((memory.rss / 1024 / 1024).toFixed(1)),
        evictions: reader.cache.stats.evictions + restored.cache.stats.evictions,
      };
      return {
        summary: `cache capped at ${preset.boundedMaxEntries} entries (max observed ${maxSize}); snapshot ${snapshotEntries}→${snapshotAfter}; evictions ${metrics.cacheBound.evictions}`,
        ...metrics.cacheBound,
      };
    });

    // 4. 随机读吞吐 >= 未压缩基线的 80%（压缩暖缓存 vs 同栈未压缩 reader）。
    const throughputCheck = check('random-read-throughput-80pct-of-uncompressed-baseline', () => {
      const benchmark = runRandomReadBenchmark(preset.benchmark);
      metrics.benchmark = benchmark;
      const ratio = benchmark.ratios.compressedVsUncompressedReader;
      const rawCeilingRatio = benchmark.ratios.compressedVsRawBaseline;
      if (!benchmark.sinkMatch) {
        throw new Error('benchmark probe sinks differ between baseline and reader');
      }
      if (ratio < THROUGHPUT_RATIO_LIMIT) {
        throw new Error(`compressed/uncompressed throughput ratio ${ratio} < ${THROUGHPUT_RATIO_LIMIT} (raw-ceiling ratio ${rawCeilingRatio})`);
      }
      return {
        summary: `compressed warm ${benchmark.compressedReader.mebibytesPerSecond} MiB/s vs uncompressed baseline ${benchmark.uncompressedReader.mebibytesPerSecond} MiB/s (ratio ${ratio} >= ${THROUGHPUT_RATIO_LIMIT}); raw-buffer ceiling ratio ${rawCeilingRatio} (raw ${benchmark.rawBaseline.mebibytesPerSecond} MiB/s)`,
        ratio,
        threshold: THROUGHPUT_RATIO_LIMIT,
        rawMiBps: benchmark.rawBaseline.mebibytesPerSecond,
        compressedMiBps: benchmark.compressedReader.mebibytesPerSecond,
        uncompressedReaderMiBps: benchmark.uncompressedReader.mebibytesPerSecond,
        rawCeilingRatio,
      };
    });

    // 5. 单次损坏定位 <= 3 秒，且精确到 cluster。
    check('single-corruption-localization-under-3s', () => {
      const clusterCount = preset.localizationClusters;
      const data = deterministicBuffer(clusterCount * CLUSTER_SIZE, mulberry32(424242));
      const imageBuffer = makeImageBuffer([{ name: 'locate.bin', data }]);
      const targetIndexes = [0, Math.floor(clusterCount / 2), clusterCount - 1];
      const durations = [];

      for (const target of targetIndexes) {
        const corrupted = Buffer.from(imageBuffer);
        flipBlobByte(corrupted, target, 3);
        const report = scanImage(corrupted, { deep: false });
        durations.push(report.durationMs);
        if (report.ok) {
          throw new Error(`corruption at cluster ${target} was not detected`);
        }
        const hit = report.findings.some(
          (finding) => finding.clusterIndex === target && finding.code === 'BLOB_CHECKSUM_MISMATCH',
        );
        if (!hit) {
          throw new Error(`corruption at cluster ${target} not localized to that cluster: ${JSON.stringify(report.findings.slice(0, 3))}`);
        }
        if (report.durationMs > LOCALIZATION_LIMIT_MS) {
          throw new Error(`localization at cluster ${target} took ${report.durationMs}ms > ${LOCALIZATION_LIMIT_MS}ms`);
        }
      }

      // 元数据版本损坏定位。
      const versionCorrupt = patchImageMetadata(Buffer.from(imageBuffer), (metadata) => {
        metadata.entries[Math.floor(clusterCount / 3)].clusterVersion = 77;
      });
      const versionReport = scanImage(versionCorrupt, { deep: false });
      durations.push(versionReport.durationMs);
      if (!versionReport.findings.some((finding) => finding.code === 'CLUSTER_VERSION_MISMATCH')) {
        throw new Error('version inconsistency not localized');
      }
      if (versionReport.durationMs > LOCALIZATION_LIMIT_MS) {
        throw new Error(`version localization took ${versionReport.durationMs}ms`);
      }

      // 语义元数据损坏（checksum 仍为合法十六进制）经 deep 扫描识别。
      const semanticCorrupt = patchImageMetadata(Buffer.from(imageBuffer), (metadata) => {
        const target = Math.floor(clusterCount / 4);
        const original = metadata.entries[target].checksum;
        metadata.entries[target].checksum = original.startsWith('a') ? `b${original.slice(1)}` : `a${original.slice(1)}`;
      });
      const deepReport = scanImage(semanticCorrupt, { deep: true });
      if (!deepReport.findings.some((finding) => finding.code === 'CHECKSUM_MISMATCH')) {
        throw new Error('deep scan did not identify semantic checksum corruption');
      }

      const maxDuration = Math.max(...durations);
      metrics.localization = {
        clusters: clusterCount,
        durationsMs: durations,
        maxDurationMs: maxDuration,
        limitMs: LOCALIZATION_LIMIT_MS,
        deepScanDurationMs: deepReport.durationMs,
      };
      return {
        summary: `scanned ${clusterCount} clusters; max localization ${maxDuration}ms (limit ${LOCALIZATION_LIMIT_MS}ms); blob/version/semantic corruptions all located`,
        maxDurationMs: maxDuration,
        limitMs: LOCALIZATION_LIMIT_MS,
        ...metrics.localization,
      };
    });

    // 6. 真实镜像切片 + 缓存清理 + 随机 I/O 压力 + 切片损坏定位。
    check('sliced-image-cache-clear-random-io-stress', () => {
      const data = deterministicBuffer(preset.sliceBytes, mulberry32(8675309));
      const imageBuffer = makeImageBuffer([{ name: 'stress.bin', data }]);
      const imagePath = join(tempRoot, 'stress.erofsimg');
      writeFileSync(imagePath, imageBuffer);
      const slicesDir = join(tempRoot, 'slices');
      const manifest = sliceBufferToFiles(imageBuffer, slicesDir, { sliceSize: preset.sliceSize });
      const cachePath = join(tempRoot, 'slice-cache.json');

      const source = new FileSliceSource(slicesDir);
      const reader = new ErofsReader(source, { imageId: 'slice-stress-72421', cachePath, cacheMaxEntries: 256 });
      const rng = mulberry32(20261209);
      let ops = 0;
      for (let i = 0; i < preset.sliceStressOps; i += 1) {
        const { offset, length, got } = randomFileRead(reader, 'stress.bin', data.length, rng, 128 * 1024);
        if (!got.equals(data.subarray(offset, offset + length))) {
          throw new Error(`sliced random read mismatch at ${offset}+${length}`);
        }
        ops += 1;
      }
      reader.persistCache();
      source.close();

      // 缓存清理：删除快照后用新切片源 + 新读取器跑压力。
      rmSync(cachePath, { force: true });
      const source2 = new FileSliceSource(slicesDir);
      const clearedReader = new ErofsReader(source2, { imageId: 'slice-stress-72421', cachePath, cacheMaxEntries: 256 });
      for (let i = 0; i < preset.sliceStressOps / 2; i += 1) {
        const { offset, length, got } = randomFileRead(clearedReader, 'stress.bin', data.length, rng, 64 * 1024);
        if (!got.equals(data.subarray(offset, offset + length))) {
          throw new Error(`post-cache-clear read mismatch at ${offset}+${length}`);
        }
      }
      // 恢复缓存（新进程语义）后命中读取仍然权威。
      clearedReader.persistCache();
      source2.close();
      const source3 = new FileSliceSource(slicesDir);
      const restoredReader = new ErofsReader(source3, { imageId: 'slice-stress-72421', cachePath, cacheMaxEntries: 256 });
      const restoredEvents = [];
      restoredReader.on('cache:hit', () => restoredEvents.push(1));
      for (let page = 0; page < Math.min(64, data.length / PAGE_SIZE); page += 1) {
        const got = restoredReader.readClusterPage(Math.floor(page / PAGES_PER_CLUSTER), page % PAGES_PER_CLUSTER);
        if (!got.equals(data.subarray(page * PAGE_SIZE, (page + 1) * PAGE_SIZE))) {
          throw new Error('restored slice-cache page mismatch');
        }
      }
      if (restoredEvents.length === 0) {
        throw new Error('restored cache did not produce hits');
      }
      source3.close();

      // 破坏某个切片文件中属于 cluster 10 的 blob 字节，定位并拒绝。
      const probeImage = new SimulatedImage(new FileSliceSource(slicesDir));
      const targetCluster = 10;
      const absoluteOffset = probeImage.metadataEnd + probeImage.blobOffsets[targetCluster] + 7;
      const sliceIndex = Math.floor(absoluteOffset / preset.sliceSize);
      const sliceManifestEntry = manifest.slices[sliceIndex];
      const withinSlice = absoluteOffset - sliceManifestEntry.offset;
      const slicePath = join(slicesDir, sliceManifestEntry.name);
      const sliceBytes = readFileSync(slicePath);
      sliceBytes[withinSlice] ^= 0xff;
      writeFileSync(slicePath, sliceBytes);
      probeImage.source.close?.();

      const corruptSource = new FileSliceSource(slicesDir);
      const located = scanImage(corruptSource, { deep: false });
      if (located.durationMs > LOCALIZATION_LIMIT_MS) {
        throw new Error(`slice corruption localization ${located.durationMs}ms > 3000ms`);
      }
      if (!located.findings.some((finding) => finding.clusterIndex === targetCluster)) {
        throw new Error(`slice corruption not localized to cluster ${targetCluster}: ${JSON.stringify(located.findings.slice(0, 3))}`);
      }
      rmSync(cachePath, { force: true });
      const victimReader = new ErofsReader(corruptSource, { imageId: 'slice-stress-72421', cachePath });
      const victimOutcome = outcomeOfRead(victimReader, targetCluster);
      if (victimOutcome.ok || victimOutcome.name !== CompressionCorruptionError.name) {
        throw new Error(`corrupt slice cluster served/accepted: ${JSON.stringify(victimOutcome)}`);
      }
      const healthyOutcome = outcomeOfRead(victimReader, 11);
      if (!healthyOutcome.ok) {
        throw new Error(`healthy cluster 11 affected by slice corruption: ${healthyOutcome.code}`);
      }
      if (!healthyOutcome.bytes.equals(data.subarray(11 * CLUSTER_SIZE, 12 * CLUSTER_SIZE))) {
        throw new Error('healthy cluster content mismatch after slice corruption');
      }
      corruptSource.close();

      metrics.sliceStress = {
        imageBytes: imageBuffer.length,
        sliceSize: preset.sliceSize,
        sliceCount: manifest.slices.length,
        randomOperations: ops + Math.floor(preset.sliceStressOps / 2),
        restoredCacheHits: restoredEvents.length,
        corruptionLocalizationMs: located.durationMs,
      };
      return {
        summary: `${manifest.slices.length} slices; ${ops + Math.floor(preset.sliceStressOps / 2)} random reads + cache clear/restore verified; slice corruption in cluster ${targetCluster} located in ${located.durationMs}ms and isolated`,
        ...metrics.sliceStress,
      };
    });

    // 7. 真实 erofs-utils 镜像交叉验证（工具缺失则 SKIP）。
    const probeDirectory = join(tempRoot, 'real-erofs');
    const probe = runRealErofsProbe(probeDirectory);
    metrics.realErofsProbe = probe;
    if (!probe.available) {
      skip('real-erofs-toolchain-cross-check', probe.reason);
    } else if (!probe.ok) {
      throw new Error(`real EROFS probe failed at ${probe.stage}: ${probe.error ?? 'unknown'}`);
    } else {
      checks.push({
        name: 'real-erofs-toolchain-cross-check',
        status: 'PASS',
        durationMs: 0,
        summary: `${probe.toolVersion || 'mkfs/fsck.erofs'} built real lz4 image (${probe.imageBytes}B); fsck extract oracle match; superblock corruption detected (exit ${probe.badFsckExit}) via ${probe.toolSource}`,
        probe,
      });
      logger(`[PASS] real-erofs-toolchain-cross-check — ${probe.toolVersion} real image verified`);
    }
  } finally {
    if (!options.keepFixtures) {
      rmSync(tempRoot, { recursive: true, force: true });
    } else {
      metrics.fixtureDirectory = tempRoot;
    }
  }

  const failed = checks.filter((check) => check.status === 'FAIL');
  const skipped = checks.filter((check) => check.status === 'SKIP');
  const report = {
    schema: 'erofs-acceptance-report/v1',
    uid: '72421',
    preset: presetName,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
        cpuCount: cpus().length,
        loadAverage: loadavg(),
    },
    thresholds: {
      throughputRatioCompressedVsBaseline: THROUGHPUT_RATIO_LIMIT,
      localizationMs: LOCALIZATION_LIMIT_MS,
      cacheGrowth: 'bounded by maxEntries/maxBytes (asserted per check)',
    },
    overall: failed.length === 0 ? 'PASS' : 'FAIL',
    counts: { total: checks.length, pass: checks.filter((c) => c.status === 'PASS').length, fail: failed.length, skip: skipped.length },
    checks,
    metrics,
  };
  return report;
}
