import { createHash, randomUUID } from 'node:crypto';

import { ALGORITHMS, compress } from './compress.js';
import { CorruptIndexError, ErofsError, VersionMismatchError } from './errors.js';

export const PAGE_SIZE = 4096;
export const PAGES_PER_CLUSTER = 4;
export const CLUSTER_SIZE = PAGE_SIZE * PAGES_PER_CLUSTER;

export const SIMEROFS_MAGIC = 0x53494d45; // 'SIME'
export const SIMEROFS_VERSION = 1;
export const CLUSTER_FORMAT_VERSION = 1;
const HEADER_SIZE = 20;

const EMPTY_CLUSTER = Buffer.alloc(CLUSTER_SIZE);

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function padCluster(buffer) {
  if (buffer.length > CLUSTER_SIZE) {
    throw new ErofsError(`cluster content exceeds ${CLUSTER_SIZE} bytes`, {
      code: 'CLUSTER_TOO_LARGE',
    });
  }
  if (buffer.length === CLUSTER_SIZE) {
    return Buffer.from(buffer);
  }
  const padded = Buffer.allocUnsafe(CLUSTER_SIZE);
  buffer.copy(padded);
  padded.fill(0, buffer.length);
  return padded;
}

function sliceClusters(content) {
  const clusters = [];
  for (let offset = 0; offset < content.length; offset += CLUSTER_SIZE) {
    clusters.push(padCluster(content.subarray(offset, offset + CLUSTER_SIZE)));
  }
  return clusters;
}

/**
 * 构建一个 EROFS 风格的模拟镜像：文件被切成固定大小 cluster，相同内容的
 * cluster 共享同一份压缩 blob（模拟 EROFS 的共享/pcluster 索引）。
 *
 * 每个索引条目都携带：算法、解压长度、解压内容 sha256（checksum）、
 * 压缩 blob sha256（blobChecksum）和 cluster 格式版本（clusterVersion）。
 */
export function buildImage(files, { algorithm = 'deflate', clusterVersion = CLUSTER_FORMAT_VERSION } = {}) {
  if (!Array.isArray(files)) {
    throw new ErofsError('files must be an array of { name, data }', { code: 'BAD_FILES' });
  }
  if (!ALGORITHMS.has(algorithm)) {
    throw new ErofsError(`unsupported compression algorithm: ${algorithm}`, {
      code: 'BAD_ALGORITHM',
    });
  }

  const blobsByKey = new Map();
  const blobs = [];
  const entries = [];
  const fileTable = [];

  function intern(clusterData) {
    const checksum = sha256(clusterData);
    let entry = blobsByKey.get(checksum);
    if (!entry) {
      const blob = compress(algorithm, clusterData);
      entry = {
        blobIndex: blobs.length,
        algorithm,
        blob,
        uncompressedSize: clusterData.length,
        checksum,
        blobChecksum: sha256(blob),
        clusterVersion,
        sharedCount: 0,
      };
      blobsByKey.set(checksum, entry);
      blobs.push(blob);
      entries.push(entry);
    }
    entry.sharedCount += 1;
    return entry.blobIndex;
  }

  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? '');
    const logicalClusters = [];
    for (const clusterData of sliceClusters(data)) {
      logicalClusters.push(intern(clusterData));
    }
    fileTable.push({
      name: String(file.name),
      size: data.length,
      clusters: logicalClusters,
    });
  }

  intern(EMPTY_CLUSTER);

  return {
    imageUuid: randomUUID(),
    formatVersion: SIMEROFS_VERSION,
    clusterFormatVersion: clusterVersion,
    pageSize: PAGE_SIZE,
    clusterSize: CLUSTER_SIZE,
    pagesPerCluster: PAGES_PER_CLUSTER,
    entries,
    blobs,
    files: fileTable,
  };
}

function encodeMetadata(image) {
  const payload = {
    formatVersion: image.formatVersion ?? SIMEROFS_VERSION,
    clusterFormatVersion: image.clusterFormatVersion ?? CLUSTER_FORMAT_VERSION,
    imageUuid: image.imageUuid ?? null,
    pageSize: image.pageSize,
    clusterSize: image.clusterSize,
    pagesPerCluster: image.pagesPerCluster,
    entries: image.entries.map((entry) => ({
      algorithm: entry.algorithm,
      uncompressedSize: entry.uncompressedSize,
      checksum: entry.checksum,
      blobChecksum: entry.blobChecksum ?? null,
      clusterVersion: entry.clusterVersion ?? CLUSTER_FORMAT_VERSION,
      sharedCount: entry.sharedCount,
    })),
    blobs: image.blobs.map((blob, index) => ({
      length: blob.length,
      checksum: image.entries[index]?.checksum ?? null,
      blobChecksum: image.entries[index]?.blobChecksum ?? sha256(blob),
    })),
    files: image.files,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

function decodeMetadata(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch (cause) {
    throw new ErofsError('image metadata region is not valid JSON', {
      code: 'BAD_METADATA',
      cause,
    });
  }
}

/** 将内存镜像序列化为自包含二进制：头部 + 元数据 JSON + 压缩 blob 区。 */
export function serializeImage(image) {
  const metadata = encodeMetadata(image);
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32BE(SIMEROFS_MAGIC, 0);
  header.writeUInt32BE(SIMEROFS_VERSION, 4);
  header.writeUInt32BE(image.pageSize, 8);
  header.writeUInt32BE(image.clusterSize, 12);
  header.writeUInt32BE(metadata.length, 16);
  return Buffer.concat([header, metadata, ...image.blobs]);
}

class BufferSource {
  constructor(buffer) {
    this.buffer = buffer;
    this.length = buffer.length;
  }

  readAt(offset, length) {
    return this.buffer.subarray(offset, offset + length);
  }
}

function isRandomAccessSource(value) {
  return value && typeof value.readAt === 'function' && Number.isInteger(value.length);
}

/**
 * 读取序列化后的模拟 EROFS 镜像。输入可以是完整 Buffer，也可以是实现了
 * `readAt(offset, length)` 的切片源（例如按切片文件组装的镜像）。
 * 读取时做完整结构校验；任何异常都归类为损坏的压缩索引/元数据。
 */
export class SimulatedImage {
  #entryCache = new Map();

  constructor(input) {
    this.source = isRandomAccessSource(input) ? input : new BufferSource(
      Buffer.isBuffer(input) ? input : Buffer.from(input),
    );
    if (this.source.length < HEADER_SIZE) {
      throw new ErofsError('truncated image: header missing', { code: 'BAD_IMAGE' });
    }

    const header = this.source.readAt(0, HEADER_SIZE);
    if (header.readUInt32BE(0) !== SIMEROFS_MAGIC) {
      throw new ErofsError('bad magic: not a simulated EROFS image', { code: 'BAD_MAGIC' });
    }
    if (header.readUInt32BE(4) !== SIMEROFS_VERSION) {
      throw new ErofsError('unsupported simulated image version', { code: 'BAD_VERSION' });
    }

    this.pageSize = header.readUInt32BE(8);
    this.clusterSize = header.readUInt32BE(12);
    this.metadataLength = header.readUInt32BE(16);
    this.metadataEnd = HEADER_SIZE + this.metadataLength;
    if (this.metadataEnd > this.source.length) {
      throw new ErofsError('truncated image: metadata region missing', { code: 'BAD_METADATA' });
    }

    const metadata = decodeMetadata(this.source.readAt(HEADER_SIZE, this.metadataLength));
    this.formatVersion = metadata.formatVersion ?? SIMEROFS_VERSION;
    this.clusterFormatVersion = metadata.clusterFormatVersion ?? CLUSTER_FORMAT_VERSION;
    this.imageUuid = metadata.imageUuid ?? null;
    this.pagesPerCluster = metadata.pagesPerCluster ?? PAGES_PER_CLUSTER;
    this.entries = metadata.entries;
    this.blobTable = metadata.blobs;
    this.files = metadata.files;
    this.blobRegionLength = this.source.length - this.metadataEnd;
    this.blobOffsets = this.#computeBlobOffsets();
    if (this.source instanceof BufferSource) {
      this.blobRegion = this.source.buffer.subarray(this.metadataEnd);
    } else {
      this.blobRegion = null;
    }
  }

  static load(buffer) {
    return new SimulatedImage(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
  }

  #computeBlobOffsets() {
    if (!Array.isArray(this.blobTable) || this.blobTable.length !== this.entries.length) {
      throw new ErofsError('blob table does not match the compression index', {
        code: 'BAD_BLOB_TABLE',
      });
    }
    const offsets = [];
    let offset = 0;
    for (const blob of this.blobTable) {
      offsets.push(offset);
      if (!blob || !Number.isInteger(blob.length) || blob.length <= 0) {
        throw new CorruptIndexError('blob table contains a bad blob length', {
          code: 'BAD_BLOB_LENGTH',
        });
      }
      offset += blob.length;
    }
    if (offset !== this.blobRegionLength) {
      throw new ErofsError('blob region length does not match the compression index', {
        code: 'BLOB_REGION_MISMATCH',
      });
    }
    return offsets;
  }

  #readBlob(start, end) {
    return this.source.readAt(this.metadataEnd + start, end - start);
  }

  /** 读取并完整校验 cluster 索引条目；结果按索引缓存（镜像对 reader 不可变）。 */
  getClusterEntry(clusterIndex) {
    if (!Number.isInteger(clusterIndex) || clusterIndex < 0) {
      throw new CorruptIndexError(`invalid cluster index: ${clusterIndex}`, {
        code: 'BAD_CLUSTER_INDEX',
      });
    }
    const cached = this.#entryCache.get(clusterIndex);
    if (cached) {
      return cached;
    }
    if (clusterIndex >= this.entries.length) {
      throw new CorruptIndexError(
        `cluster index ${clusterIndex} is beyond the compression index (${this.entries.length} entries)`,
        { code: 'CLUSTER_INDEX_OUT_OF_RANGE' },
      );
    }

    const entry = this.entries[clusterIndex];
    if (!entry || typeof entry !== 'object') {
      throw new CorruptIndexError(`index entry ${clusterIndex} is missing`, {
        code: 'MISSING_INDEX_ENTRY',
      });
    }

    const { algorithm, uncompressedSize, checksum, sharedCount } = entry;
    const clusterVersion = Number.isInteger(entry.clusterVersion)
      ? entry.clusterVersion
      : CLUSTER_FORMAT_VERSION;
    const blobChecksum = typeof entry.blobChecksum === 'string' ? entry.blobChecksum : null;

    if (typeof algorithm !== 'string' || !ALGORITHMS.has(algorithm)) {
      throw new CorruptIndexError(`index entry ${clusterIndex} has a bad algorithm`, {
        code: 'BAD_INDEX_ALGORITHM',
      });
    }
    if (!Number.isInteger(uncompressedSize) || uncompressedSize <= 0 || uncompressedSize > CLUSTER_SIZE) {
      throw new CorruptIndexError(`index entry ${clusterIndex} has a bad uncompressed size`, {
        code: 'BAD_INDEX_SIZE',
      });
    }
    if (typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum)) {
      throw new CorruptIndexError(`index entry ${clusterIndex} has a bad checksum`, {
        code: 'BAD_INDEX_CHECKSUM',
      });
    }
    if (blobChecksum !== null && !/^[0-9a-f]{64}$/.test(blobChecksum)) {
      throw new CorruptIndexError(`index entry ${clusterIndex} has a bad blob checksum`, {
        code: 'BAD_BLOB_CHECKSUM',
      });
    }
    if (clusterVersion !== this.clusterFormatVersion) {
      throw new VersionMismatchError(
        `cluster ${clusterIndex} format version ${clusterVersion} does not match image version ${this.clusterFormatVersion}`,
        { code: 'CLUSTER_VERSION_MISMATCH' },
      );
    }
    if (!Number.isInteger(sharedCount) || sharedCount < 0) {
      throw new CorruptIndexError(`index entry ${clusterIndex} has a bad shared count`, {
        code: 'BAD_SHARED_COUNT',
      });
    }

    const start = this.blobOffsets[clusterIndex];
    const length = this.blobTable[clusterIndex].length;
    const end = start + length;
    if (start >= end || end > this.blobRegionLength) {
      throw new CorruptIndexError(`index entry ${clusterIndex} points outside the blob region`, {
        code: 'BLOB_OFFSET_OUT_OF_RANGE',
      });
    }

    const resolved = {
      clusterIndex,
      algorithm,
      uncompressedSize,
      checksum,
      blobChecksum,
      clusterVersion,
      sharedCount,
      blobOffset: this.metadataEnd + start,
      blob: this.#readBlob(start, end),
    };
    this.#entryCache.set(clusterIndex, resolved);
    return resolved;
  }

  getFile(name) {
    const file = this.files.find((candidate) => candidate.name === name);
    if (!file) {
      throw new ErofsError(`file not found in simulated image: ${name}`, { code: 'NO_SUCH_FILE' });
    }
    return file;
  }
}

/** 替换元数据区域并同步更新头部长度，用于注入结构性元数据损坏。 */
export function patchImageMetadata(imageBuffer, mutate) {
  const source = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer);
  const metadataLength = source.readUInt32BE(16);
  const metadataStart = HEADER_SIZE;
  const metadataEnd = metadataStart + metadataLength;
  const metadata = decodeMetadata(source.subarray(metadataStart, metadataEnd));
  mutate(metadata);
  const replacement = Buffer.from(JSON.stringify(metadata), 'utf8');
  const result = Buffer.alloc(HEADER_SIZE + replacement.length + (source.length - metadataEnd));
  source.copy(result, 0, 0, HEADER_SIZE);
  replacement.copy(result, HEADER_SIZE);
  source.copy(result, HEADER_SIZE + replacement.length, metadataEnd);
  result.writeUInt32BE(replacement.length, 16);
  return result;
}

/** 翻转某个压缩 blob 中的一个字节（默认 blob 首字节），模拟压缩数据位腐烂。 */
export function flipBlobByte(imageBuffer, blobIndex, byteOffsetInBlob = 0) {
  const image = SimulatedImage.load(imageBuffer);
  const metadataLength = imageBuffer.readUInt32BE(16);
  const start = HEADER_SIZE + metadataLength + image.blobOffsets[blobIndex] + byteOffsetInBlob;
  if (start < 0 || start >= imageBuffer.length) {
    throw new ErofsError('flip offset outside image', { code: 'BAD_FLIP_OFFSET' });
  }
  imageBuffer[start] ^= 0xff;
  return imageBuffer;
}
