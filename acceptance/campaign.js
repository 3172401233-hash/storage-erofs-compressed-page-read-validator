import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runAcceptance } from '../lib/index.js';

test('quick 验收战役全绿：正确性/一致性/有界缓存/吞吐 0.8/定位 3s/切片/真实工具', () => {
  const report = runAcceptance({ preset: 'quick', logger: () => {} });
  const failures = report.checks.filter((check) => check.status === 'FAIL');
  assert.equal(
    report.overall,
    'PASS',
    `acceptance failures: ${JSON.stringify(failures.map((f) => ({ name: f.name, error: f.error })), null, 2)}`,
  );
  const throughput = report.checks.find((check) => check.name.includes('throughput'));
  assert.ok(throughput && throughput.status === 'PASS');
  assert.ok(throughput.ratio >= 0.8, `throughput ratio ${throughput.ratio}`);
  const localization = report.checks.find((check) => check.name.includes('localization'));
  assert.ok(localization && localization.maxDurationMs <= 3000);
  const realProbe = report.checks.find((check) => check.name === 'real-erofs-toolchain-cross-check');
  assert.ok(realProbe && realProbe.status === 'PASS', 'vendored/system erofs-utils probe should pass in this environment');
});
