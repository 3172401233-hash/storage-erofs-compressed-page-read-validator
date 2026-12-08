import { createHash } from 'node:crypto';

import { decompress } from './compress.js';
import { CompressionCorruptionError } from './errors.js';

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 权威校验一个 cluster 索引条目：
 * 1. 若元数据带 blobChecksum，先校验压缩 blob 自身的哈希（可在不解压的情况下定位位腐烂）；
 * 2. 解压；
 * 3. 校验解压长度与解压内容 sha256（entry.checksum）。
 * 任何一步失败都抛出带 code 的 CompressionCorruptionError，绝不返回旧内容。
 */
export function verifyEntry(entry, clusterIndex = entry.clusterIndex ?? 0) {
  if (entry.blobChecksum) {
    const actualBlobChecksum = sha256Hex(entry.blob);
    if (actualBlobChecksum !== entry.blobChecksum) {
      throw new CompressionCorruptionError(
        `cluster ${clusterIndex}: compressed blob checksum mismatch`,
        { code: 'BLOB_CHECKSUM_MISMATCH' },
      );
    }
  }

  const decoded = decompress(entry.algorithm, entry.blob);
  if (decoded.length !== entry.uncompressedSize) {
    throw new CompressionCorruptionError(
      `cluster ${clusterIndex}: decompressed size ${decoded.length} != index size ${entry.uncompressedSize}`,
      { code: 'SIZE_MISMATCH' },
    );
  }

  const actualChecksum = sha256Hex(decoded);
  if (actualChecksum !== entry.checksum) {
    throw new CompressionCorruptionError(
      `cluster ${clusterIndex}: decompressed checksum does not match the compression index`,
      { code: 'CHECKSUM_MISMATCH' },
    );
  }

  return decoded;
}
