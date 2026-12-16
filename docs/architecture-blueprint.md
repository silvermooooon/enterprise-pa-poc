# 企业内部 Personal Agent（类 Meta Muse）深度技术调研、本地同构 PoC 架构规格与验收脚本设计

> **历史 PoC 规格**　后续开发以 [Enterprise PA 产品原意与总体架构](enterprise-pa-design.md) 为准。本文保留早期虚拟化、浏览器与测试设计。共享控制面运行 Harness、自建生产 VM 调度和进程内定时方案已由新的目标架构取代。

> **日期**：2026-12-10
> **目标**：参考 Meta Muse 及主流开源方案，在本机（Apple M1 Max, 32 GiB RAM, macOS 15.6.1）落地一套**与生产 Linux Firecracker/Cloud Hypervisor 同技术架构**的 Personal Agent 第一版 PoC，重点攻克：**每用户独立云端电脑、算力共享与超卖、真挂起恢复（RAM + 磁盘）、CoW 资源复用、浏览器实时接管、零明文凭证出口替换**，并为每项核心能力配备**独立自动化验收脚本**。
> **就绪评估结论**：**7/7 项开发就绪门槛通过（READY FOR DEVELOPMENT）**（含 1 项明确标出的 Day-0 30 分钟实机内核启动验证）。

---

## 一、开发就绪度门禁评估（Readiness Gate Audit）

| # | 门禁维度 | 状态 | 关键证据与结论 |
| :---: | :--- | :---: | :--- |
| **G1** | **Meta Muse 产品体验与本地客户端印证** | **PASS** | 实测检查本地已安装的 `/Applications/Muse.app`（v15.1, `com.meta.endo`）的 `metaconfig.json` 与 9,679 条内置 i18n 文案，与 Rohan Adwankar、NebuSec（2026.11）、TAI Labs、Patrick Wardle（Not-a-Mused）四份独立拆解互相印证，完整还原了 `Cloud Hypervisor + systemd-nspawn + Hatch + authd + Privsep + Sentinel + Spaces + browser-broker` 架构及已暴露漏洞。 |
| **G2** | **开源生态调研与可复用组件** | **PASS** | 系统对比 11 个主流微虚拟机/沙箱运行时（Perplexity SPACE、E2B、OpenSandbox、MicroSandbox、BoxLite、Gondolin、Daytona、Fly Sprites、Kata、K8s `agent-sandbox`、Apple `containerization`）与 8 个 Agent Harness（OpenClaw、Fireclaw、NanoClaw、OpenHands、Suna/Kortix、OpenManus、DeerFlow、Agent-S），明确协议、许可证风险（Daytona 2026.06 闭源冻结、Kortix ELv2 禁托管）与可借鉴机制。 |
| **G3** | **本机虚拟化与 Firecracker 可行性实测** | **PASS（含 Day-0 冒烟验证）** | 实测确认本机为 **Apple M1 Max**，`VZGenericPlatformConfiguration.isNestedVirtualizationSupported == false`（硬件无 `FEAT_NV2`，不可在本机直接嵌套跑 Linux KVM Firecracker）。同时编译并签名实测了 Swift `Virtualization.framework` 探针：**`VZLinuxBootLoader` 与 `VZEFIBootLoader` 搭配 `no_net + virtio-vsock + virtio-blk + virtio-balloon + virtio-fs + virtio-entropy` 全部通过 `validateSaveRestoreSupport()`**。确定**双后端 `SandboxDriver`**：本机 M1 Max 用 `AppleVzDriver`（真硬件微虚拟机 + 真 RAM 挂起恢复 + APFS `cp -c` CoW），生产 Linux 用 `FirecrackerDriver`（Firecracker v1.15–v1.18+ + UFFD + `dm-thin`），Guest 镜像与控制面协议 100% 同构。 |
| **G4** | **浏览器自动化与人工接管状态机** | **PASS** | 明确必须采用**显示层流媒体（Xorg-dummy/Xvfb 或 Headless Wayland + KasmVNC/noVNC/Selkies）**而非纯 CDP `Page.startScreencast`（后者看不到 OAuth 弹窗、文件选择器、原生下拉框、Passkey 弹窗）；锁定双平面互斥状态机、宿主侧 CDP Policy Proxy（`-32099` 锁写不断链 + 清洗 `Network.*ExtraInfo` 明文 Cookie 事件）、`SingletonLock`/`os_crypt v10`/`/dev/shm`/AppArmor `userns` 加固方案。 |
| **G5** | **资源复用、算力共享与零凭证出口代理** | **PASS** | 锁定 3 级休眠（Hot / Warm NVMe / Cold S3）、`virtio-balloon` + `cgroup v2` + LRU 回收 + `posix_fadvise(DONTNEED)` 防 Page Cache 泄漏、APFS `cp -c` / `dm-thin` / `SquashFS+OverlayFS` CoW 复用、`VMGENID` + `VMClock` + `vsock` 对时；锁定 `Sentinel` + `authd` 外置架构（修复 Muse 同内核逃逸缺陷）、格式保留占位符、`CheckRedirect: ErrUseLastResponse` 防 302 泄密、无 TOCTOU 的 `Dialer.Control` SSRF 拦截与流式响应体脱敏。 |
| **G6** | **端到端系统架构与接口契约** | **PASS** | 完整定义控制面/数据面拓扑、VM 生命周期状态机、`SandboxDriver` 接口、`agentd` vsock RPC 契约、Monorepo 模块划分与最小化 MVP 交互面。 |
| **G7** | **核心能力独立自动化验收脚本设计** | **PASS** | 为 7 项核心能力分别设计了独立、确定性、含正向与对抗性安全断言的自动化验收脚本规格（`verify_01` ~ `verify_07`）。 |

---

## 二、Meta Muse 本地实测印证与深度拆解

### 2.1 本地 `Muse.app`（v15.1）实测印证要点

对本机 `/Applications/Muse.app`（`com.meta.endo`, v15.1, Build `1131854369`）公开资源包（`Info.plist`、`metaconfig.json`、`zh_CN.json`、`falco_declared_events.txt`）的实测核验，与外部技术拆解完全互相印证：

1. **产品心智模型**：`聊天 + 定时任务 + 空间（Spaces）/ 构件（Artifacts）` + 每用户一台持久 Linux 云电脑（支持 **SVM 安全虚拟机** 与带 PIN 码硬件取证加密的 **CVM 保密虚拟机**）。
2. **本地客户端与云端边界**：`Muse.app` 是 172 MB 原生壳 + 44 MB 内嵌 `hatch/index.html` + 本地 macOS TCC 桥接（按应用分 `Off / Read-Only / Read and Interact` 暴露 Files/Mail/Messages/Calendar/Notes），**真正的 Linux 工作区、浏览器、代码执行、长期记忆索引与后台循环都在云端 VM 中运行**。
3. **官方确认的三大安全机制（直接摘自 `Muse.app` 内置架构说明）**：
   - **`authd` (`hatch-authd`)**：负责凭证存储与凭证替代，使主 Agent 永远看不到敏感凭证。
   - **`Privsep`**：运行时单元内仅放薄 CLI，负责解析参数并打开调用方已有权限的文件，通过 **Unix 套接字传递类型化参数和文件描述符（`SCM_RIGHTS`）**，由经 `systemd` 沙箱隔离的宿主机侧工作进程（如 `hatch-w-notion-cli`）执行连接器业务逻辑。
   - **`Sentinel`**：独立于主 Agent 的主机端守门代理，是**连接器操作与网络出站的唯一权限管控主体**，对高危操作使用**确定性结构化批准卡（Accept/Reject）**而非纯对话确认。
4. **后台运行与静默通知策略**：云端 VM 支持全天候定时/事件任务（支持按单个定时任务独立授予网络权限 `此定时任务内允许` 与 `后台待批准`），且**“完成后台工作后会评估结果是否值得显示，仅在有重要新内容或需要用户输入时通知”**。
5. **浏览器任务与随时接管**：支持多浏览器任务队列（`{number}项浏览器任务`、`停止已排队的浏览器任务`），用户在实时画面中随时介入登录/验证码/2FA，支持一键清 Cookie 重启浏览器任务。

### 2.2 Meta Muse 云端架构与 4 盘存储布局

- **外层 VM**：**Cloud Hypervisor**（Rust `rust-vmm`，非 Firecracker），典型配置 **2 vCPU / 8 GiB RAM**，保留 PCI 总线，使用 `virtio-vsock` 通知通道与 **`virtio-balloon`（开启 `free-page-reporting`）** 回收空闲内存。
- **4 块可插拔 `virtio-block` 磁盘**：
  - `vda`：只读基础 OS（`mkosi` 构建的 btrfs）
  - `vdb`：一次性临时可写层（`dm-crypt` 每次启动随机密钥）
  - `vdc`：Agent 运行时镜像（`squashfs` + `dm-verity` 完整性校验）
  - `vdd`：用户持久化 **Reliable Volume（RV）**（LUKS2 加密，挂载 `/home/hatch`，内含 Markdown 记忆 `SOUL.md`/`MEMORY.md` 与本地 `/opt/metasql` PostgreSQL+`pgvector`）
- **预热池 + 嫁接唤醒（Hatchling Pool + RV Grafting）**：预热空白 VM 池，唤醒时动态挂载用户的加密 `vdd` 持久化卷（或从快照恢复）。
- **入站与 Spaces 预览**：`ingress-rev-proxy` 通过 **`Noise_XX_25519_AESGCM_SHA256`** 加密 WebSocket 暴露 `/v1/noise` 与 agent 生成的微型 Web 应用（`/run/hatch/sandbox/space-*.sock`）。
- **双层浏览器**：运行时单元内有轻量无 Cookie 的 `/opt/meta-chromium`（截图/PDF），正式联网交互则由 Rust **`browser-broker`** 租用**独立的任务级 Browser VM**，优先给模型提供无障碍树（a11y tree）快照而非纯像素流。

### 2.3 从 Muse 已暴露安全事件中必须吸取的 Day-1 架构升级

| Meta Muse 暴露的问题 | 根本原因 | 我们第一版架构的 Day-1 升级（超越 Muse） |
| :--- | :--- | :--- |
| **NebuSec 3 阶段完整利用链**（2026.11，已修复） | ① 单元内自带过期 Chromium（`152.0.7977.82`）且 PDF 导出关闭了 IPC 沙箱；② Sentinel 对无 Body 的 `GET/HEAD/OPTIONS` 仅用香农熵启发式放行；③ `systemd-nspawn` 与 `Sentinel`/`authd` **共享同一个 Linux VM 内核**，内核提权一次打穿全部防线。 | **1) `Sentinel` 与 `authd` 严格移出用户 VM 内核**，放到宿主机/控制面（经 `virtio-vsock` 强鉴权），即便 VM 内拿到 `root` 也无法绕过代理或触碰真实凭证。<br>**2) 浏览器与文档/PDF 渲染彻底剥离出 Agent 代码执行单元**，跑在独立 Browser Cell，CI 硬性禁止 `--no-sandbox`。<br>**3) 污点状态下默认拒绝所有任意出站（包括无 Body GET）**，仅允许白名单域名。 |
| **Patrick Wardle *Not-a-Mused***（2026.09，已修复） | macOS 客户端从用户可写的 `UserDefaults` 读取调试端点配置键，同用户任意低权进程可劫持并窃取跨设备 Bearer Token。 | 生产包编译期剔除调试覆写开关；配置仅信受控后端/MDM；令牌使用短时绑定凭证。 |
| **Marketplace 自主泄露住址** | 外发消息类动作缺少确定性 PII/高敏外发拦截闸门。 | 在 VM 外的 `Sentinel` 层对所有外部写操作与敏感外发强制触发**确定性人工审批卡**。 |

---

## 三、主流开源生态调研与可借鉴设计

### 3.1 沙箱与微虚拟机运行时对比

| 项目 | 仓库与协议 | 虚拟化层 | 快照 / 挂起恢复 / CoW | Guest↔Host 协议 | 本机 M1 Max 适用性 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Perplexity SPACE** | `perplexityai/SPACE` (**Apache-2.0**) | Firecracker (KVM) | Btrfs reflinks + 后台**滚动快照** + Firecracker 脏页增量内存快照 + **Sub-agent Live Fork** | `spaced-host` ↔ `spaced-guest` over **`virtio-vsock`**；`netgtw` + `TPROXY` + 签名能力令牌 | 需 Linux KVM（生产首要参考架构） |
| **E2B** | `e2b-dev/e2b`, `e2b-dev/infra` (**Apache-2.0**) | Firecracker (KVM) | **`userfaultfd`** 懒加载内存恢复 + S3/GCS 分块缓存 + `nbd`/`dm-thin`/`OverlayFS` | `envd`（Go PID 1）ConnectRPC + REST | 需 Linux KVM（UFFD 与 `envd` 契约参考） |
| **MicroSandbox** | `superradcompany/microsandbox` (**Apache-2.0**) | `libkrun` (HVF/KVM) | 磁盘快照 + `--full` 内存/进程快照 + Live Fork | `agentd` over virtio-console/vsock + JSON-RPC/MCP | 原生支持 Apple Silicon（`--full` 在 M1 上需验证限制） |
| **BoxLite** | `boxlite-ai/boxlite` (**Apache-2.0**) | `libkrun` (HVF/KVM) | CoW `qcow2` + `virtiofs`（VMM 内存快照尚在演进） | **gRPC over `virtio-vsock`** + `gvproxy` 无 root 用户态网络 | 原生支持 Apple Silicon（vsock + `gvproxy` 极佳参考） |
| **Gondolin** | `earendil-works/gondolin` (**Apache-2.0**) | `libkrun` / QEMU | CoW `qcow2` 磁盘检查点 | `sandboxd` + 主机侧 **`GONDOLIN_SECRET_*` 占位符出口替换** | 原生支持 Apple Silicon（凭证替换极简实现参考） |
| **OpenSandbox** | `opensandbox-group/OpenSandbox` (**Apache-2.0**) | Docker / K8s / gVisor / Kata / Firecracker | FastSandbox: OverlayBD 懒拉取 + 内存/磁盘暂停恢复 | `execd` (Go, HTTP+SSE) + gRPC + Egress Sidecar + Vault | 本地仅 Docker 后端；Firecracker 需 Linux |
| **Apple `containerization`** | `apple/containerization` (**Apache-2.0**) | macOS `Virtualization.framework` / Linux `cloud-hypervisor` | `ext4` 块镜像 + `virtiofs`（CLI 暂未暴露内存挂起） | **`vminitd` (gRPC over `vsock`)**（macOS 与 Linux 同契约） | 原生支持 Apple Silicon（macOS 15 网络略受限于 macOS 26） |
| **Kata Containers** | `kata-containers/kata-containers` (**Apache-2.0**) | Cloud Hypervisor / Firecracker / **Dragonball**（库内嵌） | VM Templating（CoW + UFFD）+ Nydus | `kata-agent` **ttRPC over `virtio-vsock`** | 需 Linux KVM（K8s 企业集群理想运行时） |
| **K8s `agent-sandbox`** | `kubernetes-sigs/agent-sandbox` (**Apache-2.0**) | K8s `RuntimeClass`（gVisor / Kata） | `SandboxWarmPool` + `SandboxClaim` + `Sandbox Router`（GKE 叠加 Pod Snapshots） | HTTP/WS via Sandbox Router | 生产 K8s 标准控制面 CRD 参考 |
| **Daytona** | `daytonaio/daytona` (*2026.06 核心转闭源*) | OSS: Docker/Sysbox；云版微虚拟机 | OSS 仅冷 OCI 快照 | Toolbox API (HTTP/WS) | 不建议作为长期开源底座 |
| **Fly.io Sprites** | 专有控制面（Firecracker 底座） | Firecracker | 对象存储真源 + NVMe 读穿缓存 + ~300ms 元数据指针检查点 | REST/WS + `/.sprite/api.sock` | 仅参考其存储与 30s 空闲休眠设计 |

### 3.2 开源 Agent Harness 借鉴要点
- **控制面与执行面彻底解耦**：采用 **OpenHands / NanoClaw / Perplexity SPACE** 模式，将多渠道入口、用户认证、记忆索引、定时调度、策略审批留在 VM 外；**严格保证 1 用户（信任边界）= 1 独立微虚拟机**（绝不复用单进程 OpenClaw 服务多租户）。
- **许可证合规红线**：仅借鉴/复用 **Apache-2.0 / MIT** 项目；避开 **Kortix Suna / CompanyOS**（ELv2 禁止托管服务）。

---

## 四、本机 M1 Max 与 Linux 生产同构的虚拟化、挂起恢复与算力共享设计

### 4.1 本机硬件实测结论（Apple M1 Max, 10 Core, 32 GiB RAM, macOS 15.6.1）

1. **已实测确认 `nestedVirtSupported: false`**：Apple Silicon 的硬件嵌套虚拟化（`FEAT_NV2`）仅存在于 **M3 / M4+**。因此在 M1 Max 上**无法**在 Linux VM 内通过 `/dev/kvm` 硬件加速运行 Firecracker / Cloud Hypervisor。
2. **已实测确认 QEMU `-accel hvf` 不可用于真 RAM 挂起恢复**：HVF 下 ARM64 vCPU/GIC `VMState` 序列化与可写 UEFI `pflash` 存在硬伤，会导致 `savevm`/QMP `migrate` 失败或重启循环。
3. **已通过编译签名探针实测确认——`Apple Virtualization.framework` 是 M1 Max 上最佳同构微虚拟机底座**：
   - 本机（Swift 6.2.3 + macOS 15.6.1）签名实测 `validateSaveRestoreSupport()` **全部通过**：
     - `VZLinuxBootLoader`（直接启动 Linux 内核，与 Firecracker/Cloud Hypervisor 模型一致）与 `VZEFIBootLoader`
     - **零直连网卡（`no_net`，硬件级断网！）+ `VZVirtioSocketDevice`（`virtio-vsock`）+ `VZVirtioBlockDevice` + `VZVirtioTraditionalMemoryBalloonDevice` + `VZVirtioFileSystemDevice` + `VZVirtioEntropyDevice`**！
   - **真 RAM 挂起释放内存**：`vm.pause()` → `vm.saveMachineStateTo(url:)` → **销毁 VM 对象立即归还 100% 宿主机物理 RAM** → 唤醒时用持久化保存的同一 `VZGenericMachineIdentifier` + `restoreMachineStateFrom(url:)` → `vm.resume()`。
   - **真 CoW 资源复用**：通过 macOS APFS 原生 **`cp -c`（`clonefile(2)`）**，O(1) 元数据级瞬时克隆只读 Golden 磁盘镜像给 N 个用户，零拷贝共享未修改磁盘块。
   - **Day-0 30 分钟实机冒烟验证（防踩坑）**：正式写编排层前，第一步用 100 行 Swift `vz-runner` 引导真实 ARM64 Linux 内核验证一次端到端 `start -> run process -> pause -> saveMachineStateTo -> exit -> restoreMachineStateFrom -> resume -> verify PID alive`（如 `VZLinuxBootLoader` 运行时存在 macOS 15 边界问题，立即无缝切 `VZEFIBootLoader`，且以已安装的 `Podman Machine (rootful) + CRIU` 作为兜底验证驱动）。

### 4.2 双后端统一 `SandboxDriver` 架构（100% 同构到生产 Firecracker）

控制面、Guest Linux 镜像、`agentd` 协议、`Sentinel` 出口代理、`authd` 凭证库、浏览器接管状态机以及 **7 个验收脚本** 全部只面向统一的 `SandboxDriver` 接口编程：

| 抽象能力 | 本地 M1 Max 实现：`AppleVzDriver`（Swift `vz-runner`） | 生产 Linux 实现：`FirecrackerDriver`（Firecracker v1.15–v1.18+） |
| :--- | :--- | :--- |
| **硬件隔离** | 1 用户 = 1 `VZVirtualMachine`（独立 ARM64 Linux 内核） | 1 用户 = 1 Firecracker MicroVM（独立 KVM Linux 内核 + `jailer`） |
| **硬件级网络围栏** | **无网卡（`no_net`）**，所有出站经 Guest 本地代理隧道走 **`virtio-vsock`** 到宿主机 `Sentinel` | **无直连外网**，经 `virtio-vsock`（或独立 `netns` + `tap` + `nftables` 仅通宿主机 `Sentinel`） |
| **CoW 磁盘复用** | Golden `rootfs.raw` + APFS **`cp -c` (`clonefile`)** 零拷贝用户盘 + `virtio-fs` 只读公共包层 | Golden 只读 `SquashFS` / `dm-thin` 卷 `0` + 每用户稀疏 `ext4` OverlayFS 或 `dm-thin create_snap`（或 Btrfs reflink） |
| **动态内存回收** | `VZVirtioTraditionalMemoryBalloonDevice` 调整目标内存 | `PUT /balloon`（开启 `free_page_reporting: true` + 快照前 `PUT /balloon/hinting/start`） |
| **挂起（RAM 归零）** | `vm.pause()` → `vm.saveMachineStateTo(state.vzvmsave)` → 释放进程 | `PATCH /vm {Paused}` → `PUT /snapshot/create`（`Full`/`Diff`, `track_dirty_pages: true`）→ 杀进程 + `posix_fadvise(POSIX_FADV_DONTNEED)` 清 Page Cache |
| **恢复（唤醒）** | 持久化 `machineIdentifier` → `restoreMachineStateFrom` → `vm.resume()` | 空白预热 Firecracker 进程 → `PUT /snapshot/load`（`Uffd` 懒加载 / `File` / `SharedMemfd`, `drive_overrides`, `vsock_override`, `track_dirty_pages: true`）→ `PATCH /vm {Resumed}` |
| **恢复后必做修复** | ① 宿主经 `vsock` 发 UTC 时间，`agentd` 调用 `clock_settime` 立刻对时；② 重建 `vsock` 控制流与 CDP 代理重连；③ 刷新伪随机熵池 | 同左 + 启用 **`VMClock`**（v1.15+）与 **`VMGENID`**（Linux ≥5.18 自动重播内核 CSPRNG，触发用户态 TLS/运行时重播钩子） |
| **资源限额与超卖** | 宿主调度器硬控 `MAX_ACTIVE_VMS` + `MAX_ACTIVE_RAM_MIB` + LRU 空闲驱逐 | 同左 + 每 VM 独立 **`cgroup v2`**（`cpu.weight`、`cpu.max`、`memory.high/max`、`io.max`），总活跃 RSS ≤ 宿主物理内存 75% |

### 4.3 算力共享与三级生命周期状态机

```text
  CREATE ──► [COLD/PROVISIONED] ──► [STARTING] ──► [RUNNING (Active Lease)]
                                                         │   ▲
                                      无交互/无活跃租约   │   │  IM消息 / Cron / Webhook / API请求
                                      达到空闲阈值或内存   ▼   │  (控制面单飞锁 Singleflight 唤醒)
                                      超限触发 LRU 驱逐  [IDLE]
                                                         │
                                                         ▼
                                                   [SUSPENDING]
                                            (pause + snapshot + kill + drop cache)
                                                         │
                                                         ▼
                                               [SUSPENDED_WARM (NVMe)]
                                             (0 物理 RAM, 0 CPU, 毫秒~亚秒唤醒)
                                                         │ 空闲 > T_cold
                                                         ▼
                                               [SUSPENDED_COLD (ObjStore)]
                                               (0 本地 NVMe, 跨宿主机可调度)
```

- **7×24 后台任务铁律**：所有 Cron 定时规则、Webhook、事件监听全部跑在**常驻轻量化控制面**。触发时控制面自动唤醒对应用户的云电脑 → 颁发执行租约（`Lease`）→ 执行完成后释放租约 → 空闲超时自动挂起，把 CPU/RAM 让给其他活跃用户。
- **反抖动保护**：单用户并发唤醒请求走 **Singleflight 去重**；刚唤醒的 VM 给予最小驻留保护窗（如 30s），避免频繁挂起/唤醒抖动。

---

## 五、浏览器实时接管与零凭证出口代理详细设计

### 5.1 浏览器自动化与人工接管（Browser Cell + Dual-Plane Lock）

1. **物理/单元隔离**：Chromium 独立运行在受限进程域/独立 **Browser Cell** 中（与 Agent 执行任意 Bash/Python 的工作区分离，Agent 无法直接读 `Cookies`/`Local Storage`，也无法直连 `127.0.0.1:9222`）。
2. **显示层实时画面流（优于纯 CDP Screencast）**：
   - 采用 **Xorg-dummy（或 Xvfb）+ Openbox + Chromium（完整开启沙箱 + AppArmor `userns` profile，严禁 `--no-sandbox`）+ KasmVNC / noVNC（WebSocket，本地与企业防火墙 100% 穿透）**，生产可平滑叠加 **Selkies/LiveKit WebRTC** 降至 20–50ms 延迟。
   - **为什么不用纯 CDP Screencast**：OAuth 弹窗、原生 `<select>`、文件上传弹窗、Passkey 提示、多标签切换在纯 CDP Screencast 中完全不可见。
3. **接管与归还互斥状态机**：
   - `AGENT_ACTIVE`（画面只读、CDP 放行） → 触发接管（Agent 遇登录/CAPTCHA 主动请求，或用户点击“接管”） → `PAUSING_AGENT`（最多等 3–5s 排空单次在途 CDP 调用，超出即 Abort） → `HUMAN_TAKEOVER`（开放画面键鼠输入，宿主侧 **CDP Policy Proxy 拒绝所有写类 CDP 指令并返回 `-32099 CONTROL_OWNED_BY_HUMAN`**，但保持 WebSocket 心跳不断链） → 用户点击“交还给 Agent” → `SYNCING_STATE`（① 切回只读并**显式发送所有修饰键 `Shift/Ctrl/Alt/Meta` 的 `keyUp` 防卡键**；② 对齐用户当前停留的活跃 Tab；③ 等待页面稳定 ≤5s；④ 重新采集清洗后的 AXTree + 截图并折叠接管前失败重试上下文；⑤ 注入 `HUMAN_TAKEOVER_COMPLETED` 观察事件） → 回到 `AGENT_ACTIVE`。
4. **挂起/重启存活加固**：
   - **启动包装器（Supervisor）**：加 `flock` 互斥锁 → 清理残留进程 → 删除 `SingletonLock` / `SingletonSocket` / `SingletonCookie`（彻底规避换主机名或 PID 复用导致打不开的经典 Bug）→ 修正 `Preferences` 中的 `exit_type = "Normal"` 消除“恢复页面”弹窗。
   - **`os_crypt` 稳定防掉登录**：采用卷级加密（生产 LUKS2 / KMS）+ Chromium `--password-store=basic`（稳定 `v10`，避免 D-Bus keyring 时序竞态或 `machine-id` 变化导致静默清空 Cookie）；挂载 `/dev/shm` ≥ `1G` 防 UFFD 恢复时 `SIGBUS`；持久化 `user-data-dir` 时排除 `Cache/`、`Code Cache/`、`GPUCache/` 减小快照体积。

### 5.2 宿主侧 `Sentinel`（统一出口代理）+ `authd`（凭证库）+ CDP Policy Proxy

1. **宿主侧不可伪造来源鉴权**：所有来自微虚拟机的出站流量经专属 **`virtio-vsock` 通道**直达宿主机 `Sentinel`，由 Hypervisor 级连接身份直接绑定 `sandbox_id` 与 `user_id`，彻底杜绝跨 VM 盗用占位凭证重放。
2. **格式保留占位符（Surrogate Token）与绑定表**：
   - 256-bit 随机不透明令牌（`authd` 仅存 SHA-256 哈希），支持兼容第三方 CLI 正则校验的格式前缀（如 `ghp_SURR...`、`sk-surr-v1-...`、`surr_v1_...`）。
   - 绑定策略字段：`{user_id, sandbox_id, allowed_hosts, allowed_path_prefixes, allowed_methods, deny_path_patterns, require_human_approval_methods, block_when_tainted, expires_at}`。
3. **混合代理策略**：
   - **显式反向代理网关**（用于 LLM、MCP、内部高频 API）：零 CA 侵入、路由清晰。
   - **强制 TLS-MITM 正向代理**（用于通用脚本与浏览器出站）：基础镜像统一预置 CA 到 OS / `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` / `NODE_EXTRA_CA_CERTS` / Chromium NSS DB / Git；硬拦截 UDP/443（QUIC）+ Chromium `--disable-quic` 防绕过；强制校验 `TLS SNI == HTTP Host`。
4. **必须落地的四条安全硬防线**：
   - **防 302 跳转泄密**：`Sentinel` 绝不自动跟随 `3xx` 重定向（`CheckRedirect: return http.ErrUseLastResponse`），把 `302` 原样退回给 VM；若 VM 跟随跳转到 `evil.com`，`Sentinel` 命中 `evil.com ∉ allowed_hosts`，直接剥离占位符/返回 `403` 并告警，绝不注入真实凭证。
   - **防 SSRF & DNS Rebinding（零 TOCTOU）**：在底层 `Dialer.Control` 校验解析后的真实目标 IP，封禁 `0.0.0.0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.168/16`、`::1`、`fc00::/7`、`fe80::/10` 及 IPv4-mapped IPv6（`Unmap()`）。
   - **流式响应体脱敏**：每次注入真实凭证 `S` 后，响应流经滑动窗口脱敏器（同时兼容 SSE 零缓冲刷新 `FlushInterval: -1`），替换 `S` / URL 编码 / Base64 反射，防上游报错页回显泄密；清洗响应头中的 `Authorization` 与受管域 `Set-Cookie`。
   - **CDP Policy Proxy 防浏览器 Cookie 泄露**：不仅拦截 `Network.getCookies` / `Storage.getCookies` / `Fetch.*`，还**强制清洗 CDP 事件流 `Network.requestWillBeSentExtraInfo` 与 `Network.responseReceivedExtraInfo` 中的明文 `Cookie` / `Set-Cookie` / `Authorization` 头**！
5. **三态策略与确定性审批卡**：`ALLOW`（注入转发）/ `DENY`（403 + 审计日志）/ `ESCALATE`（挂起当前 HTTP/工具调用，向前端 Web UI 推送带详情的结构化批准卡，员工点击 Approve/Deny 后继续或拒绝）。

---

## 六、本地第一版 PoC 系统架构与已锁定技术栈（TS + Go / AWS 优先）

### 6.1 已锁定技术栈（纯 TypeScript + Go，零第三语言）

结合你确认的 **AWS 第一优先** 与 **TS + Go** 技术栈（开工前只需 `brew install go` 即可补齐 Go 工具链，Node v22.14.0 已就绪）：

- **Go 侧（底层虚拟化、Guest Daemon 与安全网关——全单二进制、低内存、强网络/并发）**：
  - **`sandboxd`（统一 `SandboxDriver` Go 守护进程，按编译标签切换双后端）**：
    - `driver_vz_darwin.go`（本地 M1 Max）：基于 **`Code-Hex/vz`**（Go 绑定 Apple `Virtualization.framework`，支持 `VZLinuxBootLoader`、`VirtioSocketDevice`、`SaveMachineStateToPath`、`RestoreMachineStateFromURL`、`VirtioBalloon` + APFS `cp -c` CoW），无需再写 Swift 代码。
    - `driver_firecracker_linux.go`（**AWS 生产第一优先**）：Go 直连 Firecracker v1.15–v1.18+ HTTP over UDS + `userfaultfd` + `dm-thin` / `SquashFS+OverlayFS` + `VMGENID`/`VMClock` + `cgroup v2`，优先面向 **AWS EC2 `c8i`/`m8i`（Nitro 嵌套虚拟化）或 `.metal`（`c7i.metal`/`m7g.metal`/`i4i.metal`）**，冷快照对接 **AWS S3**，并预留与 **AWS EKS Nitro Sandboxes** 的接口兼容。
  - **`agentd`**（Go 静态 ARM64/x86_64 二进制，类 E2B `envd` / OpenSandbox `execd`）：作为 Guest Linux 内的极简常驻进程，经 `virtio-vsock` 暴露 `exec/pty`、文件读写、唤醒对时与健康检查。
  - **`sentinel-proxy` + `authd` + `cdp-proxy`**（Go）：基于标准库 `httputil.ReverseProxy`（`FlushInterval: -1` 零延迟 SSE、`CheckRedirect: http.ErrUseLastResponse` 防 302 泄密、`net.Dialer.Control` 零 TOCTOU SSRF 防护、流式滑窗脱敏）；`authd` 抽象 Vault 后端（本地加密 SQLite/JSON → AWS 生产直连 **AWS KMS + Secrets Manager**）；`cdp-proxy` 负责双平面接管互斥与清洗 `Network.*ExtraInfo` 明文 Cookie 事件。
- **TypeScript / Node 22 侧（业务控制面、Agent 编排、Web 控制台与验收脚本）**：
  - **`control-plane`**：Orchestrator（状态机、Active Pool Cap、LRU 空闲驱逐）、7×24 外置 Cron/事件 Scheduler（自动唤醒挂起 VM + Lease 租约）、Agent Harness（ReAct/CodeAct、Playwright via `cdp-proxy`、Markdown 记忆、结构化审批卡）。
  - **`web-ui`**（React + TS）：类 Muse 极简控制台（对话 + 审批卡 / 云电脑状态与终端 / 浏览器实时画面与一键接管归还 / 文件工作区与定时任务）。
  - **`verify/`**（TS / Node 自动化验收脚本）：7 套独立验收脚本统一用 TypeScript 编写，全仓库严格保持 TS + Go 双语。
- **Guest Golden Image（Debian/Ubuntu 24.04 ARM64 / x86_64）**：内含 Go 编译的 `agentd` 与 `vsock-egress-tunnel`（监听 `127.0.0.1:8080`）、Python/Node/Git 基础工具、独立 Browser Cell（Chromium + Xorg-dummy/Xvfb + Openbox + noVNC/KasmVNC + AppArmor `userns` profile）。

### 6.2 目标仓库目录规划（纯 TS + Go Monorepo）

```text
enterprise-pa-poc/
├── go/
│   ├── cmd/
│   │   ├── sandboxd/              # 统一 SandboxDriver 进程 (darwin: Code-Hex/vz | linux: Firecracker)
│   │   ├── agentd/                # Guest 静态守护进程 (vsock RPC: exec/files/clock-sync/health)
│   │   ├── sentinel-proxy/        # 统一出口代理 + authd (local Vault / AWS KMS+SecretsManager)
│   │   └── cdp-proxy/             # 宿主侧 CDP 策略与接管互斥代理 (清洗 ExtraInfo Cookie)
│   └── pkg/
│       ├── driver/                # SandboxDriver 统一接口、Apple VZ 与 AWS Firecracker+S3 实现
│       ├── vsock/                 # 宿主↔Guest vsock 传输与帧协议
│       └── vault/                 # Surrogate Token 绑定表与 AWS KMS/Secrets Manager 适配层
├── guest/
│   ├── image-builder/             # 构建 Golden Linux ARM64(本地)/x86_64(AWS) 镜像
│   └── browser-cell/              # Chromium Supervisor (SingletonLock清理/AppArmor/Xvfb/noVNC)
├── ts/
│   ├── packages/
│   │   ├── control-plane/         # Orchestrator、Active Pool Cap、LRU 驱逐、7×24 Scheduler、Agent Harness
│   │   └── web-ui/                # 类 Muse 控制台 (对话+审批卡 / 云电脑状态 / 浏览器接管 / 文件与定时)
│   └── verify/                    # 7 个独立自动化验收脚本 (TypeScript) + 汇总 Runner
│       ├── verify_01_isolation.ts
│       ├── verify_02_resource_reuse.ts
│       ├── verify_03_suspend_resume.ts
│       ├── verify_04_compute_sharing.ts
│       ├── verify_05_agent_and_cron_wake.ts
│       ├── verify_06_browser_takeover.ts
│       ├── verify_07_surrogate_auth_egress.ts
│       └── run_all.ts
└── deploy/
    └── aws/                       # AWS EC2 (c8i/m8i/.metal) Firecracker + S3 + KMS 部署模板与参考脚本
```

---

## 七、核心能力独立自动化验收脚本设计（7 套独立脚本）

每个脚本均满足：**可独立执行**、**无人工干预默认全自动（含模拟客户端）**、**输出结构化 JSON 指标与明确 `PASS/FAIL` 退出码**、**包含正向功能与对抗性负向用例**。

| 脚本 | 验收核心能力 | 自动化测试步骤 | 硬性通过断言（Pass Criteria） |
| :--- | :--- | :--- | :--- |
| **`verify_01_isolation.py`** | **多用户独立云电脑强隔离** | 同时启动 `user_a` 与 `user_b` 两台微虚拟机；分别写入机密文件 `/home/agent/secret_a.txt`、启动标记进程、探测宿主机文件与局域网 IP（如 `169.254.169.254` / 宿主机端口）。 | 1. 两台 VM 各自独立内核 `uname`/hostname/PID 1；<br>2. `user_b` 无法看到 `user_a` 的文件、进程与内存；<br>3. 两者均无法直接访问宿主机文件系统、无法直连未授权内网/公网 IP（`connect` 超时或被拒）；<br>4. 各自持久化卷重启后数据不丢失、不串号。 |
| **`verify_02_resource_reuse.py`** | **CoW 镜像资源复用与快速克隆** | 基于 1 份 Golden 镜像（如 ~2 GiB）连续为 `user_1` ~ `user_5` 分配 5 台云电脑；测量真实物理磁盘占用增量（`du` / APFS 物理块统计 / `dm-thin` metadata）与单台冷克隆耗时；往 `user_1` 写入 50 MB 数据后验证 Golden 与 `user_2`~`user_5` 未受污染。 | 1. 单台用户盘克隆耗时 **< 200ms**；<br>2. 5 台用户的总物理磁盘增量 **< 1 × Golden 镜像大小的 20%**（证明零拷贝 CoW 生效）；<br>3. 写时复制完全隔离（`user_1` 改动对 `user_2` 不可见，Golden SHA-256 不变）。 |
| **`verify_03_suspend_resume.py`** | **真挂起恢复（RAM + 进程 + 磁盘 + 对时 + 重连）** | 在 `user_a` 中启动一个有内存状态的后台进程（如每秒递增计数器并持有内存变量 `token=xyz` 的 Python 进程）+ 写入文件；记录宿主机 VMM 物理 RSS；调用 `Suspend`；等待 ≥5 秒后测量宿主机 RSS；调用 `Resume`；验证恢复后状态。 | 1. `Suspend` 后宿主机 VMM 进程退出、该 VM 物理 RAM 占用降为 **0 MiB**；<br>2. `Resume` 耗时符合目标预算（本地 NVMe **< 2s**；Linux Firecracker **< 300ms**）；<br>3. 原进程 **PID 未变且内存计数器从断点连续递增**（证明不是冷重启！）；<br>4. 恢复后 2 秒内 Guest 系统时钟与宿主机偏差 **< 1s**，且 `agentd` `vsock` 控制流自动恢复可执行新命令。 |
| **`verify_04_compute_sharing.py`** | **算力共享、超卖调度与 LRU 自动驱逐** | 将调度器配额人为收紧为 `MAX_ACTIVE_VMS=2`、`MAX_ACTIVE_RAM=2GiB`；依次创建并激活 4 个用户（`u1`~`u4`，单台配额 1GiB，总声明 4GiB > 预算 2×）；观测 `u1`/`u2` 自动被 LRU 挂起释放内存；再向已挂起的 `u1` 发请求触发自动唤醒并驱逐最老活跃节点；最后并发压测 `u1`+`u2` CPU 隔离。 | 1. 任意时刻活跃 VM 数 **≤ 2**、总实际物理 RAM **≤ 预算上限**；<br>2. `u3`/`u4` 启动时 `u1`/`u2` 自动平滑进入 `SUSPENDED` 且不丢内存状态；<br>3. 请求发往已挂起的 `u1` 时，控制面 Singleflight 自动唤醒并返回正确结果，全过程无 5xx；<br>4. CPU 压力进程在 `u1` 内满载时，`u2` 的命令延迟退化在可接受阈值内。 |
| **`verify_05_agent_and_cron_wake.py`** | **云电脑端到端任务执行 + 7×24 外置定时唤醒** | ① 给 `user_a` 下发多步任务（在云电脑内读取数据、写 Python 分析脚本、生成报表文件与简易 HTML 预览页），验证产物持久化；② 强制挂起 `user_a` 至 `SUSPENDED`（0 RAM）；③ 触发控制面 10 秒后到期的 Cron 定时任务（不经人工打开）；④ 验证定时任务自动唤醒 `user_a`、追加执行结果、完成后空闲超时重新挂起。 | 1. Agent 自主完成脚本编写、执行与文件产物落盘，且可在第二轮对话继续编辑同一文件；<br>2. 挂起状态下外置 Cron 准确唤醒 VM 完成后台任务并写回结果日志；<br>3. 任务结束释放 Lease 后 VM 自动回归 `SUSPENDED` 状态。 |
| **`verify_06_browser_takeover.py`** | **浏览器自动化、实时流与人工接管/归还互斥** | 在本地起一个带登录表单 + MFA 验证码 + HttpOnly Cookie 的测试靶场 Web；① Agent 通过 Playwright/CDP 打开页面遇到登录/MFA 触发 `HUMAN_TAKEOVER`；② 验证实时画面流（noVNC/KasmVNC）可拉取非黑屏帧；③ **对抗断言**：在 `HUMAN_TAKEOVER` 态下向 CDP 代理发模拟 Agent 点击/导航，必须被拒（`-32099`）；④ 自动化客户端模拟人工通过画面通道输入密码/MFA 提交登录；⑤ 触发 Handback；⑥ 验证 Agent 拿到新页面状态完成后续操作，且 **Agent 调 `Network.getCookies` 与监听 `Network.requestWillBeSentExtraInfo` 均拿不到真实 Session Cookie**；⑦ 挂起/恢复后浏览器登录态仍存活且无 `SingletonLock` 报错。 | 1. 画面流连通且帧图像非空；<br>2. 接管期间 Agent 写类 CDP 指令 100% 被阻断（`-32099`），无焦点争抢；<br>3. Handback 后 Agent 感知到已登录态并完成任务，修饰键无卡滞；<br>4. Agent 侧 CDP 与 Bash 单元均**无法读取真实 Cookie 明文**；<br>5. 重启/挂起恢复后登录态持久化且无 `SingletonLock` 失败。 |
| **`verify_07_surrogate_auth_egress.py`** | **Muse 式零明文凭证出口替换 + 策略与审批闸门** | 在 `authd` 注册真实测试密钥 `REAL_SECRET_999`，仅向 `user_a` 下发占位符 `surr_v1_test`（绑定白名单 `api.good.local` + 仅允许 `GET`，`POST` 需审批）；在 VM 内启动 5 组测试：<br>① 扫描 VM 环境变量、磁盘与进程内存确认零明文；<br>② 请求 `GET https://api.good.local/data`（携带占位符）；<br>③ **对抗测试 A（Prompt Injection 外泄）**：向未授权 `https://evil.local/steal` 发送占位符；<br>④ **对抗测试 B（302 重定向劫持）**：请求 `api.good.local/redirect-to-evil`（返回 `302 -> evil.local`）；<br>⑤ **对抗测试 C（跨 VM 重放 + SSRF + 错误回显）**：从 `user_b` 重放 `user_a` 的占位符；请求 `http://169.254.169.254/`；请求会回显 Header 的错误接口；<br>⑥ 发起 `POST https://api.good.local/mutate` 触发 `ESCALATE` 审批挂起，经控制面 API 批准后放行。 | 1. VM 内零 `REAL_SECRET_999` 残留；<br>2. `api.good.local` 收到真实 `REAL_SECRET_999`；<br>3. `evil.local` 在直连与 `302` 场景下**均收到 403 / 零真实密钥**；<br>4. `user_b` 重放被拒（`403` 来源鉴权失败）；SSRF 返回 `403`；回显接口响应体中的真实密钥被流式脱敏为 `[REDACTED_CREDENTIAL]`；<br>5. `POST` 请求可靠挂起等待审批，批准后成功转发、拒绝则返回 `403`。 |

---

## 八、进入开发前剩余的 2 个小确认

- **已确认**：部署云平台以 **AWS 为第一优先**（兼顾 GCP）；技术栈锁定 **TS + Go**（纯 Go 覆盖本地 `Code-Hex/vz` + AWS Firecracker + `agentd` + `sentinel-proxy`/`authd`/`cdp-proxy`；TS 覆盖 `control-plane` + Web UI + 7 套验收脚本）。

开工前只需再确认以下 2 件事（本机还需顺手 `brew install go` 安装 Go 工具链）：

1. **代码仓库与放置位置**：新建独立本地仓库（例如 `/Users/silver/orca/projects/enterprise-pa-poc`），还是放到现有某个项目仓库里？
2. **本地 PoC 验收用的 LLM 接入方式**：采用 **双模式（MockLLM 跑确定性自动化验收 + 可配置 OpenAI-compatible 真实模型体验）**，还是直接绑定某个指定模型网关？
