import zlib from 'node:zlib';

import { CompressionCorruptionError } from './errors.js';

export const ALGORITHMS = new Map([
  [
    'none',
    {
      compress: (data) => Buffer.from(data),
      decompress: (data) => Buffer.from(data),
    },
  ],
  [
    'deflate',
    {
      compress: (data) => zlib.deflateRawSync(data),
      decompress: (data) => zlib.inflateRawSync(data),
    },
  ],
  [
    'gzip',
    {
      compress: (data) => zlib.gzipSync(data),
      decompress: (data) => zlib.gunzipSync(data),
    },
  ],
  [
    'brotli',
    {
      compress: (data) => zlib.brotliCompressSync(data),
      decompress: (data) => zlib.brotliDecompressSync(data),
    },
  ],
]);

export function compress(algorithm, data) {
  const impl = ALGORITHMS.get(algorithm);
  if (!impl) {
    throw new CompressionCorruptionError(`unsupported compression algorithm: ${algorithm}`, {
      code: 'BAD_ALGORITHM',
    });
  }
  return impl.compress(data);
}

export function decompress(algorithm, data) {
  const impl = ALGORITHMS.get(algorithm);
  if (!impl) {
    throw new CompressionCorruptionError(`unsupported compression algorithm: ${algorithm}`, {
      code: 'BAD_ALGORITHM',
    });
  }
  try {
    return Buffer.from(impl.decompress(data));
  } catch (cause) {
    throw new CompressionCorruptionError(
      `compressed blob cannot be decoded with algorithm "${algorithm}"`,
      { code: 'DECOMPRESS_FAILED', cause },
    );
  }
}
