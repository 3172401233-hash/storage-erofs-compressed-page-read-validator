/** 确定性伪随机数（mulberry32），保证验收与基准可复现。 */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** 生成 length 字节的确定性随机缓冲；可传入已有 rng 或种子。 */
export function deterministicBuffer(length, seedOrRandom = 20261209) {
  const random = typeof seedOrRandom === 'function' ? seedOrRandom : mulberry32(seedOrRandom);
  const buffer = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    buffer[index] = Math.floor(random() * 256);
  }
  return buffer;
}
