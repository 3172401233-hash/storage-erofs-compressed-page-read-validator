import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deterministicBuffer, mulberry32 } from './random.js';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findTool(name) {
  const envKey = name === 'mkfs.erofs' ? 'EROFS_MKFS' : 'EROFS_FSCK';
  if (process.env[envKey] && existsSync(process.env[envKey])) {
    return { path: process.env[envKey], libDir: null, source: 'env' };
  }
  const vendorBin = join(PROJECT_ROOT, 'vendor', 'erofs-utils', 'bin', name);
  if (existsSync(vendorBin)) {
    return {
      path: vendorBin,
      libDir: join(PROJECT_ROOT, 'vendor', 'erofs-utils', 'lib'),
      source: 'vendor',
    };
  }
  const scratchBin = join('/tmp', 'erofs-tools', 'root', 'usr', 'bin', name);
  if (existsSync(scratchBin)) {
    return {
      path: scratchBin,
      libDir: join('/tmp', 'erofs-tools', 'root', 'usr', 'lib', 'x86_64-linux-gnu'),
      source: 'scratch',
    };
  }
  const system = spawnSync('which', [name], { encoding: 'utf8' });
  const found = system.status === 0 ? system.stdout.trim().split('\n')[0] : '';
  if (found && existsSync(found)) {
    return { path: found, libDir: null, source: 'system' };
  }
  return null;
}

function runTool(tool, args, { extraEnv = {} } = {}) {
  const env = { ...process.env, ...extraEnv };
  if (tool.libDir) {
    env.LD_LIBRARY_PATH = `${tool.libDir}${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ''}`;
  }
  return spawnSync(tool.path, args, { encoding: 'utf8', env, timeout: 60_000 });
}

function fileEqual(a, b) {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * 用真实 erofs-utils 制作/校验真实 EROFS 镜像的交叉验证探针：
 * 1. mkfs.erofs 生成带 lz4 压缩的真实镜像；
 * 2. fsck.erofs --extract 深度编码检查并解包，内容与源文件逐字节一致；
 * 3. 破坏超级块魔数后 fsck 必须以非零退出识别。
 * 工具缺失时返回 available:false，验收记为 SKIP 而非失败。
 */
export function runRealErofsProbe(workDirectory) {
  const mkfs = findTool('mkfs.erofs');
  const fsck = findTool('fsck.erofs');
  if (!mkfs || !fsck) {
    return { available: false, reason: 'erofs-utils not found (mkfs.erofs/fsck.erofs)' };
  }

  mkdirSync(workDirectory, { recursive: true });
  const tree = join(workDirectory, 'tree');
  const cleanExtract = join(workDirectory, 'extract-clean');
  const badExtract = join(workDirectory, 'extract-bad');
  mkdirSync(tree, { recursive: true });

  const random = mulberry32(72421);
  const randomContent = deterministicBuffer(1024 * 1024, random);
  writeFileSync(join(tree, 'random.bin'), randomContent);
  const textContent = Buffer.from('EROFS real-image cross-check fixture\n'.repeat(4000), 'utf8');
  writeFileSync(join(tree, 'text.txt'), textContent);

  const cleanImage = join(workDirectory, 'real.img');
  const mkfsResult = runTool(mkfs, ['-z', 'lz4', cleanImage, tree]);
  if (mkfsResult.status !== 0 || !existsSync(cleanImage)) {
    return {
      available: true,
      toolSource: mkfs.source,
      ok: false,
      stage: 'mkfs',
      error: (mkfsResult.stderr || mkfsResult.stdout || 'mkfs failed').slice(-800),
    };
  }

  const fsckClean = runTool(fsck, [`--extract=${cleanExtract}`, cleanImage]);
  const cleanRandomOk = fileEqual(join(tree, 'random.bin'), join(cleanExtract, 'random.bin'));
  const cleanTextOk = fileEqual(join(tree, 'text.txt'), join(cleanExtract, 'text.txt'));

  const badImage = join(workDirectory, 'real-sb-corrupt.img');
  const imageBytes = readFileSync(cleanImage);
  imageBytes[1024] ^= 0xff; // EROFS 超级块魔数位于偏移 1024
  writeFileSync(badImage, imageBytes);
  const fsckBad = runTool(fsck, [`--extract=${badExtract}`, badImage]);
  const sbCorruptDetected = fsckBad.status !== 0;

  const versionResult = runTool(fsck, ['--version']);
  return {
    available: true,
    ok: fsckClean.status === 0 && cleanRandomOk && cleanTextOk && sbCorruptDetected,
    toolSource: mkfs.source,
    toolVersion: (versionResult.stdout || '').trim().split('\n')[0] ?? '',
    imageBytes: readFileSync(cleanImage).length,
    cleanFsckExit: fsckClean.status,
    cleanExtractMatchesOracle: cleanRandomOk && cleanTextOk,
    superblockCorruptionDetected: sbCorruptDetected,
    badFsckExit: fsckBad.status,
    badFsckOutputTail: (fsckBad.stderr || fsckBad.stdout || '').trim().split('\n').slice(-4).join(' | ').slice(0, 400),
  };
}

export function cleanupProbeDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
}
