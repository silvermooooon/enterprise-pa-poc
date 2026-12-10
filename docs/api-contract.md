# Enterprise Personal Agent — Backend API Contract (`/api/v1`)

This document specifies the strictly decoupled, platform-agnostic Backend API exposed by `@pa/control-plane` so **Web browsers**, **native Desktop apps**, and **Mobile apps** share a single canonical backend with zero server-side UI coupling.

## 1. Conventions & Multi-Client Headers

- **Base path**: `/api/v1/...` (legacy `/api/...` aliases are preserved for backward compatibility).
- **User scoping**: All user-owned resources are accessible at `/api/v1/users/:userId/...` as well as convenience unscoped paths (`/api/v1/threads`, `/api/v1/files`, `/api/v1/spaces`, `/api/v1/search`, `/api/v1/browser/...`, `/api/v1/connectors/...`, `/api/v1/events`) which resolve `user_id` from `?user_id=...` (defaulting to `user_a`).
- **Platform-agnostic payloads**: Every JSON response returns typed domain objects (`StructuredTurn`, `TurnContentBlock`, `ApprovalRecord`, `SandboxInfo`, `ScheduleRecord`, `SpaceRecord`, `BrowserTaskInfo`) — never backend-rendered HTML fragments. The sole HTML/Markdown preview route is `/spaces/:userId/:name`, which serves the user's own sandboxed Space artifact.
- **Standard request headers**:
  - `X-Client-Type`: `web` | `desktop` | `mobile` (also accepted as `?client_type=` for `EventSource` clients).
  - `Authorization`: `Bearer <token>` (passed through and allowed by CORS).
  - `Last-Event-ID`: numeric event cursor for resumable SSE replay on reconnect.
- **Standard response headers**:
  - `X-API-Version: v1`
  - `X-Client-Type: <normalized client type>`
  - CORS allows `Content-Type, Authorization, X-Client-Type, Last-Event-ID`.

## 2. REST Endpoints

### Overview, Health & Runtime Settings
- `GET /healthz` → `{ ok, service, api_version, llm_provider, llm_model }`
- `GET /api/v1/overview` → `{ api_version, client_type, llm, settings, pool_stats, sandboxes, approvals, allow_rules, schedules, browser_state, active_browser_task, browser_tasks, cdp_proxy_url, vnc_ws_url }`
- `GET /api/v1/settings` → `{ provider, model, api_mode, base_url, auto_suspend_seconds, has_api_key }` (never echoes raw API keys)
- `PATCH /api/v1/settings` `{ provider?, model?, base_url?, api_key?, api_mode?, auto_suspend_seconds? }` → updated public settings; emits `settings_updated` SSE event.

### Threads / Side Chats (Shared Cloud VM, Isolated Conversation Context)
- `GET /api/v1/users/:userId/threads?includeArchived=true` (alias `GET /api/v1/threads?includeArchived=true`) → `{ threads: ThreadSummary[] }` (returns pinned `id: "main"`, pinned/active Side Chats, and optionally archived threads with `pinned`, `archived`, `unread_count`, timestamps).
- `POST /api/v1/users/:userId/threads` (alias `POST /api/v1/threads`) `{ title? }` → `ThreadSummary`
- `PATCH /api/v1/users/:userId/threads/:threadId` (alias `PATCH /api/v1/threads/:threadId`) `{ title?, pinned?, archived?, unread_count? }` → `ThreadSummary`
- `DELETE /api/v1/users/:userId/threads/:threadId` (alias `DELETE /api/v1/threads/:threadId`) → `{ ok }`
- `GET /api/v1/users/:userId/threads/:threadId/messages` → `{ thread, turns: StructuredTurn[], messages }`
- `POST /api/v1/users/:userId/threads/:threadId/chat` `{ prompt, attachments? }` → `AgentTurnResult` (synchronous JSON)
- `POST /api/v1/users/:userId/chat/abort` (alias `POST /api/v1/chat/abort`) `{ thread_id? }` → `{ ok, aborted }`

`StructuredTurn.blocks` provides ordered platform-agnostic UI blocks:
- `{ type: "tool_timeline", steps: TurnStep[] }`
- `{ type: "markdown", text: string }`
- `{ type: "takeover", reason: string, status: "PENDING" | "COMPLETED" }`
- `{ type: "artifact" | "space", artifact: { kind, path, name, preview_url? } }`

### Unified Quick Search
- `GET /api/v1/users/:userId/search?q=...` (alias `GET /api/v1/search?q=...`) → `{ query, threads, spaces, schedules, files }`

### Workspace Files & Persistent Spaces
- `POST /api/v1/users/:userId/files/upload` `{ filename, content_base64? | content? }` → `{ path, name, size }` (sanitized into `/home/agent/workspace/<name>`)
- `GET /api/v1/users/:userId/files?path=/home/agent/workspace` → `{ entries: DirEntry[] }`
- `GET /api/v1/users/:userId/files/read?path=...` & `GET /api/v1/users/:userId/files/content?path=...` (alias `GET /api/v1/files/content?path=...`) → `{ path, content }`
- `POST /api/v1/users/:userId/files/write` & `PUT /api/v1/users/:userId/files/content` (alias `PUT /api/v1/files/content`) `{ path, content }` → `{ path, written }`
- `DELETE /api/v1/users/:userId/files?path=...` (alias `DELETE /api/v1/files?path=...`) → `{ ok, path }`
- `GET /api/v1/users/:userId/spaces` (alias `GET /api/v1/spaces`) → `{ spaces: SpaceRecord[] }` (backed by persistent `/home/agent/spaces/` & `/home/agent/workspace/spaces/` inside MicroVM)
- `POST /api/v1/users/:userId/spaces` (alias `POST /api/v1/spaces`) `{ name, content? | html?, format?: "html" | "md" }` → `SpaceRecord`
- `GET /spaces/:userId/:name` → sandboxed `text/html` or `text/markdown` Space preview (`Content-Security-Policy: default-src 'self' 'unsafe-inline' data:;`)

### Cloud Computer (MicroVM) Lifecycle & Exec
- `POST /api/v1/users/:userId/vm/start` `{ memory_mib?, vcpus? }` → `SandboxInfo`
- `POST /api/v1/users/:userId/vm/suspend` → `SandboxInfo` (`SUSPENDED_WARM`, `host_rss_bytes: 0`)
- `POST /api/v1/users/:userId/vm/resume` → `SandboxInfo` (`RUNNING`, `resume_duration_ms`)
- `POST /api/v1/users/:userId/exec` `{ cmd, cwd? }` → `{ exit_code, stdout, stderr, pid }`

### Isolated Browser Cell & Human Takeover
- `GET /api/v1/users/:userId/browser/state` → `{ endpoint, cdp_state, vnc_ws_url, active_task, tasks }`
- `POST /api/v1/users/:userId/browser/start` → `BrowserCellEndpoint & { vnc_ws_url, active_task }`
- `POST /api/v1/users/:userId/browser/restart` → `BrowserCellEndpoint & { vnc_ws_url, active_task }`
- `POST /api/v1/users/:userId/browser/takeover` `{ reason?, thread_id? }` → `{ mode: "HUMAN_TAKEOVER", reason }`
- `POST /api/v1/users/:userId/browser/handback` `{ thread_id? }` → `HandbackResult` (`mode: "AGENT_ACTIVE"`)
- `POST /api/v1/users/:userId/browser/navigate` (alias `POST /api/v1/browser/navigate`) `{ action: "goto" | "back" | "forward" | "reload", url? }` → `{ ok, url?, title?, blocked_by_takeover?, error? }`
- `POST /api/v1/users/:userId/browser/stop` (alias `POST /api/v1/browser/stop`) → `{ ok, task }`

### Sentinel Approvals & Surrogate Connectors (Zero-Plaintext)
- `GET /api/v1/users/:userId/connectors` → `{ user_id, connectors: TokenBindingMetadata[], allow_rules: AllowRule[], audit_events: AuditEvent[] }` (policy metadata only; zero secrets or hashes)
- `PATCH /api/v1/users/:userId/connectors/:tokenId/policy` (alias `PATCH /api/v1/connectors/:tokenId/policy`) `{ policy: "ALLOW" | "ESCALATE" | "DENY" }` → `{ binding, policy }`
- `GET /api/v1/approvals?status=PENDING` → `{ approvals: ApprovalRecord[], pending: ApprovalRecord[], history: ApprovalRecord[], allow_rules: AllowRule[] }`
- `POST /api/v1/approvals/:id/decision` `{ decision: "allow_once" | "allow_always" | "deny", scope?: "destination_domain" | "connector" }` → `{ id, status, decision, scope?, allow_rule? }` (persists auto-allow rule in Sentinel when `allow_always` is chosen)
- `POST /api/v1/approvals/:id/approve` → `{ id, status: "APPROVED" }`
- `POST /api/v1/approvals/:id/deny` → `{ id, status: "DENIED" }`

### External 7×24 Scheduler (`/api/v1/cron` & `/api/v1/schedules`)
- `GET /api/v1/cron?user_id=...` (alias `GET /api/v1/schedules`) → `{ schedules: ScheduleRecord[], jobs: ScheduleRecord[] }`
- `POST /api/v1/cron` (alias `POST /api/v1/schedules`) `{ user_id, name, prompt, delay_ms?, interval_ms?, idle_suspend_ms? }` → `ScheduleRecord`
- `PATCH /api/v1/cron/:id` (alias `PATCH /api/v1/schedules/:id`) `{ name?, prompt?, delay_ms?, interval_ms?, paused?, enabled? }` → `ScheduleRecord`
- `POST /api/v1/cron/:id/run` (alias `POST /api/v1/schedules/:id/trigger`) → `ScheduleRunLog` (automatically wakes suspended VM if needed)
- `DELETE /api/v1/cron/:id` (alias `DELETE /api/v1/schedules/:id`) → `{ ok }`

## 3. Real-Time SSE Streams

### Turn Execution Stream (`POST /api/v1/users/:userId/threads/:threadId/chat/stream`)
- Request body: `{ prompt: string, attachments?: string[] }`
- Response: `text/event-stream; charset=utf-8` (aborted cleanly when client closes connection or calls `/api/v1/chat/abort`).
- Events:
  - `status`: `{ message }`
  - `tool_start`: `{ step_id, tool, label, args }`
  - `tool_end`: `{ step_id, tool, label, ok, summary, result, duration_ms }`
  - `artifact`: `{ kind: "file" | "space", path, name, preview_url? }`
  - `takeover_required`: `{ reason }`
  - `done`: `{ turn: StructuredTurn }`
  - `error`: `{ error }`

### Per-User Resumable Sync Stream (`GET /api/v1/users/:userId/events` & `GET /api/v1/events`)
- Response: `text/event-stream; charset=utf-8` with numeric `id: <seq>` per event and periodic `: ping` keepalives.
- Reconnect with `Last-Event-ID: <seq>` (or `?last_event_id=<seq>`) immediately replays all buffered events with `id > seq`, enabling seamless Mobile background/foreground resume and multi-device sync.
- Events: `connected`, `vm_state`, `approval_update`, `browser_state`, `schedule_run`, `thread_updated`, `file_updated`, `space_updated`, `connector_updated`, `settings_updated`.

## 4. Live Browser Pixel & Input Stream (WebSocket)

- Endpoint: `vnc_ws_url` returned by `/api/v1/overview` or `/api/v1/users/:userId/browser/state` (hosted by `cdp-proxy` at `ws://<host>:<port>/vnc`, binary RFB 3.8 subprotocol).
- Host gate enforces `VIEW_ONLY` during `AGENT_ACTIVE` (drops pointer/key frames) and unlocks interactive input strictly during `HUMAN_TAKEOVER`, sending modifier keyUp + pointer release during `SYNCING_STATE` handback.
