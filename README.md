# enterprise-pa-poc

**[Enterprise PA 产品原意与总体架构](docs/enterprise-pa-design.md)** 是产品、工程和验收的长期设计基线。请先阅读原始需求与目标架构。

## 企业架构开发入口

从[模块职责、运行方式与后续任务](docs/module-boundaries.md)开始。新路径由 [Go 服务](go/cmd/pa-local/main.go) 做授权与派发，[TypeScript Runtime](ts/packages/runtime/src/runtime.ts) 在 VM 内运行。开发入口使用合成身份、内存事项库和离线模拟模型，场内适配独立接入。

```sh
(cd go && TMPDIR=/tmp go test ./...)
(cd ts && npm ci --ignore-scripts && npm run verify:enterprise)
# 本地已准备下文的签名 sandboxd 和 golden image 后验证真实 VM
(cd ts && npm run verify:enterprise:vm)
```

## 既有 PoC 与迁移参照

下文的开发脚本、Web UI 和旧控制面保留原有路径。它们仍在宿主侧执行对话循环，不会充当企业入口的备用执行路径。

- **TypeScript (Node 22) + Go stack** — zero third-language runtime dependencies.
- **Dual-Backend `SandboxDriver`**:
  - **Local Apple Silicon (`AppleVzDriver`, `//go:build darwin`)**: Go `Code-Hex/vz/v3` (`VZLinuxBootLoader` + `no_net` hardware air-gap + `virtio-vsock` + `virtio-blk` + `virtio-balloon` + `virtio-entropy`), true RAM suspend/resume (`SaveMachineStateToPath` / `RestoreMachineStateFromURL` with 0 MiB suspended RSS), and APFS `cp -c` CoW disk cloning.
  - **Production Cloud (`FirecrackerDriver`, `//go:build linux`, AWS-first)**: Firecracker v1.15–v1.18+ HTTP-over-UDS (`track_dirty_pages`, balloon hinting/reporting, `Full`/`Diff` snapshots, `File`/`Uffd` restore with overrides, `posix_fadvise(DONTNEED)`, `dm-thin`/reflink, `cgroup v2`, AWS S3 cold snapshots, AWS KMS + Secrets Manager).

## Repository Layout

```text
├── go/
│   ├── cmd/
│   │   ├── sandboxd/        # Unified SandboxDriver daemon (LRU eviction, MAX_ACTIVE_VMS/RAM, Singleflight wake, Leases, vsock CDP/VNC bridges)
│   │   ├── agentd/          # Static Linux ARM64/AMD64 guest daemon (vsock:5000 RPC as uid=1000 agent, 127.0.0.1:8080->vsock:5001 egress, vsock:5002/5003 Browser Cell bridges)
│   │   ├── sentinel-proxy/  # Host egress proxy + authd vault (SHA-256 surrogates, TLS-MITM SNI==Host, CheckRedirect block, Dialer.Control SSRF guard, streaming redactor, ESCALATE approval queue)
│   │   └── cdp-proxy/       # Host CDP Policy & Takeover Mutex (-32099 lock without disconnect, Network.*ExtraInfo cookie scrubbing, RFB/VNC VIEW_ONLY gate + modifier keyUp reset)
│   └── pkg/
│       ├── driver/          # SandboxDriver interface + AppleVzDriver (darwin) + FirecrackerDriver (linux)
│       ├── vsock/           # Framed host<->guest RPC wire protocol
│       └── vault/           # AES-256-GCM local vault + AWS Secrets Manager/KMS adapter
├── guest/
│   ├── image-builder/       # Reproducible ARM64 Linux 6.12 Golden Image builder (with Chromium + Xvfb + Openbox + x11vnc + Sentinel CA)
│   └── browser-cell/        # Isolated browser-ns (uid=1001) launcher & flock/SingletonLock/Preferences supervisor
├── ts/
│   ├── packages/
│   │   ├── control-plane/   # Decoupled /api/v1 Backend (Side Chats, SSE streaming + Last-Event-ID events, 7x24 Scheduler, Agent Harness, CDP/RFB)
│   │   └── web-ui/          # Meta Muse-inspired decoupled React + Vite SPA (Light/Dark, 3-column chat, inline cards, collapsible Workbench Drawer)
│   └── verify/              # PoC verification scripts + 6 real-browser UX cases (verify_ux_cases.ts) + run_all.ts
├── deploy/aws/              # AWS EC2 (c8i/m8i/.metal) Firecracker + S3 + KMS deployment manifests
└── scripts/dev.sh           # 1-command local stack startup
```

## Quickstart (Local Apple Silicon Mac)

### 1. Build Golden Image & Go Binaries (first time only)
```bash
bash guest/image-builder/build_golden.sh
cd go
go build -o ../bin/sandboxd ./cmd/sandboxd
go build -o ../bin/sentinel-proxy ./cmd/sentinel-proxy
go build -o ../bin/cdp-proxy ./cmd/cdp-proxy
cd ..
codesign --entitlements go/cmd/sandboxd/entitlements.plist --force -s - bin/sandboxd
```

### 2. Start Full Local Stack + Web UI (1 Command)
```bash
chmod +x scripts/dev.sh
./scripts/dev.sh
```
Open **http://127.0.0.1:5173** in your browser.
- Default mode uses deterministic `MockLLMProvider` (`LLM_PROVIDER=mock`) — zero API keys required.

### 3. Live Acceptance with `OPENAI_API_KEY` (Responses API + Chat Completions)
`OpenAICompatibleProvider` supports both OpenAI's **Responses API** (`/v1/responses`) and **Chat Completions API** (`/v1/chat/completions`) via `OPENAI_API_MODE=auto|responses|chat` (default: `auto`).
- In `auto` mode, models matching `gpt-6*`, `gpt-5*`, or `o[1-9]*` (including verified **`gpt-6-luna`**) automatically use `POST /v1/responses` with multi-turn function tool calling, lossless `reasoning`/`output` item replay, and `resp_...` + token usage telemetry.
- Chat-only models and custom OpenAI-compatible gateways continue using `POST /v1/chat/completions` (or force via `OPENAI_API_MODE=chat`).

To run the Web UI, `verify_05`, or `verify_06` against a real OpenAI model such as **`gpt-6-luna`**:
```bash
# Live Web UI stack:
LLM_PROVIDER=openai \
OPENAI_API_KEY="sk-..." \
OPENAI_MODEL="gpt-6-luna" \
OPENAI_BASE_URL="https://api.openai.com/v1" \
./scripts/dev.sh

# Live Agent + 7x24 Cron Wake acceptance test (verified with gpt-6-luna via /v1/responses):
cd ts
LLM_PROVIDER=openai OPENAI_API_KEY="sk-..." OPENAI_MODEL="gpt-6-luna" npm run verify:05

# Live Browser Cell + Human Takeover + Handback acceptance test (verified with gpt-6-luna via /v1/responses):
LLM_PROVIDER=openai OPENAI_API_KEY="sk-..." OPENAI_MODEL="gpt-6-luna" npm run verify:06
```

## PoC Verification Suite

Run the 10 PoC regression suites:
```bash
cd ts
npm run verify:all
```

Run the 6 end-to-end real-browser Meta Muse UX acceptance cases (drives local Google Chrome against real Vite Web UI + real Control Plane `/api/v1` + real Apple VZ microVMs + real Chromium 136 Browser Cell + Sentinel Proxy, capturing Retina PNG screenshots into `data/ux-verify-shots/`):
```bash
cd ts
npm run verify:ux
```
- `case_01_chat_upload_artifacts_space` — Light Mode file upload (`sales.json`), SSE execution timeline, rendered Markdown prose, inline Artifact & HTML Space cards, and sandboxed Space preview in Right Workbench Drawer
- `case_02_side_chats_shared_vm` — Side Chat isolated thread context sharing the same persistent Cloud VM (`/home/agent/workspace/report.md`)
- `case_03_browser_takeover_ux` — Top Browser Task Banner + Inline Takeover Card, live `1280×720` RFB `<canvas>` (`HUMAN_TAKEOVER` / `INPUT UNLOCKED`), real Login+MFA, and `交还给 Agent` (`AGENT_ACTIVE` + `DASHBOARD_SECRET_VALUE_OK`)
- `case_04_sentinel_approval_card_ux` — Inline Sentinel Approval Cards in chat (`POST http://api.corp.local/v1/reports` Approve → 200 with real secret, Deny → 403)
- `case_05_suspend_and_cron_wake_ux` — 1-click VM Suspend (0.0 MiB) + 7×24 Sidebar Schedule auto-wake (`Resume > 0ms`, `CRON_WAKE_OK`) + auto-suspend
- `case_06_multi_user_isolation_and_dark_mode` — Clean `user_a` ↔ `user_b` UI state reset + Muse Dark Mode (`#181819`) + `/api/v1` multi-client (`desktop`/`mobile`) & `Last-Event-ID` SSE replay

Or run any backend/microVM capability independently:
- `npm run verify:01` — Multi-user hardware microVM isolation (`user_a`/`user_b`, air-gapped `no_net`, persistent volumes)
- `npm run verify:02` — APFS `cp -c` CoW disk cloning (< 200ms, 0% physical delta, immutable Golden SHA-256)
- `npm run verify:03` — True RAM + disk Suspend/Resume (0 MiB host RSS, same PID & monotonic counter, < 1s clock sync)
- `npm run verify:04` — Compute sharing, `MAX_ACTIVE_VMS=2` oversubscription, LRU eviction, Singleflight auto-wake & CPU contention
- `npm run verify:05` — Multi-turn Agent workspace tasks, HTML Space previews, & 7×24 external Cron wake + idle auto-suspend
- `npm run verify:06` — Isolated Browser Cell (real Chromium + `full-userns-sandbox` + Xvfb/x11vnc), live RFB pixels & human login/MFA takeover, `-32099` mutex, zero Cookie leak via CDP or shell, Suspend/Resume & `SingletonLock` supervisor restart
- `npm run verify:07` — Zero-plaintext Surrogate Auth Egress (`sentinel-proxy` + `authd`), prompt-injection exfil / 302 redirect / cross-VM replay / IMDS SSRF blocking, streaming response redaction, & `ESCALATE` Approve/Deny

## Build & Test Checks
```bash
# Go unit tests & Linux production cross-builds
cd go
go test -count=1 ./...
GOOS=linux GOARCH=amd64 go build ./...
GOOS=linux GOARCH=arm64 go build ./...

# TypeScript typecheck & Web UI production build
cd ../ts
npm run typecheck
npm run build
```

See [the product and architecture baseline](docs/enterprise-pa-design.md) for the target design, [the original PoC blueprint](docs/architecture-blueprint.md) for early experiments, and [the PoC API contract](docs/api-contract.md) for the existing multi-client interface.
