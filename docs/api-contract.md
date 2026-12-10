# Enterprise Personal Agent — Backend API Contract (`/api/v1`)

This document specifies the strictly decoupled, platform-agnostic Backend API exposed by `@pa/control-plane` so **Web browsers**, **native Desktop apps**, and **Mobile apps** share a single canonical backend with zero server-side UI coupling.

## 1. Conventions & Multi-Client Headers

- **Base path**: `/api/v1/...` (legacy `/api/...` aliases are preserved for backward compatibility).
- **Platform-agnostic payloads**: Every JSON response returns typed domain objects (`StructuredTurn`, `TurnContentBlock`, `ApprovalRecord`, `SandboxInfo`, `ScheduleRecord`) — never backend-rendered HTML fragments. The sole HTML route is `/spaces/:userId/:name`, which serves the user's own sandboxed HTML Space artifact.
- **Standard request headers**:
  - `X-Client-Type`: `web` | `desktop` | `mobile` (also accepted as `?client_type=` for `EventSource` clients).
  - `Authorization`: `Bearer <token>` (passed through and allowed by CORS).
  - `Last-Event-ID`: numeric event cursor for resumable SSE replay on reconnect.
- **Standard response headers**:
  - `X-API-Version: v1`
  - `X-Client-Type: <normalized client type>`
  - CORS allows `Content-Type, Authorization, X-Client-Type, Last-Event-ID`.

## 2. REST Endpoints

### Overview & Health
- `GET /healthz` → `{ ok, service, api_version, llm_provider, llm_model }`
- `GET /api/v1/overview` → `{ api_version, client_type, llm, pool_stats, sandboxes, approvals, schedules, browser_state, cdp_proxy_url, vnc_ws_url }`

### Threads / Side Chats (Shared Cloud VM, Isolated Conversation Context)
- `GET /api/v1/users/:userId/threads` → `{ threads: ThreadSummary[] }` (pinned `id: "main"` + Side Chats)
- `POST /api/v1/users/:userId/threads` `{ title? }` → `ThreadSummary`
- `DELETE /api/v1/users/:userId/threads/:threadId` → `{ ok }`
- `GET /api/v1/users/:userId/threads/:threadId/messages` → `{ thread, turns: StructuredTurn[], messages }`
- `POST /api/v1/users/:userId/threads/:threadId/chat` `{ prompt, attachments? }` → `AgentTurnResult` (synchronous JSON)

`StructuredTurn.blocks` provides ordered platform-agnostic UI blocks:
- `{ type: "tool_timeline", steps: TurnStep[] }`
- `{ type: "markdown", text: string }`
- `{ type: "takeover", reason: string, status: "PENDING" | "COMPLETED" }`
- `{ type: "artifact" | "space", artifact: { kind, path, name, preview_url? } }`

### Workspace Files & Spaces
- `POST /api/v1/users/:userId/files/upload` `{ filename, content_base64? | content? }` → `{ path, name, size }` (sanitized into `/home/agent/workspace/<name>`)
- `GET /api/v1/users/:userId/files?path=/home/agent/workspace` → `{ entries: DirEntry[] }`
- `GET /api/v1/users/:userId/files/read?path=...` → `{ path, content }`
- `POST /api/v1/users/:userId/files/write` `{ path, content }` → `{ written }`
- `GET /spaces/:userId/:name` → sandboxed `text/html` Space preview (`Content-Security-Policy: default-src 'self' 'unsafe-inline' data:;`)

### Cloud Computer (MicroVM) Lifecycle & Exec
- `POST /api/v1/users/:userId/vm/start` `{ memory_mib?, vcpus? }` → `SandboxInfo`
- `POST /api/v1/users/:userId/vm/suspend` → `SandboxInfo` (`SUSPENDED_WARM`, `host_rss_bytes: 0`)
- `POST /api/v1/users/:userId/vm/resume` → `SandboxInfo` (`RUNNING`, `resume_duration_ms`)
- `POST /api/v1/users/:userId/exec` `{ cmd, cwd? }` → `{ exit_code, stdout, stderr, pid }`

### Isolated Browser Cell & Human Takeover
- `GET /api/v1/users/:userId/browser/state` → `{ endpoint, cdp_state, vnc_ws_url }`
- `POST /api/v1/users/:userId/browser/start` → `BrowserCellEndpoint & { vnc_ws_url }`
- `POST /api/v1/users/:userId/browser/restart` → `BrowserCellEndpoint & { vnc_ws_url }`
- `POST /api/v1/users/:userId/browser/takeover` `{ reason?, thread_id? }` → `{ mode: "HUMAN_TAKEOVER", reason }`
- `POST /api/v1/users/:userId/browser/handback` `{ thread_id? }` → `HandbackResult` (`mode: "AGENT_ACTIVE"`)

### Sentinel Approvals & Surrogate Connectors (Zero-Plaintext)
- `GET /api/v1/users/:userId/connectors` → `{ user_id, connectors: TokenBindingMetadata[] }` (policy metadata only; zero secrets or hashes)
- `GET /api/v1/approvals?status=PENDING` → `{ approvals: ApprovalRecord[] }`
- `POST /api/v1/approvals/:id/approve` → `{ id, status: "APPROVED" }`
- `POST /api/v1/approvals/:id/deny` → `{ id, status: "DENIED" }`

### External 7×24 Scheduler
- `GET /api/v1/schedules?user_id=...` → `{ schedules: ScheduleRecord[] }`
- `POST /api/v1/schedules` `{ user_id, name, prompt, delay_ms?, interval_ms?, idle_suspend_ms? }` → `ScheduleRecord`
- `POST /api/v1/schedules/:id/trigger` → `ScheduleRunLog`
- `DELETE /api/v1/schedules/:id` → `{ ok }`

## 3. Real-Time SSE Streams

### Turn Execution Stream (`POST /api/v1/users/:userId/threads/:threadId/chat/stream`)
- Request body: `{ prompt: string, attachments?: string[] }`
- Response: `text/event-stream; charset=utf-8` (aborted cleanly when client closes connection / triggers `AbortSignal`).
- Events:
  - `status`: `{ message }`
  - `tool_start`: `{ step_id, tool, label, args }`
  - `tool_end`: `{ step_id, tool, label, ok, summary, result, duration_ms }`
  - `artifact`: `{ kind: "file" | "space", path, name, preview_url? }`
  - `takeover_required`: `{ reason }`
  - `done`: `{ turn: StructuredTurn }`
  - `error`: `{ error }`

### Per-User Resumable Sync Stream (`GET /api/v1/users/:userId/events`)
- Response: `text/event-stream; charset=utf-8` with numeric `id: <seq>` per event and periodic `: ping` keepalives.
- Reconnect with `Last-Event-ID: <seq>` (or `?last_event_id=<seq>`) immediately replays all buffered events with `id > seq`, enabling seamless Mobile background/foreground resume and multi-device sync.
- Events: `connected`, `vm_state`, `approval_update`, `browser_state`, `schedule_run`, `thread_updated`.

## 4. Live Browser Pixel & Input Stream (WebSocket)

- Endpoint: `vnc_ws_url` returned by `/api/v1/overview` or `/api/v1/users/:userId/browser/state` (hosted by `cdp-proxy` at `ws://<host>:<port>/vnc`, binary RFB 3.8 subprotocol).
- Host gate enforces `VIEW_ONLY` during `AGENT_ACTIVE` (drops pointer/key frames) and unlocks interactive input strictly during `HUMAN_TAKEOVER`, sending modifier keyUp + pointer release during `SYNCING_STATE` handback.
