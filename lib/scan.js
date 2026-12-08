import { performance } from 'node:perf_hooks';

import { sha256, SimulatedImage } from './image.js';
import { verifyEntry } from './integrity.js';

function stageForError(error) {
  switch (error?.code) {
    case 'CLUSTER_VERSION_MISMATCH':
      return 'cluster-version';
    case 'BAD_INDEX_ALGORITHM':
    case 'BAD_INDEX_SIZE':
    case 'BAD_INDEX_CHECKSUM':
    case 'BAD_BLOB_CHECKSUM':
    case 'BAD_SHARED_COUNT':
    case 'MISSING_INDEX_ENTRY':
    case 'CLUSTER_INDEX_OUT_OF_RANGE':
    case 'BAD_CLUSTER_INDEX':
      return 'index-metadata';
    case 'BAD_BLOB_LENGTH':
    case 'BLOB_OFFSET_OUT_OF_RANGE':
    case 'BLOB_REGION_MISMATCH':
    case 'BAD_BLOB_TABLE':
      return 'blob-index';
    case 'BLOB_CHECKSUM_MISMATCH':
      return 'blob-checksum';
    case 'DECOMPRESS_FAILED':
      return 'decompress';
    case 'SIZE_MISMATCH':
      return 'size';
    case 'CHECKSUM_MISMATCH':
      return 'content-checksum';
    case 'BAD_MAGIC':
    case 'BAD_VERSION':
    case 'BAD_IMAGE':
    case 'BAD_METADATA':
      return 'image-header';
    default:
      return 'unknown';
  }
}

/**
 * 扫描镜像，定位任何损坏或版本不一致的 cluster。
 *
 * 默认快速模式：结构/版本校验 + 压缩 blob 哈希（O(镜像字节) 的原生 sha256，
 * 可在 3 秒内扫完数百 MiB）。`deep: true` 额外解压并校验每个 cluster 的
 * 解压内容 checksum，可发现元数据 checksum 被改成“合法值”这类语义损坏。
 *
 * 输入可以是 Buffer、SimulatedImage 或带 readAt 的切片源。
 */
export function scanImage(input, options = {}) {
  const startedAt = performance.now();
  const deep = options.deep === true;
  const findings = [];

  let image = null;
  let loadError = null;
  try {
    image = input instanceof SimulatedImage ? input : new SimulatedImage(input);
  } catch (error) {
    loadError = error;
    findings.push({
      clusterIndex: null,
      stage: stageForError(error),
      code: error.code ?? 'BAD_IMAGE',
      errorName: error.name,
      message: error.message,
      fatal: true,
    });
  }

  let scannedClusters = 0;
  if (image) {
    for (let clusterIndex = 0; clusterIndex < image.entries.length; clusterIndex += 1) {
      try {
        const entry = image.getClusterEntry(clusterIndex);
        scannedClusters += 1;

        if (entry.blobChecksum) {
          const actualBlobChecksum = sha256(entry.blob);
          if (actualBlobChecksum !== entry.blobChecksum) {
            findings.push({
              clusterIndex,
              stage: 'blob-checksum',
              code: 'BLOB_CHECKSUM_MISMATCH',
              message: `cluster ${clusterIndex}: compressed blob checksum mismatch`,
              expected: entry.blobChecksum,
              actual: actualBlobChecksum,
            });
          }
        }

        if (deep) {
          verifyEntry(entry, clusterIndex);
        }
      } catch (error) {
        findings.push({
          clusterIndex,
          stage: stageForError(error),
          code: error.code ?? 'CORRUPTION',
          errorName: error.name,
          message: error.message,
        });
      }
    }

    for (const file of image.files ?? []) {
      for (const referenced of file.clusters ?? []) {
        if (!Number.isInteger(referenced) || referenced < 0 || referenced >= image.entries.length) {
          findings.push({
            clusterIndex: referenced,
            file: file.name,
            stage: 'file-reference',
            code: 'FILE_CLUSTER_OUT_OF_RANGE',
            message: `file "${file.name}" references missing cluster ${referenced}`,
          });
        }
      }
    }
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(3));
  const corruptionFindings = findings.filter((finding) => !finding.fatal);
  const report = {
    ok: findings.length === 0,
    deep,
    durationMs,
    totalClusters: image?.entries.length ?? 0,
    scannedClusters,
    corruptionCount: findings.length,
    corruptionClusterIndexes: corruptionFindings.map((finding) => finding.clusterIndex),
    findings,
    loadErrorCode: loadError?.code ?? null,
  };
  return report;
}

/** 定位第一个损坏 cluster（便利封装）。 */
export function locateCorruption(input, options = {}) {
  const report = scanImage(input, options);
  const first = report.findings[0] ?? null;
  return { ...report, first };
}
