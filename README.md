# enterprise-pa-poc

企业内部 Personal Agent（类 Meta Muse）本地同构 PoC 与 AWS 生产就绪架构实现。

- **技术栈**：纯 TypeScript (Node 22) + Go
- **虚拟化双后端**：
  - 本地 Apple Silicon (M1 Max)：Go `Code-Hex/vz`（Apple `Virtualization.framework`，真微虚拟机隔离 + 真 RAM 挂起/恢复 + APFS `cp -c` CoW）
  - 生产云端（**AWS 第一优先**，兼顾 GCP）：Go `FirecrackerDriver`（Firecracker v1.15–v1.18+ / `userfaultfd` / `dm-thin` / S3 冷快照 / AWS KMS + Secrets Manager）
- **核心能力与独立验收**：见 [docs/architecture-blueprint.md](docs/architecture-blueprint.md)
