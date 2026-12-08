# Vendored erofs-utils (optional cross-check only)

These binaries are `mkfs.erofs` / `fsck.erofs` / `dump.erofs` from the
Ubuntu 26.04 `erofs-utils` 1.9.1-1 package (amd64), with `libdeflate.so.0`
from `libdeflate0` 1.23-2ubuntu1 placed in `lib/`. All other runtime
libraries (`liblz4`, `libzstd`, `liblzma`, `libz`, `libuuid`, ...) are
provided by the base OS image.

The acceptance campaign uses them only for the optional
`real-erofs-toolchain-cross-check` step: it builds a genuine compressed
EROFS image with `mkfs.erofs -z lz4`, verifies extraction with
`fsck.erofs --extract`, and confirms superblock corruption is rejected.
The core validator and all SLO gates operate on the project's own
checksummed EROFS-style image format and never require these binaries.

To use a system install instead, put `mkfs.erofs`/`fsck.erofs` on `PATH`
or set `EROFS_MKFS` / `EROFS_FSCK`.
