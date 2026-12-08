import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { DecompressionCache } from './cache.js';
import { verifyEntry } from './integrity.js';
import { CLUSTER_SIZE, PAGE_SIZE, SimulatedImage } from './image.js';
import { CorruptIndexError, ErofsError } from './errors.js';

export function defaultImageId(imageBuffer) {
  return createHash('sha256').update(imageBuffer).digest('hex').slice(0, 16);
}

function isRandomAccessSource(value) {
  return value && typeof value.readAt === 'function' && Number.isInteger(value.length);
}

/**
 * EROFS 压缩 cluster 读取器。
 *
 * 正确性模型（缓存只是加速层，永远不是权威）：
 * 1. 每次读取先从镜像当前压缩索引解析并完整校验条目（结构、算法、长度、
 *    checksum、cluster 版本、blob 偏移）；元数据损坏/版本不一致在此直接
 *    抛出 CorruptIndexError/VersionMismatchError，发生在任何缓存查找之前。
 * 2. 缓存键与记录指纹绑定“镜像身份 + cluster + 内容 checksum + 算法 +
 *    长度 + cluster 版本 + blob checksum”。元数据或镜像任何变化都会导致
 *    旧记录不命中或被拒绝删除，旧内容不可能被当作本次结果返回。
 * 3. 缓存命中后，每个读取器对每条记录至少做一次 backing 完整性确认
 *    （压缩 blob 哈希；从磁盘恢复的记录还要校验解码内容哈希），之后热路径
 *    只剩 Map/LRU 与一次定长拷贝，保证随机读吞吐。
 * 4. 缓存未命中/被拒绝/绕过缓存时，走同一条权威解压+双重 checksum 路径，
 *    因此“命中缓存”与“绕过缓存”对同一损坏镜像必然得到一致结果。
 * 5. 返回的都是全新 Buffer 拷贝，调用方修改返回值不会污染缓存或后续读取。
 */
export class ErofsReader extends EventEmitter {
  #verifiedRecords = new WeakSet();

  constructor(input, options = {}) {
    super();

    let source;
    let bufferIdentity = null;
    if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
      const buffer = Buffer.isBuffer(input) ? Buffer.from(input) : Buffer.from(input);
      this.imageBuffer = buffer;
      source = buffer;
      bufferIdentity = buffer;
    } else if (isRandomAccessSource(input)) {
      this.imageBuffer = options.imageBuffer ?? null;
      source = input;
    } else {
      throw new ErofsError('ErofsReader expects an image Buffer or a random-access source', {
        code: 'BAD_IMAGE_INPUT',
      });
    }

    this.image = new SimulatedImage(source);
    this.pageSize = this.image.pageSize;
    this.clusterSize = this.image.clusterSize;
    this.pagesPerCluster = this.image.pagesPerCluster;
    this.imageId = options.imageId
      ?? (bufferIdentity ? defaultImageId(bufferIdentity) : (this.image.imageUuid ?? `source-${source.length}`));
    this.verifyBacking = options.verifyBacking !== false;

    if (options.cache) {
      this.cache = options.cache;
      this.cachePath = null;
    } else if (options.cachePath) {
      this.cachePath = options.cachePath;
      this.cache = DecompressionCache.restore(options.cachePath, {
        maxEntries: options.cacheMaxEntries,
        maxBytes: options.cacheMaxBytes,
      });
    } else {
      this.cachePath = null;
      this.cache = new DecompressionCache({
        maxEntries: options.cacheMaxEntries,
        maxBytes: options.cacheMaxBytes,
      });
    }
  }

  /** 仅在有监听者时构造事件明细，避免纯基准/压测路径的对象分配。 */
  #emit(event, detailFactory) {
    if (this._events && this._events[event]) {
      this.emit(event, typeof detailFactory === 'function' ? detailFactory() : detailFactory);
    }
  }

  persistCache() {
    if (!this.cachePath) {
      throw new ErofsError('reader was created without a cachePath', { code: 'NO_CACHE_PATH' });
    }
    this.cache.snapshot(this.cachePath);
  }

  clearCache() {
    this.cache.clear();
    this.#verifiedRecords = new WeakSet();
  }

  /** 直接对一个 cluster 做完整权威校验（不解缓存），用于扫描/定位。 */
  verifyCluster(clusterIndex) {
    const entry = this.image.getClusterEntry(clusterIndex);
    const decoded = verifyEntry(entry, clusterIndex);
    return {
      clusterIndex,
      algorithm: entry.algorithm,
      uncompressedSize: entry.uncompressedSize,
      checksum: entry.checksum,
      decodedBytes: decoded.length,
    };
  }

  #fingerprintMismatch(record, entry) {
    if (record.imageId !== this.imageId) {
      return 'image identity changed';
    }
    if (record.clusterIndex !== entry.clusterIndex) {
      return 'cluster index mismatch';
    }
    if (record.checksum !== entry.checksum) {
      return 'content checksum changed';
    }
    if (record.algorithm !== entry.algorithm) {
      return 'compression algorithm changed';
    }
    if (record.uncompressedSize !== entry.uncompressedSize) {
      return 'uncompressed size changed';
    }
    if ((record.clusterVersion ?? 1) !== entry.clusterVersion) {
      return 'cluster format version changed';
    }
    if ((record.blobChecksum ?? null) !== (entry.blobChecksum ?? null)) {
      return 'compressed blob checksum changed';
    }
    if (!Buffer.isBuffer(record.data) || record.data.length !== entry.uncompressedSize) {
      return 'cached payload length mismatch';
    }
    return null;
  }

  #verifyRecordOnce(record, entry) {
    if (this.#verifiedRecords.has(record)) {
      return;
    }
    if (this.verifyBacking && entry.blobChecksum) {
      const actualBlobChecksum = createHash('sha256').update(entry.blob).digest('hex');
      if (actualBlobChecksum !== entry.blobChecksum) {
        throw new ErofsError(
          `cluster ${entry.clusterIndex}: compressed blob checksum mismatch while serving cache`,
          { code: 'BLOB_CHECKSUM_MISMATCH' },
        );
      }
    }
    if (!record.trusted) {
      const actualDataChecksum = createHash('sha256').update(record.data).digest('hex');
      if (actualDataChecksum !== entry.checksum) {
        throw new ErofsError(
          `cluster ${entry.clusterIndex}: restored cache payload failed content checksum`,
          { code: 'CACHE_DATA_CORRUPT' },
        );
      }
      record.trusted = true;
    }
    this.#verifiedRecords.add(record);
  }

  #resolveCluster(clusterIndex, pageOffset, length, { useCache = true } = {}) {
    this.#emit('read:start', () => ({ clusterIndex, pageOffset, length }));

    // 权威元数据先行：结构性损坏 / 版本不一致在这里抛出，缓存无法掩盖。
    const entry = this.image.getClusterEntry(clusterIndex);
    const key = DecompressionCache.keyFor(this.imageId, clusterIndex, entry.checksum);

    let record = useCache ? this.cache.getKey(key) : null;

    if (record) {
      const mismatch = this.#fingerprintMismatch(record, entry);
      if (mismatch) {
        this.cache.stats.rejects += 1;
        this.cache.deleteKey(key);
        this.#emit('cache:reject', () => ({ clusterIndex, reason: mismatch }));
        record = null;
      } else {
        try {
          this.#verifyRecordOnce(record, entry);
        } catch (cause) {
          this.cache.stats.rejects += 1;
          this.cache.deleteKey(key);
          this.#emit('cache:reject', () => ({
            clusterIndex,
            reason: cause.code ?? 'INTEGRITY_CHECK_FAILED',
            message: cause.message,
          }));
          record = null;
        }
      }

      if (record) {
        this.#emit('cache:hit', () => ({
          clusterIndex,
          algorithm: entry.algorithm,
          checksum: entry.checksum,
          sharedCount: entry.sharedCount,
        }));
        return record.data;
      }
    } else if (useCache) {
      this.#emit('cache:miss', () => ({ clusterIndex, algorithm: entry.algorithm }));
    } else {
      this.#emit('cache:bypass', () => ({ clusterIndex, algorithm: entry.algorithm }));
    }

    const decoded = verifyEntry(entry, clusterIndex);
    const stored = this.cache.put(this.imageId, clusterIndex, entry, decoded, { trusted: true });
    this.#verifiedRecords.add(stored);
    this.#emit('decompress:complete', () => ({
      clusterIndex,
      algorithm: entry.algorithm,
      checksum: entry.checksum,
      bytes: decoded.length,
    }));
    return decoded;
  }

  /**
   * 读取单个 cluster 内的字节（可跨页）。
   * pageOffset 以页为单位，length 以字节为单位；缺省读取整页。
   * 传 `{ cache: false }` 可强制走绕过缓存的权威解压路径（用于一致性对照）。
   */
  readClusterPage(clusterIndex, pageOffset, length = PAGE_SIZE, options = {}) {
    if (!Number.isInteger(pageOffset) || pageOffset < 0) {
      throw new CorruptIndexError(`invalid page offset: ${pageOffset}`, { code: 'BAD_PAGE_OFFSET' });
    }
    if (pageOffset >= this.pagesPerCluster) {
      throw new CorruptIndexError(
        `page offset ${pageOffset} exceeds pages per cluster (${this.pagesPerCluster})`,
        { code: 'PAGE_OFFSET_OUT_OF_RANGE' },
      );
    }
    if (!Number.isInteger(length) || length <= 0) {
      throw new CorruptIndexError(`invalid read length: ${length}`, { code: 'BAD_LENGTH' });
    }
    const byteOffset = pageOffset * this.pageSize;
    if (byteOffset > this.clusterSize) {
      throw new CorruptIndexError('page offset lands outside the cluster', {
        code: 'PAGE_OFFSET_OUT_OF_RANGE',
      });
    }
    const safeLength = Math.min(length, this.clusterSize - byteOffset);
    const clusterData = this.#resolveCluster(clusterIndex, pageOffset, safeLength, {
      useCache: options.cache !== false,
    });
    const result = Buffer.from(clusterData.subarray(byteOffset, byteOffset + safeLength));
    this.#emit('read:complete', () => ({
      clusterIndex,
      pageOffset,
      length: safeLength,
      truncated: safeLength < length,
    }));
    return result;
  }

  /** 读取整个 cluster 的独立拷贝。 */
  readCluster(clusterIndex, options = {}) {
    const clusterData = this.#resolveCluster(clusterIndex, 0, this.clusterSize, {
      useCache: options.cache !== false,
    });
    return Buffer.from(clusterData.subarray(0, this.clusterSize));
  }

  /**
   * pread 风格读取：把指定页字节直接拷贝进调用方提供的 target 缓冲，
   * 返回写入字节数。热路径不分配结果缓冲，适合高并发随机 I/O 吞吐测量；
   * 与 `readClusterPage` 走同一条权威解析/缓存路径。
   */
  readClusterPageInto(clusterIndex, pageOffset, target, targetOffset = 0, length = PAGE_SIZE, options = {}) {
    if (!Number.isInteger(pageOffset) || pageOffset < 0) {
      throw new CorruptIndexError(`invalid page offset: ${pageOffset}`, { code: 'BAD_PAGE_OFFSET' });
    }
    if (pageOffset >= this.pagesPerCluster) {
      throw new CorruptIndexError(
        `page offset ${pageOffset} exceeds pages per cluster (${this.pagesPerCluster})`,
        { code: 'PAGE_OFFSET_OUT_OF_RANGE' },
      );
    }
    if (!Number.isInteger(length) || length <= 0) {
      throw new CorruptIndexError(`invalid read length: ${length}`, { code: 'BAD_LENGTH' });
    }
    if (!Buffer.isBuffer(target) && !(target instanceof Uint8Array)) {
      throw new ErofsError('target must be a Buffer/Uint8Array', { code: 'BAD_TARGET_BUFFER' });
    }
    if (!Number.isInteger(targetOffset) || targetOffset < 0) {
      throw new ErofsError(`invalid target offset: ${targetOffset}`, { code: 'BAD_TARGET_OFFSET' });
    }
    const byteOffset = pageOffset * this.pageSize;
    const safeLength = Math.min(length, this.clusterSize - byteOffset);
    if (targetOffset + safeLength > target.length) {
      throw new ErofsError(
        `target buffer too small: need ${targetOffset + safeLength} bytes, have ${target.length}`,
        { code: 'TARGET_TOO_SMALL' },
      );
    }
    const clusterData = this.#resolveCluster(clusterIndex, pageOffset, safeLength, {
      useCache: options.cache !== false,
    });
    clusterData.copy(target, targetOffset, byteOffset, byteOffset + safeLength);
    this.#emit('read:complete', () => ({
      clusterIndex,
      pageOffset,
      length: safeLength,
      into: true,
    }));
    return safeLength;
  }

  /** 按文件逻辑偏移读取，自动处理跨页与跨 cluster 请求。 */
  readFile(name, offset = 0, length, options = {}) {
    const file = this.image.getFile(name);
    if (!Number.isInteger(offset) || offset < 0 || offset > file.size) {
      throw new CorruptIndexError(`invalid file offset: ${offset}`, { code: 'BAD_FILE_OFFSET' });
    }
    const wanted = length ?? file.size - offset;
    if (!Number.isInteger(wanted) || wanted < 0) {
      throw new CorruptIndexError(`invalid read length: ${wanted}`, { code: 'BAD_LENGTH' });
    }
    const safeLength = Math.min(wanted, file.size - offset);
    const chunks = [];
    let remaining = safeLength;
    let position = offset;

    while (remaining > 0) {
      const clusterIndexInFile = Math.floor(position / this.clusterSize);
      if (clusterIndexInFile >= file.clusters.length) {
        throw new CorruptIndexError(
          `file "${name}" references missing cluster ${clusterIndexInFile}`,
          { code: 'FILE_CLUSTER_OUT_OF_RANGE' },
        );
      }
      const clusterIndex = file.clusters[clusterIndexInFile];
      const inside = position % this.clusterSize;
      const take = Math.min(remaining, this.clusterSize - inside);
      const clusterData = this.#resolveCluster(
        clusterIndex,
        Math.floor(inside / this.pageSize),
        take,
        { useCache: options.cache !== false },
      );
      chunks.push(Buffer.from(clusterData.subarray(inside, inside + take)));
      position += take;
      remaining -= take;
    }

    const result = Buffer.concat(chunks);
    this.#emit('file:read', () => ({ name, offset, length: result.length, truncated: result.length < wanted }));
    return result;
  }
}

export { CLUSTER_SIZE, PAGE_SIZE };
