export class ErofsError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message, { cause });
    this.name = new.target.name;
    if (code) {
      this.code = code;
    }
  }
}

/** 压缩索引 / cluster 元数据结构损坏（越界、字段非法、引用悬空等）。 */
export class CorruptIndexError extends ErofsError {}

/** cluster 格式版本与镜像期望版本不一致；属于必须识别的元数据损坏。 */
export class VersionMismatchError extends CorruptIndexError {}

/** 压缩 blob 无法解码、长度不符或解压后 checksum 不匹配。 */
export class CompressionCorruptionError extends ErofsError {}

/** 持久化缓存快照本身无法解析或版本不受支持。 */
export class CacheSnapshotError extends ErofsError {}
