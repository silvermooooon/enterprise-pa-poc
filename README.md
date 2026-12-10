# enterprise-pa-poc

Enterprise Personal Agent (Meta Muse-inspired) local-isomorphic PoC and AWS production-ready architecture implementation.

- **Pure TypeScript (Node 22) + Go stack** — zero third-language runtime dependencies.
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
│   │   ├── control-plane/   # Orchestrator API, 7x24 External Cron Scheduler, Agent Harness (MockLLM + OpenAI-compatible), CDP & RFB clients
│   │   └── web-ui/          # Muse-inspired React + Vite console (Chat+Approvals / VM Status+Terminal / Live RFB Canvas+Takeover / Files+Spaces+Scheduler)
│   └── verify/              # 7 independent real-microVM acceptance scripts + consolidated run_all.ts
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

## Automated Verification Suite (7 Independent Scripts)

Run all 7 real-microVM acceptance scripts end-to-end:
```bash
cd ts
npm run verify:all
```

Or run any capability independently:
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

See [docs/architecture-blueprint.md](docs/architecture-blueprint.md) for the complete architecture specification.
