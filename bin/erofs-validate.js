#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAcceptance } from '../lib/acceptance.js';
import { runRandomReadBenchmark } from '../lib/benchmark.js';
import { scanImage } from '../lib/scan.js';
import { sliceBufferToFiles } from '../lib/slices.js';
import { FileSliceSource } from '../lib/slices.js';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, flags, positional };
}

function printReport(report) {
  for (const check of report.checks) {
    const detail = check.summary ? ` — ${check.summary}` : '';
    console.log(`[${check.status}] ${check.name}${detail}`);
    if (check.status === 'FAIL') {
      console.log(`       ${check.code ? `${check.code}: ` : ''}${check.error}`);
    }
  }
  console.log('');
  console.log(`OVERALL: ${report.overall}  (${report.counts.pass} pass, ${report.counts.fail} fail, ${report.counts.skip} skip, ${report.durationMs}ms)`);
}

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));

  if (command === 'acceptance' || command === 'accept') {
    const preset = flags.quick ? 'quick' : flags.full ? 'full' : 'standard';
    const reportPath = resolve(PROJECT_ROOT, flags.report ?? 'artifacts/acceptance-report.json');
    const report = runAcceptance({
      preset,
      keepFixtures: Boolean(flags['keep-fixtures']),
      logger: (line) => console.log(line),
    });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`\nreport: ${reportPath}`);
    printReport(report);
    process.exitCode = report.overall === 'PASS' ? 0 : 1;
    return;
  }

  if (command === 'benchmark') {
    const config = flags.quick
      ? { logicalBytes: 8 * 1024 * 1024, operations: 12_000, rounds: 2, warmupOperations: 2000 }
      : {};
    const report = runRandomReadBenchmark(config);
    console.log(JSON.stringify({
      config: report.config,
      rawBaseline: report.rawBaseline,
      uncompressedReader: report.uncompressedReader,
      compressedReader: report.compressedReader,
      ratios: report.ratios,
      sinkMatch: report.sinkMatch,
      passed: report.passed,
    }, null, 2));
    process.exitCode = report.passed ? 0 : 1;
    return;
  }

  if (command === 'scan' || command === 'locate') {
    const target = positional[0];
    if (!target) {
      console.error('usage: erofs-validate scan <image-file-or-slice-dir> [--deep] [--json]');
      process.exit(2);
    }
    const resolved = resolve(target);
    const source = statSync(resolved).isDirectory() ? new FileSliceSource(resolved) : readFileSync(resolved);
    const report = scanImage(source, { deep: Boolean(flags.deep) });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`scan ${report.ok ? 'OK' : 'CORRUPT'}: ${report.scannedClusters}/${report.totalClusters} clusters in ${report.durationMs}ms`);
      for (const finding of report.findings) {
        console.log(`  - cluster=${finding.clusterIndex ?? '-'} stage=${finding.stage} code=${finding.code} ${finding.message}`);
      }
    }
    if (source instanceof FileSliceSource) {
      source.close();
    }
    process.exitCode = report.ok ? 0 : 2;
    return;
  }

  if (command === 'slice') {
    const [imagePath, outputDir] = positional;
    if (!imagePath || !outputDir) {
      console.error('usage: erofs-validate slice <image> <output-dir> [--size <MiB>]');
      process.exit(2);
    }
    const buffer = readFileSync(resolve(imagePath));
    const sliceMiB = Number(flags.size ?? 1);
    const manifest = sliceBufferToFiles(buffer, resolve(outputDir), { sliceSize: sliceMiB * 1024 * 1024 });
    console.log(`sliced ${buffer.length} bytes into ${manifest.slices.length} files (${sliceMiB} MiB each) at ${outputDir}`);
    return;
  }

  console.log(`erofs-validate — EROFS compressed page read / cache / metadata validator

Usage:
  node bin/erofs-validate.js acceptance [--quick|--full] [--report <path>] [--keep-fixtures]
  node bin/erofs-validate.js benchmark [--quick]
  node bin/erofs-validate.js scan|locate <image-file-or-slice-dir> [--deep] [--json]
  node bin/erofs-validate.js slice <image> <output-dir> [--size <MiB>]

Commands:
  acceptance  Run the full correctness/coherence/bounds/throughput/localization/slicing campaign.
  benchmark   Compare compressed warm-cache random read throughput with the uncompressed baseline.
  scan/locate Locate corrupted or version-inconsistent clusters within the 3s SLA.
  slice       Split an image into fixed-size slice files with a manifest.
`);
  if (command) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`fatal: ${error?.stack ?? error}`);
  process.exit(1);
});
