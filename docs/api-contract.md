# Enterprise Personal Agent — Backend API Contract (`/api/v1`)

> **PoC scope.** Read [the product and architecture baseline](enterprise-pa-design.md) before extending these endpoints. In the enterprise design, Gateway identity and current authorization govern every operation. A supplied user ID or local default cannot establish the caller's identity or Room permissions.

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
- `GET /api/v1/overview` → `{ api_version, client_type, llm, settings, pool_stats, sandboxes, approvals, allow_rules, schedules, browser_state, active_browser_task, browser_tasks, avatar_status, active_workers, web_search_mode, cdp_proxy_url, vnc_ws_url }`
- `GET /api/v1/settings` → `{ provider, model, api_mode, web_search_mode, base_url, auto_suspend_seconds, has_api_key }` (never echoes raw API keys; `web_search_mode` is `"openai_responses_native" | "browser_fallback" | "mock_native"`)
- `PATCH /api/v1/settings` `{ provider?, model?, base_url?, api_key?, api_mode?, auto_suspend_seconds? }` → updated public settings; emits `settings_updated` SSE event.

### Threads / Side Chats (Shared Cloud VM, Isolated Conversation Context & Incognito Mode)
- `GET /api/v1/users/:userId/threads?includeArchived=true` (alias `GET /api/v1/threads?includeArchived=true`) → `{ threads: ThreadSummary[] }` (returns pinned `id: "main"`, pinned/active Side Chats, `incognito`, `working_context`, and optionally archived threads).
- `POST /api/v1/users/:userId/threads` (alias `POST /api/v1/threads`) `{ title?, incognito?: boolean }` → `ThreadSummary` (`incognito: true` guarantees zero memory writes and exclusion from Dreaming)
- `PATCH /api/v1/users/:userId/threads/:threadId` (alias `PATCH /api/v1/threads/:threadId`) `{ title?, pinned?, archived?, unread_count? }` → `ThreadSummary`
- `DELETE /api/v1/users/:userId/threads/:threadId` (alias `DELETE /api/v1/threads/:threadId`) → `{ ok }`
- `POST /api/v1/users/:userId/threads/:threadId/compact` (alias `POST /api/v1/threads/:threadId/compact`) `{ mode?: "compact" | "reset_handoff" }` → `{ ok, compacted, reason?, tokens_before, tokens_after, messages_compacted, summary, working_context, turn }` (never inflates tokens on already-short threads)
- `GET /api/v1/users/:userId/threads/:threadId/messages` → `{ thread, turns: StructuredTurn[], messages }`
- `POST /api/v1/users/:userId/threads/:threadId/chat` `{ prompt, attachments? }` → `AgentTurnResult` (synchronous JSON)
- `POST /api/v1/users/:userId/chat/abort` (alias `POST /api/v1/chat/abort`) `{ thread_id? }` → `{ ok, aborted }`

`StructuredTurn.blocks` provides ordered platform-agnostic UI blocks:
- `{ type: "tool_timeline", steps: TurnStep[] }`
- `{ type: "markdown", text: string }`
- `{ type: "takeover", reason: string, status: "PENDING" | "COMPLETED" }`
- `{ type: "artifact" | "space", artifact: { kind, path, name, preview_url? } }`
- `{ type: "compaction_divider", mode, tokens_before, tokens_after, messages_compacted, summary }`
- `{ type: "outbox_notice", source, title, message }`
- `{ type: "worker_sources", sources: WebSearchResultItem[], activity_id?, worker_id? }`

`StructuredTurn` also carries optional Stage 8 fields: `stream_lane?: "main" | "subagent"`, `proactive?: boolean`, `activity_id?: string`, `worker_id?: string`, `sources?: WebSearchResultItem[]`, `quick_replies?: string[]`.

### Unified Quick Search
- `GET /api/v1/users/:userId/search?q=...` (alias `GET /api/v1/search?q=...`) → `{ query, threads, spaces, schedules, files }`

### Workspace Files & Persistent Spaces
- `POST /api/v1/users/:userId/files/upload` `{ filename, content_base64? | content? }` → `{ path, name, size }` (sanitized into `/home/agent/workspace/<name>`)
- `GET /api/v1/users/:userId/files?path=/home/agent/workspace&wake=1` → `{ entries: DirEntry[], vm_cold?: boolean }` (returns empty cold list without booting VM unless `?wake=1` or VM is already running)
- `GET /api/v1/users/:userId/files/read?path=...` & `GET /api/v1/users/:userId/files/content?path=...` (alias `GET /api/v1/files/content?path=...`) → `{ path, content }`
- `POST /api/v1/users/:userId/files/write` & `PUT /api/v1/users/:userId/files/content` (alias `PUT /api/v1/files/content`) `{ path, content }` → `{ path, written }`
- `DELETE /api/v1/users/:userId/files?path=...` (alias `DELETE /api/v1/files?path=...`) → `{ ok, path }`
- `GET /api/v1/users/:userId/spaces?wake=1` (alias `GET /api/v1/spaces`) → `{ spaces: SpaceRecord[], vm_cold?: boolean }` (backed by persistent `/home/agent/spaces/` & `/home/agent/workspace/spaces/` inside MicroVM; lazy-boot safe unless `?wake=1`)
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

### External 7×24 Scheduler & Follow-Up Timers (`/api/v1/cron` & `/api/v1/schedules`)
- `GET /api/v1/cron?user_id=...` (alias `GET /api/v1/schedules`) → `{ schedules: ScheduleRecord[], jobs: ScheduleRecord[] }` (`kind: "schedule" | "follow_up"`)
- `POST /api/v1/cron` (alias `POST /api/v1/schedules`) `{ user_id, kind?: "schedule" | "follow_up", name, prompt, tracker_id?, delay_ms?, interval_ms?, idle_suspend_ms? }` → `ScheduleRecord`
- `PATCH /api/v1/cron/:id` (alias `PATCH /api/v1/schedules/:id`) `{ name?, prompt?, delay_ms?, interval_ms?, paused?, enabled? }` → `ScheduleRecord`
- `POST /api/v1/cron/:id/run` (alias `POST /api/v1/schedules/:id/trigger`) → `ScheduleRunLog` (enqueues through Event Inbox; automatically wakes suspended VM if needed)
- `DELETE /api/v1/cron/:id` (alias `DELETE /api/v1/schedules/:id`) → `{ ok }`

### Multi-Tier Memory & Offline Dreaming (`/api/v1/memory/*`)
- `GET /api/v1/memory/overview?user_id=...&wake=1` → `{ soul, memory_md: { lines, bytes, size, max_lines: 200, max_bytes: 25600 }, counts, broken_links, files, last_dream, dream_in_progress, dream_config, working_context, vm_cold?: boolean }` (returns lightweight cold metadata without booting VM unless `?wake=1` or VM is already running)
- `GET /api/v1/memory/search?user_id=...&q=...` → `{ query, hits: MemorySearchHit[] }` (hybrid BM25 + salience + recency)
- `POST /api/v1/memory/note` `{ scope?, category?, path?, title?, content, evidence?, traps?, salience?, trust_tier?, replace? }` → `{ ok, path, sanitized_warnings? }` (strict HTTP 400 on path traversal / `%2e%2e` / untrusted SOUL/rule writes; HTTP 403 on cross-tenant `user_id` mismatch)
- `DELETE /api/v1/memory/note?user_id=...&path=...` (or `?fact=...`) → `{ ok, removed_paths, updated_paths }` (strict HTTP 400 on path traversal / `%2e%2e`)
- `POST /api/v1/memory/import` `{ user_id?, text, source_name? }` → `{ ok, imported_facts, skipped_transient, skipped_sensitive, note_path, index_stats }`
- `POST /api/v1/memory/reset` `{ user_id? }` → Muse-parity path-traversal-guarded reset of `MEMORY.md` & `memory/*` (preserving `SOUL.md`, workspace files, spaces, chats, goals) + reindex
- `POST /api/v1/memory/reindex` `{ user_id? }` → `{ ok, stats, broken_links }`
- `POST /api/v1/memory/dream` `{ user_id?, trigger?, force? }` → triggers 5-phase offline Dreaming consolidation (wakes suspended VM if needed, serialized via Event Inbox + single-flight Dream Lock), returns `DreamDiaryEntry`
- `GET /api/v1/memory/dreams?user_id=...` → `{ dreams: DreamDiaryEntry[], dream_in_progress }`
- `POST /api/v1/memory/dreams/:id/rollback` → surgical 1-click rollback from `/home/agent/memory/.snapshots/<dream_id>/` + reindex
- `PATCH /api/v1/memory/dream/config` `{ auto_dream_enabled?, min_pending_episodes?, idle_suspend_ms? }` → `DreamConfig`

### Continuous Tracking, Goals, Event Inbox & Quiet Outbox
- `GET /api/v1/tracking?user_id=...` → `{ tracking: TrackingItem[], goals: TrackingItem[], completed: TrackingItem[], inbox_stats, outbox_stats }`
- `POST /api/v1/tracking` `{ user_id?, kind: "tracking" | "goal", title, description?, criteria?, category?, parent_id?, check_type?, check_target?, cadence_ms?, notify_on? }` → `TrackingItem`
- `PATCH /api/v1/tracking/:id` `{ title?, status?, criteria?, momentum?, ... }` → `TrackingItem`
- `DELETE /api/v1/tracking/:id` → `{ ok }`
- `POST /api/v1/tracking/:id/check` `{ user_id?, dedup_key? }` → serialized via Event Inbox; wakes suspended VM, performs SHA-256 pre-diffing, evaluates Quiet Outbox materiality & `reported.md` deduplication
- `GET /api/v1/inbox?user_id=...` → `{ events: InboxEventRecord[], stats }`
- `GET /api/v1/outbox?user_id=...` → `{ records: OutboxRecord[], stats }`

### Interactive Async Sub-Agent Workers & Activity Runs (Stage 8 — Multi-Tenant Enforced)
All routes enforce strict `record.user_id === :userId` ownership (returning HTTP `403` on cross-tenant access; never trusting `body.user_id` over `:userId`).
- `GET /api/v1/users/:userId/activities?limit=50` (alias `GET /api/v1/activities`) → `{ activities: ActivityRunWithSubagents[], avatar_status: AvatarStatusState }` (sorted newest first; includes `main_steps` and nested `subagents[]` with every step, source list, fetched page metadata, and `summary`)
- `GET /api/v1/users/:userId/activities/:activityId` → `ActivityRunWithSubagents` (HTTP `403` on cross-tenant access, `404` if not found)
- `GET /api/v1/users/:userId/workers?status=running|completed|stopped|failed` (alias `GET /api/v1/workers`) → `{ workers: SubAgentWorker[], avatar_status: AvatarStatusState }`
- `GET /api/v1/users/:userId/workers/:workerId` → `SubAgentWorker` (HTTP `403` on cross-tenant access, `404` if not found)
- `POST /api/v1/users/:userId/workers/:workerId/steer` `{ instruction: string }` → `{ ok, worker, activity }` (enqueues high-priority mid-flight steering directive into running worker; HTTP `409` if worker is not running, `403` if wrong tenant)
- `POST /api/v1/users/:userId/workers/:workerId/stop` `{ reason?: string }` → `{ ok, worker, activity }` (aborts running worker immediately and suppresses any stale completion push; HTTP `403` if wrong tenant)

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
- Events: `connected`, `vm_state`, `approval_update`, `browser_state`, `schedule_run`, `thread_updated`, `file_updated`, `space_updated`, `connector_updated`, `settings_updated`, `memory_updated`, `dream_started`, `dream_completed`, `tracking_updated`, `outbox_dispatched`, `context_compacted`, `avatar_status`, `activity_created`, `activity_updated`, `activity_completed`, `worker_spawned`, `worker_step`, `worker_steered`, `worker_completed`, `worker_stopped`, `worker_failed`, `assistant_proactive_message`.

## 4. Live Browser Pixel & Input Stream (WebSocket)

- Endpoint: `vnc_ws_url` returned by `/api/v1/overview` or `/api/v1/users/:userId/browser/state` (hosted by `cdp-proxy` at `ws://<host>:<port>/vnc`, binary RFB 3.8 subprotocol).
- Host gate enforces `VIEW_ONLY` during `AGENT_ACTIVE` (drops pointer/key frames) and unlocks interactive input strictly during `HUMAN_TAKEOVER`, sending modifier keyUp + pointer release during `SYNCING_STATE` handback.
