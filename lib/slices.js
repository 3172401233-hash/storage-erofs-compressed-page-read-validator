import { closeSync, openSync, readFileSync, readSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { sha256 } from './image.js';

/**
 * 把一个镜像 Buffer 切成固定大小的切片文件并写出 manifest。
 * 这对应验收中的“真实镜像切片”：镜像以多个切片文件落盘，读取时按需跨切片组装。
 */
export function sliceBufferToFiles(buffer, directory, { sliceSize = 1024 * 1024 } = {}) {
  if (!Number.isInteger(sliceSize) || sliceSize <= 0) {
    throw new RangeError('sliceSize must be a positive integer');
  }
  mkdirSync(directory, { recursive: true });
  const slices = [];
  let index = 0;
  for (let offset = 0; offset < buffer.length; offset += sliceSize, index += 1) {
    const part = buffer.subarray(offset, Math.min(offset + sliceSize, buffer.length));
    const name = `slice-${String(index).padStart(6, '0')}.bin`;
    writeFileSync(join(directory, name), part);
    slices.push({
      index,
      name,
      offset,
      length: part.length,
      sha256: sha256(part),
    });
  }
  const manifest = {
    version: 1,
    sliceSize,
    totalLength: buffer.length,
    sha256: sha256(buffer),
    slices,
  };
  writeFileSync(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/**
 * 基于切片目录的随机访问源：`readAt(offset, length)` 跨切片拼装，
 * 只读取请求覆盖的切片字节；文件句柄按需打开并复用。
 */
export class FileSliceSource {
  constructor(directory) {
    this.directory = directory;
    this.manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    this.length = this.manifest.totalLength;
    this.sliceSize = this.manifest.sliceSize;
    this.slices = this.manifest.slices;
    this._fds = new Map();
  }

  #fd(name) {
    let fd = this._fds.get(name);
    if (fd === undefined) {
      fd = openSync(join(this.directory, name), 'r');
      this._fds.set(name, fd);
    }
    return fd;
  }

  readAt(offset, length) {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) {
      throw new RangeError('invalid slice read range');
    }
    if (offset + length > this.length) {
      throw new RangeError(`slice read [${offset}, ${offset + length}) exceeds image length ${this.length}`);
    }
    const output = Buffer.allocUnsafe(length);
    let written = 0;
    let position = offset;
    while (written < length) {
      const sliceIndex = Math.floor(position / this.sliceSize);
      const slice = this.slices[sliceIndex];
      if (!slice) {
        throw new Error(`missing slice for offset ${position}`);
      }
      const withinSlice = position - slice.offset;
      const wanted = Math.min(length - written, slice.length - withinSlice);
      const bytesRead = readSync(this.#fd(slice.name), output, written, wanted, withinSlice);
      if (bytesRead <= 0) {
        throw new Error(`short read on slice ${slice.name} at ${withinSlice}`);
      }
      written += bytesRead;
      position += bytesRead;
    }
    return output;
  }

  close() {
    for (const fd of this._fds.values()) {
      closeSync(fd);
    }
    this._fds.clear();
  }
}
