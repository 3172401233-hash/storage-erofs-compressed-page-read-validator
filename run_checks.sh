#!/usr/bin/env bash
# 一键自检：单元/回归测试 + 完整 SLO 验收战役（报告写入 artifacts/acceptance-report.json）。
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p artifacts

echo "== environment =="
node --version
echo "cpus=$(nproc) load=$(cut -d' ' -f1-3 /proc/loadavg)"

echo "== unit / regression tests (node --test test/*.test.js) =="
node --test test/*.test.js 2>&1 | tee artifacts/unit-tests.log

echo "== acceptance campaign (throughput 0.8, localization 3s, bounded cache, slicing, real EROFS) =="
node --expose-gc bin/erofs-validate.js acceptance "$@" 2>&1 | tee artifacts/acceptance.log

echo "== checks complete; report: artifacts/acceptance-report.json =="
