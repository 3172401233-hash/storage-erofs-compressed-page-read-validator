import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { CacheSnapshotError } from './errors.js';

const SNAPSHOT_VERSION = 1;

export const DEFAULT_MAX_ENTRIES = 4096;
export const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

let lruClock = 0;

/**
 * 有界 LRU 解压缓存。
 *
 * 键为 `imageId:clusterIndex:checksum`，并在记录里保存完整元数据指纹
 * （算法/长度/cluster 版本/blob 校验和）。元数据或镜像身份任何变化都会使
 * 旧记录无法命中。缓存同时受条目数与字节数上限约束，读取次数再多也不会
 * 无限增长；快照只序列化当前保留的条目，因此落盘缓存同样有界。
 *
 * 内存中的记录直接持有解码后的 Buffer（命中时零 base64 开销）；从磁盘
 * 恢复的记录标记为不可信（trusted=false），首次命中时重新校验内容哈希。
 */
export class DecompressionCache {
  constructor(options = {}) {
    this.maxEntries = positiveInteger(options.maxEntries, DEFAULT_MAX_ENTRIES);
    this.maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES);
    this.entries = new Map();
    this.totalBytes = 0;
    this.stats = { hits: 0, misses: 0, puts: 0, rejects: 0, evictions: 0 };
  }

  static keyFor(imageId, clusterIndex, checksum) {
    return `${imageId}:${clusterIndex}:${checksum}`;
  }

  put(imageId, clusterIndex, entry, data, { trusted = true } = {}) {
    const key = DecompressionCache.keyFor(imageId, clusterIndex, entry.checksum);
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
    }
    const record = {
      v: SNAPSHOT_VERSION,
      imageId,
      clusterIndex,
      checksum: entry.checksum,
      algorithm: entry.algorithm,
      uncompressedSize: entry.uncompressedSize,
      clusterVersion: entry.clusterVersion ?? 1,
      blobChecksum: entry.blobChecksum ?? null,
      data: buffer,
      bytes: buffer.length,
      trusted,
      lastUsed: ++lruClock,
    };
    this.entries.set(key, record);
    this.totalBytes += record.bytes;
    this.stats.puts += 1;
    this.#enforceBounds();
    return record;
  }

  /** 命中返回缓存记录（含 Buffer data）；未命中返回 null。 */
  get(imageId, clusterIndex, entry) {
    const key = DecompressionCache.keyFor(imageId, clusterIndex, entry.checksum);
    return this.getKey(key);
  }

  /** 调用方已持有键时的热路径入口，避免重复拼接键。 */
  getKey(key) {
    const record = this.entries.get(key);
    if (!record) {
      this.stats.misses += 1;
      return null;
    }
    record.lastUsed = ++lruClock;
    this.stats.hits += 1;
    return record;
  }

  deleteKey(key) {
    const record = this.entries.get(key);
    if (record) {
      this.totalBytes -= record.bytes;
      this.entries.delete(key);
      return true;
    }
    return false;
  }

  deleteEntry(imageId, clusterIndex, checksum) {
    return this.deleteKey(DecompressionCache.keyFor(imageId, clusterIndex, checksum));
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size() {
    return this.entries.size;
  }

  get byteSize() {
    return this.totalBytes;
  }

  snapshot(path) {
    const payload = {
      v: SNAPSHOT_VERSION,
      savedAt: new Date().toISOString(),
      limits: { maxEntries: this.maxEntries, maxBytes: this.maxBytes },
      entries: {},
    };
    for (const [key, record] of this.entries) {
      payload.entries[key] = {
        v: record.v,
        imageId: record.imageId,
        clusterIndex: record.clusterIndex,
        checksum: record.checksum,
        algorithm: record.algorithm,
        uncompressedSize: record.uncompressedSize,
        clusterVersion: record.clusterVersion,
        blobChecksum: record.blobChecksum,
        data: record.data.toString('base64'),
      };
    }
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${process.pid}-${++lruClock}`;
    writeFileSync(temporary, `${JSON.stringify(payload)}\n`, 'utf8');
    renameSync(temporary, path);
  }

  /**
   * 从磁盘恢复缓存。文件不存在返回空缓存；JSON 损坏或版本不符抛出
   * CacheSnapshotError，绝不静默使用半截快照。恢复后同样执行 LRU 上限收敛。
   */
  static restore(path, options = {}) {
    const cache = new DecompressionCache(options);
    if (!existsSync(path)) {
      return cache;
    }
    let payload;
    try {
      payload = JSON.parse(readFileSync(path, 'utf8'));
    } catch (cause) {
      throw new CacheSnapshotError(`cache snapshot is not valid JSON: ${path}`, {
        code: 'BAD_SNAPSHOT',
        cause,
      });
    }
    if (!payload || payload.v !== SNAPSHOT_VERSION || typeof payload.entries !== 'object' || payload.entries === null) {
      throw new CacheSnapshotError(`unsupported cache snapshot format: ${path}`, {
        code: 'BAD_SNAPSHOT_VERSION',
      });
    }
    for (const [key, raw] of Object.entries(payload.entries)) {
      if (!raw || typeof raw !== 'object' || typeof raw.data !== 'string') {
        continue;
      }
      const data = Buffer.from(raw.data, 'base64');
      const record = {
        v: SNAPSHOT_VERSION,
        imageId: raw.imageId ?? '',
        clusterIndex: Number.isInteger(raw.clusterIndex) ? raw.clusterIndex : -1,
        checksum: typeof raw.checksum === 'string' ? raw.checksum : '',
        algorithm: raw.algorithm ?? 'deflate',
        uncompressedSize: Number.isInteger(raw.uncompressedSize) ? raw.uncompressedSize : data.length,
        clusterVersion: Number.isInteger(raw.clusterVersion) ? raw.clusterVersion : 1,
        blobChecksum: typeof raw.blobChecksum === 'string' ? raw.blobChecksum : null,
        data,
        bytes: data.length,
        trusted: false,
        lastUsed: ++lruClock,
      };
      cache.entries.set(key, record);
      cache.totalBytes += record.bytes;
    }
    cache.#enforceBounds();
    return cache;
  }

  #enforceBounds() {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let oldestKey = null;
      let oldestUsed = Number.POSITIVE_INFINITY;
      for (const [key, record] of this.entries) {
        if (record.lastUsed < oldestUsed) {
          oldestUsed = record.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === null) {
        break;
      }
      this.deleteKey(oldestKey);
      this.stats.evictions += 1;
    }
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
