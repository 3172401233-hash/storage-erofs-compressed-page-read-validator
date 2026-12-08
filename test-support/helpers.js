import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildImage, CLUSTER_SIZE, PAGE_SIZE, serializeImage } from '../lib/index.js';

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

export function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'erofs-validator-'));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    cachePath: (name = 'cache.json') => join(dir, name),
  };
}

export function makeImage(files, options = {}) {
  const image = buildImage(files, options);
  return { image, buffer: serializeImage(image) };
}

export function deterministicFile(name, totalClusters, random, { zeroTail = 0 } = {}) {
  const data = Buffer.alloc(totalClusters * CLUSTER_SIZE - zeroTail);
  for (let index = 0; index < data.length; index += 1) {
    data[index] = Math.floor(random() * 256);
  }
  return { name, data };
}

export function pageOf(data, pageIndex) {
  return data.subarray(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE);
}

export function collectEvents(reader) {
  const events = [];
  for (const name of [
    'read:start',
    'cache:hit',
    'cache:miss',
    'cache:reject',
    'decompress:complete',
    'read:complete',
    'file:read',
  ]) {
    reader.on(name, (detail) => events.push({ name, detail }));
  }
  return events;
}

export function eventNames(events) {
  return events.map((event) => event.name);
}
