# storage-erofs-compressed-page-read-validator

EROFS 压缩页随机读、有界解压缓存与压缩元数据/版本损坏识别的离线验证器。

本项目针对三类线上现象给出可执行的修复与验收：

1. 同一个 EROFS 文件连续随机读时，第二次偶尔返回旧页（缓存键/生命周期缺陷、
   返回缓冲与缓存别名）。
2. 压缩元数据损坏后，“命中缓存”和“绕过缓存”的结果不一致（缓存绕过了权威
   校验，旧解码内容被直接回放）。
3. 任何损坏或版本不一致的 cluster 都必须被定位并拒绝，旧内容不能被当作有效数据。

同时把题目给出的量化验收全部落成可重复执行的检查：随机读吞吐 ≥ 未压缩基线
的 80%、缓存不随读取次数无限增长、单次损坏定位 ≤ 3 秒，并配合镜像切片、
缓存清理和随机 I/O 压力。环境中可用真实 `erofs-utils` 时，验收还会用
`mkfs.erofs`/`fsck.erofs` 制作并校验真实压缩 EROFS 镜像做交叉验证。

运行环境：Node.js ≥ 24（开发与验收使用 v24.16.0，Linux x64），**零第三方
依赖**，全部使用 `node:zlib`/`node:crypto`/`node:fs` 等内置模块。

## 一键运行

```bash
npm test                 # 43 个 node:test 单元/回归测试（约 1 秒）
npm run acceptance       # 完整 SLO 验收战役，写 artifacts/acceptance-report.json
npm run acceptance:quick # 缩小规模的快速验收（约 2–5 秒）
bash run_checks.sh       # 先 npm test，再带 --expose-gc 跑完整验收，日志落 artifacts/

# CLI
node bin/erofs-validate.js scan <image-file-or-slice-dir> [--deep] [--json]
node bin/erofs-validate.js benchmark [--quick]
node bin/erofs-validate.js slice <image> <out-dir> [--size <MiB>]
```

`scan` 退出码：`0` 全部健康；`2` 发现损坏/版本不一致；`1` 用法或致命错误。

## 需求 → 实现 → 验收映射

| 题目要求 | 根因/机制 | 代码位置 | 自动验收 |
| --- | --- | --- | --- |
| 第二次随机读偶尔返回旧页 | 缓存键绑定镜像身份+cluster+内容 checksum；每次返回全新 `Buffer` 拷贝，杜绝调用方/缓存别名；重复序列多轮逐页比对权威源 | `lib/reader.js`、`lib/cache.js` | `test/random-read.test.js`、`test/coherence.test.js`、验收 `random-read-oracle-and-stale-regression`（12060 次读） |
| 元数据损坏后命中/绕过结果不一致 | 每次读取先解析并校验当前索引（结构、算法、长度、checksum、cluster 版本、blob 偏移），缓存只是加速层；命中与绕过走同一条权威解压+双重校验路径 | `lib/reader.js#resolveCluster`、`lib/integrity.js` | 验收 `cache-bypass-coherence-after-corruption`（9 个场景，含 blob 位腐烂、checksum/算法/长度/版本篡改、悬空引用、快照污染自愈） |
| 损坏或版本不一致 cluster 必须识别 | 索引条目带 `clusterVersion` 与 `blobChecksum`；版本不符抛 `VersionMismatchError`（`CorruptIndexError` 子类）；扫描器覆盖元数据/版本/blob 哈希/解压/checksum/文件引用 | `lib/image.js`、`lib/scan.js`、`lib/errors.js` | `test/scan-localization.test.js`、`test/coherence.test.js`、验收 `single-corruption-localization-under-3s` |
| 随机读吞吐 ≥ 未压缩基线 80% | 热路径只做 Map/LRU 查找 + 定长拷贝；每条记录每个读取器只做一次 backing 确认，之后无哈希；事件明细无监听者时不分配；支持 `readClusterPageInto` 复用缓冲的 pread 式读法 | `lib/reader.js`、`lib/cache.js`、`lib/benchmark.js` | 验收 `random-read-throughput-80pct-of-uncompressed-baseline`（100k 随机页 × 5 轮，同栈未压缩 reader 为基线，阈值 0.8） |
| 缓存不随读取次数无限增长 | LRU 同时受 `maxEntries`（默认 4096，验收设 96）与 `maxBytes`（默认 128MiB）约束；快照只序列化当前条目，恢复时再次收敛 | `lib/cache.js` | `test/cache-bounds.test.js`、验收 `cache-bounded-not-linear-with-reads`（512 cluster × 3 轮 + 恢复后 1024 次读，条目始终 ≤ 96） |
| 单次损坏定位 ≤ 3 秒 | 快速扫描只做结构/版本校验 + 原生 SHA-256 blob 哈希（O(镜像字节)），逐 cluster 给出精确索引；deep 模式额外解压校验 | `lib/scan.js` | 验收实测 4096 cluster（64MiB）最大定位 **67ms**（限 3000ms）；切片损坏定位 15ms |
| 真实镜像切片、缓存清理、随机 I/O 压力 | 镜像可切成固定大小切片文件 + manifest，`FileSliceSource` 跨切片 `readAt`；验收在 50 个 256KiB 切片上跑 9000 次随机读，删除/恢复缓存后继续压测，并翻转切片字节定位 | `lib/slices.js`、`lib/acceptance.js` | 验收 `sliced-image-cache-clear-random-io-stress`、`test/slices.test.js` |
| 真实 EROFS 镜像交叉验证 | 自动发现系统 `mkfs.erofs`/`fsck.erofs` 或 `vendor/erofs-utils`（已随仓库附带 1.9 二进制与 `libdeflate.so.0`）；制作 `lz4` 真实镜像，`fsck --extract` 解包与源逐字节一致，破坏超级块魔数后被拒绝 | `lib/realimage.js`、`vendor/erofs-utils/` | 验收 `real-erofs-toolchain-cross-check`（本机 PASS，工具来源 `vendor`）；工具缺失时该检查记 SKIP 而非失败 |

## 最近一次完整自检结果

`bash run_checks.sh`（Node v24.16.0 / Linux x64 / 16 核 AMD Ryzen 7 6800H，
主机同时运行其他评测任务；以下数字来自最终一次运行的
`artifacts/acceptance-report.json`，日志见 `artifacts/unit-tests.log`、
`artifacts/acceptance.log`）：

- 单元/回归测试：**43/43 通过**。
- 验收战役：**OVERALL PASS（7/7 检查，0 失败，0 跳过）**，总耗时约 17.8s。
- 吞吐：压缩暖缓存中位 **633.21 MiB/s**，同栈未压缩基线 **598.08 MiB/s**，
  比值 **1.0587**（阈值 0.8；多次标准配置运行比值约 0.86–1.13，受共享主机
  负载与 GC 影响，压缩/未压缩走同一热路径所以比值围绕 1 波动）。报告同时
  给出对比裸 `Buffer` 切片拷贝天花板的参考比值（本次 0.5496）：裸拷贝不含
  任何索引/缓存/校验开销，而 SLO 的“未压缩基线”按存储惯例指同一读取栈
  读取 `algorithm: 'none'` 未压缩镜像，两者代码路径与分配语义完全一致。
- 有界缓存：上限 96 条目时最大观测 96、字节占用稳定 1,572,864B（=96×16KiB），
  快照条目 96→恢复重读后仍 96，LRU 淘汰 2253 次；进程 heapUsed 约 10.7MiB、
  RSS 约 178MiB（含 64MiB 级镜像与基准缓冲）。
- 损坏定位：4096 个 cluster（64MiB）上 4 次注入（首/中/尾 blob + 版本字段）
  最大 **64.7ms**；deep 全量解压+内容校验扫描 338.6ms；SLA 阈值 3000ms，
  余量约 46 倍。
- 切片压测：12MiB 镜像切成 50 个 256KiB 切片，9000 次随机逻辑读全部与
  权威源一致；缓存删除重建、快照恢复命中（59 次命中采样）均正确；切片内
  cluster 10 损坏 **18.8ms** 定位并隔离，其余 cluster 正常。
- 真实 EROFS：vendored `fsck.erofs (erofs-utils) 1.9` 制作的 1,056,768B
  lz4 真实镜像经 `fsck.erofs --extract` 解包与源文件逐字节一致，超级块
  魔数损坏后 `fsck` 退出码 1。

## 镜像格式（自包含、可切片、可注入损坏）

`lib/image.js` 定义的模拟 EROFS 风格二进制布局：

```
[ 20B 头部 ][ JSON 压缩索引元数据 ][ 压缩 blob 区（按条目顺序拼接） ]
```

头部：魔数 `0x53494d45`('SIME')、格式版本 1、`pageSize=4096`、
`clusterSize=16384`（4 页/cluster）、元数据长度（大端 UInt32）。
元数据每条索引包含：`algorithm`（`none`/`deflate`/`gzip`/`brotli`）、
`uncompressedSize`、解压内容 SHA-256 `checksum`、压缩 blob SHA-256
`blobChecksum`、`clusterVersion`、`sharedCount`；文件表记录逻辑大小与
cluster → 全局索引的引用（相同内容 cluster 共享同一 blob，模拟 EROFS
共享/pcluster 去重）。

这是**带强校验的确定性模型**：真实 EROFS 本身默认不保存每 cluster 的数据
checksum（实测翻转数据字节后 `fsck.erofs` 可能仍退出 0），本验证器在索引
中补齐 blob/内容双重哈希与版本字段，使“任何损坏或版本不一致都可被识别”
成为可执行不变量。`vendor/erofs-utils` 探针证明本项目的切片/压测方法论
同样适用于真实 EROFS 镜像工具链。

## 核心设计

- **权威元数据先行**：`ErofsReader` 每次读取先 `image.getClusterEntry(i)`
  完成结构/版本/偏移校验（结果按索引 memoize；损坏注入使用新副本+新
  reader，因此不会被 memo 掩盖）。元数据非法或版本不符在任何缓存查找之前
  抛出 `CorruptIndexError`/`VersionMismatchError`。
- **缓存键与指纹**：键为 `imageId:clusterIndex:checksum`，`imageId` 默认
  是整镜像 SHA-256 前 16 位（任何字节改动都换命名空间）；记录还保存算法、
  长度、`clusterVersion`、`blobChecksum`。元数据/镜像变化后旧记录不命中或
  被拒绝删除。
- **命中也要确认 backing**：每个 reader 用 `WeakSet` 记录已确认记录，首次
  命中时校验当前压缩 blob 的 `blobChecksum`（快速发现位腐烂，即使缓存里有
  好数据）；从磁盘恢复的记录标记 `trusted=false`，首次命中重算解码内容
  SHA-256（发现快照污染）。确认后热路径零哈希。
- **统一权威路径**：未命中/被拒绝/`{ cache: false }` 都调用
  `verifyEntry()`：blob 哈希 → 解压 → 长度 → 内容 SHA-256，全部通过才
  写入缓存。因此缓存命中与绕过缓存对同一损坏镜像必然同结果。
- **返回值安全**：`readClusterPage`/`readFile` 返回全新 `Buffer` 拷贝；
  `readClusterPageInto` 写入调用方缓冲（pread 语义，零结果分配）。
- **有界 LRU**：条目数与字节数双上限，命中刷新 `lastUsed`，超限时淘汰最久
  未用；快照原子替换（临时文件 + `rename`），恢复时解码为内存 `Buffer`
  并重新收敛上限。
- **可观测事件**：`read:start`、`cache:hit/miss/reject/bypass`、
  `decompress:complete`、`read:complete`、`file:read`；无监听者时不构造
  事件明细，避免压测路径分配。

## API 速览

```js
import {
  buildImage, serializeImage, SimulatedImage, ErofsReader,
  DecompressionCache, scanImage, locateCorruption,
  sliceBufferToFiles, FileSliceSource, runRandomReadBenchmark, runAcceptance,
  flipBlobByte, patchImageMetadata, VersionMismatchError,
} from './lib/index.js';

const image = buildImage([{ name: 'a.bin', data: Buffer.from('...') }], { algorithm: 'deflate' });
const buffer = serializeImage(image);

const reader = new ErofsReader(buffer, {
  cachePath: '/tmp/cache.json',   // 可选：持久化缓存；也可传 cache 实例共享
  cacheMaxEntries: 4096,           // LRU 条目上限
  cacheMaxBytes: 128 * 1024 * 1024,// LRU 字节上限
  imageId: undefined,              // 默认整镜像哈希；切片源建议显式指定
});

reader.readClusterPage(clusterIndex, pageOffset /*0..3*/, length /*默认4096*/);
reader.readClusterPageInto(clusterIndex, pageOffset, targetBuffer, targetOffset);
reader.readFile('a.bin', offset, length, { cache: true }); // { cache:false } 强制绕过
reader.verifyCluster(clusterIndex); // 完整权威校验，返回 { ok, ... }
reader.persistCache();

const report = scanImage(buffer, { deep: false }); // { ok, durationMs, findings[{clusterIndex,code,stage}] }
const sliced = new FileSliceSource('/path/to/slice-dir');
const slicedReader = new ErofsReader(sliced, { imageId: 'slice-xyz', cachePath });
```

## 目录

- `lib/image.js`：镜像构建/序列化/加载、索引校验、版本与 blob 校验和、损坏注入、随机访问源抽象。
- `lib/cache.js`：有界 LRU 内存缓存 + 原子持久化快照/恢复。
- `lib/reader.js`：`ErofsReader`（随机页/跨页/跨 cluster/文件读、缓存一致性、into-buffer）。
- `lib/integrity.js`：解压 + 长度 + 双重 SHA-256 权威校验。
- `lib/scan.js`：损坏/版本不一致定位扫描器（`scanImage`/`locateCorruption`）。
- `lib/slices.js`：镜像切片写出与 `FileSliceSource` 跨切片读取。
- `lib/benchmark.js`：随机页读吞吐基准（raw / 未压缩 reader / 压缩暖缓存）。
- `lib/acceptance.js`：七项 SLO 验收战役与 JSON 报告。
- `lib/realimage.js`：真实 erofs-utils 发现与交叉探针。
- `lib/compress.js` / `lib/random.js` / `lib/errors.js`：编解码、确定性随机、错误类型。
- `bin/erofs-validate.js`：CLI（`acceptance`/`benchmark`/`scan`/`slice`）。
- `test/`：43 个测试（含上一轮兼容的 23 个行为测试 + 有界缓存/一致性/扫描/切片/基准）。
- `acceptance/campaign.js`：以编程方式运行 quick 验收战役的 `node:test` 包装（`npm run test:campaign`，不进入默认 `npm test` 发现范围以避免并行抢核抖动）。
- `vendor/erofs-utils/`：可选的真实 EROFS 工具二进制（仅交叉验证使用）。

## 边界说明

- 核心验证对象是本项目定义的、带强校验的 EROFS 风格镜像格式；它精确复现
  EROFS 的固定页/cluster、压缩索引、共享 cluster、随机页读与缓存语义，但不
  是内核 EROFS 驱动，不挂载真实文件系统。
- 真实 EROFS 镜像的制作/深度校验由 `vendor` 或系统 `erofs-utils` 完成；若
  验收环境需要直接解析任意真实 EROFS 镜像的数据面，可在此基础上接入
  `mkfs.erofs` 生成的镜像与 `fsck/dump.erofs`，或扩展 `SimulatedImage`
  的源适配层（`readAt(offset, length)` 已为切片/文件/设备源预留）。
- 所有随机数据与故障注入均使用固定种子，验收结果可复现；验收默认使用系统
  临时目录，结束后清理，`--keep-fixtures` 可保留切片与镜像供人工检查。
