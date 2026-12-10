// Pure decoupled API client for the Enterprise Personal Agent Backend (/api/v1).
// Zero backend/Node/VM coupling; shared identically across Web, Desktop, and Mobile clients.

export const API_BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "").replace(/\/+$/, "");
const CLIENT_TYPE = "web";

function apiHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Client-Type": CLIENT_TYPE,
    ...extra,
  };
  const token = (import.meta.env.VITE_API_TOKEN as string | undefined)?.trim();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

export interface SandboxInfo {
  sandbox_id: string;
  user_id: string;
  state: string;
  vcpus: number;
  memory_mib: number;
  host_pid: number;
  host_rss_bytes: number;
  boot_duration_ms: number;
  clone_duration_ms?: number;
  resume_duration_ms: number;
  bootloader?: string;
}

export interface PoolStats {
  driver: string;
  max_active_vms: number;
  max_active_ram_mib: number;
  active_vms: number;
  peak_active_vms: number;
  active_ram_mib: number;
  total_host_rss_bytes: number;
  sandboxes_total: number;
}

export interface ApprovalRecord {
  id: string;
  sandbox_id: string;
  user_id: string;
  method: string;
  url: string;
  host: string;
  path: string;
  token_id: string;
  status: string;
  decision_mode?: string;
  scope?: string;
  created_at: string;
  decided_at?: string;
}

export interface AllowRule {
  key: string;
  sandbox_id: string;
  user_id: string;
  scope: "destination_domain" | "connector";
  host?: string;
  token_id?: string;
  created_at: string;
}

export interface ConnectorBinding {
  token_id: string;
  user_id: string;
  sandbox_id: string;
  allowed_hosts: string[];
  allowed_path_prefixes?: string[];
  allowed_methods?: string[];
  deny_path_patterns?: string[];
  require_approval_methods?: string[];
  block_when_tainted: boolean;
  expires_at: string;
  created_at: string;
}

export interface AuditEventRecord {
  timestamp: string;
  sandbox_id: string;
  user_id: string;
  method: string;
  host: string;
  path: string;
  decision: string;
  reason: string;
  status: number;
}

export interface ScheduleRunLog {
  run_id: string;
  started_at: string;
  finished_at?: string;
  woke_from_state: string;
  status: string;
  output?: string;
  error?: string;
  auto_suspended?: boolean;
}

export interface ScheduleRecord {
  id: string;
  user_id: string;
  kind?: "schedule" | "follow_up";
  name: string;
  prompt: string;
  tracker_id?: string;
  delay_ms?: number;
  interval_ms?: number;
  next_run_at?: number;
  idle_suspend_ms: number;
  enabled: boolean;
  runs: ScheduleRunLog[];
  created_at: string;
}

export interface BrowserState {
  mode: "AGENT_ACTIVE" | "PAUSING_AGENT" | "HUMAN_TAKEOVER" | "SYNCING_STATE";
  blocked_writes: number;
  blocked_policy: number;
  scrubbed_events: number;
  dropped_rfb_inputs: number;
  modifier_resets_sent: number;
}

export interface BrowserTaskInfo {
  id: string;
  title: string;
  url: string;
  domain: string;
  status: "idle" | "working" | "needs_you" | "completed" | "failed";
  reason?: string;
  thread_id?: string;
  thumbnail_b64?: string;
  updated_at: string;
}

export interface SpaceRecord {
  id: string;
  name: string;
  filename: string;
  path: string;
  format: "html" | "md";
  preview_url: string;
  size: number;
  updated_at?: string;
}

export type WebSearchMode = "openai_responses_native" | "browser_fallback" | "mock_native";

export interface RuntimeSettings {
  provider: string;
  model: string;
  api_mode: string;
  web_search_mode?: WebSearchMode;
  base_url: string;
  auto_suspend_seconds: number;
  has_api_key: boolean;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  published_at?: string;
}

export type ActivityStatus = "running" | "completed" | "stopped" | "failed";
export type WorkerProfile = "research" | "sandbox" | "browser" | "general";
export type WorkerStepKind =
  | "web_search"
  | "web_fetch"
  | "sandbox_exec"
  | "egress_fetch"
  | "browser"
  | "memory"
  | "thinking"
  | "steered"
  | "stopped";

export interface ActivityStep {
  id: string;
  kind: "started" | "spawn_worker" | "steered" | "stopped" | "completed" | "failed";
  status: "running" | "completed" | "failed" | "stopped";
  title: string;
  subtitle?: string;
  detail?: string;
  worker_id?: string;
  timestamp: string;
}

export interface FetchedPageSummary {
  title: string;
  domain: string;
  url: string;
  final_url: string;
  fetched_at: string;
  total_lines: number;
  excerpt: string;
}

export interface WorkerStep {
  id: string;
  kind: WorkerStepKind;
  status: "running" | "completed" | "failed";
  title: string;
  subtitle?: string;
  detail?: string;
  query?: string;
  url?: string;
  sources?: WebSearchResultItem[];
  fetched_page?: FetchedPageSummary;
  latency_ms?: number;
  started_at: string;
  completed_at?: string;
}

export interface SubAgentWorker {
  id: string;
  activity_id: string;
  user_id: string;
  thread_id: string;
  incognito?: boolean;
  subagent_index: number;
  subagent_label: string;
  title: string;
  goal: string;
  profile: WorkerProfile;
  status: ActivityStatus;
  current_subtitle: string;
  steps: WorkerStep[];
  steering_queue: string[];
  sources: WebSearchResultItem[];
  result_summary?: string;
  error?: string;
  started_at: string;
  updated_at: string;
  completed_at?: string;
}

export interface ActivityRunWithSubagents {
  id: string;
  user_id: string;
  thread_id: string;
  incognito?: boolean;
  title: string;
  subtitle: string;
  status: ActivityStatus;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  main_steps: ActivityStep[];
  worker_ids: string[];
  summary?: string;
  sources?: WebSearchResultItem[];
  created_files?: string[];
  subagents: SubAgentWorker[];
}

export interface AvatarStatusState {
  state: "idle" | "working";
  label: string;
  subtitle?: string;
  activity_id?: string;
  worker_id?: string;
  active_workers_count: number;
}

export interface OverviewResponse {
  api_version: string;
  client_type: string;
  llm: { provider: string; model: string; api_mode?: string };
  settings?: RuntimeSettings;
  pool_stats?: PoolStats | null;
  sandboxes: SandboxInfo[];
  approvals: ApprovalRecord[];
  allow_rules?: AllowRule[];
  schedules: ScheduleRecord[];
  browser_state: BrowserState | null;
  active_browser_task?: BrowserTaskInfo | null;
  browser_tasks?: BrowserTaskInfo[];
  avatar_status?: AvatarStatusState;
  active_workers?: SubAgentWorker[];
  web_search_mode?: WebSearchMode;
  vnc_ws_url: string | null;
}

export interface WorkingContextStats {
  thread_id: string;
  working_tokens: number;
  budget_tokens: number;
  compact_threshold_tokens: number;
  compaction_count: number;
  masked_tool_outputs: number;
  last_compacted_at?: string;
  last_compaction_summary?: string;
}

export interface ThreadSummary {
  id: string;
  user_id: string;
  title: string;
  is_main: boolean;
  incognito?: boolean;
  pinned: boolean;
  archived: boolean;
  unread_count: number;
  created_at: string;
  updated_at: string;
  message_count: number;
  working_context?: WorkingContextStats;
}

export interface TurnStep {
  step_id: string;
  tool: string;
  label: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  result: string;
  duration_ms: number;
}

export interface TurnArtifact {
  kind: "file" | "space";
  path: string;
  name: string;
  preview_url?: string;
}

export type TurnContentBlock =
  | { type: "markdown"; text: string }
  | { type: "tool_timeline"; steps: TurnStep[] }
  | { type: "artifact"; artifact: TurnArtifact }
  | { type: "space"; artifact: TurnArtifact }
  | { type: "takeover"; reason: string; status: "PENDING" | "COMPLETED" }
  | {
      type: "compaction_divider";
      mode: "compact" | "reset_handoff";
      tokens_before: number;
      tokens_after: number;
      messages_compacted: number;
      summary: string;
    }
  | { type: "outbox_notice"; source: string; title: string; message: string }
  | { type: "worker_sources"; sources: WebSearchResultItem[]; activity_id?: string; worker_id?: string };

export interface MistakeCorrectionRecord {
  path: string;
  subject: string;
  before: string;
  after: string;
  evidence_episode_id: string;
  reason: string;
}

export interface RepairedLinkRecord {
  source_path: string;
  original_target: string;
  action: "repointed" | "created_page";
  resolved_path: string;
}

export interface DreamDiaryEntry {
  dream_id: string;
  user_id: string;
  started_at: string;
  finished_at: string;
  trigger: "manual" | "auto" | "scheduled";
  woke_vm: boolean;
  woke_from_state: string;
  episodes_reviewed: number;
  facts_added: number;
  mistakes_corrected: MistakeCorrectionRecord[];
  wiki_pages_updated: string[];
  links_repaired: RepairedLinkRecord[];
  entries_promoted: number;
  entries_demoted: number;
  secrets_scrubbed: number;
  injections_blocked: number;
  memory_md_lines_before: number;
  memory_md_lines_after: number;
  memory_md_bytes_after: number;
  abstraction_ratio: number;
  snapshot_dir: string;
  rolled_back?: boolean;
  rolled_back_at?: string;
  summary: string;
}

export interface DreamConfig {
  auto_dream_enabled: boolean;
  min_pending_episodes: number;
  idle_suspend_ms: number;
}

export interface MemoryOverviewResponse {
  user_id: string;
  soul: { path: string; size: number; lines: number; modified_at: string; preview: string };
  memory_md: {
    path: string;
    size: number;
    bytes: number;
    lines: number;
    max_lines: number;
    max_bytes: number;
    modified_at: string;
    preview: string;
  };
  counts: {
    notes: number;
    wiki_pages: number;
    broken_links: number;
    episodes: number;
    pending_episodes: number;
    tracking_files: number;
  };
  broken_links: Array<{ source_path: string; target: string }>;
  files: Array<{ path: string; name: string; layer: string; size: number; lines: number; modified_at: string }>;
  wiki_index_path: string;
  reported_path: string;
  last_dream: DreamDiaryEntry | null;
  dream_in_progress: boolean;
  dream_config: DreamConfig;
  working_context: WorkingContextStats;
}

export interface TrackingTimelineEntry {
  id: string;
  ts: string;
  kind: "created" | "check" | "change" | "suppressed" | "error" | "status_change" | "note";
  summary: string;
  value?: string;
  diff?: string;
  disposition?: "dispatched" | "suppressed_no_change" | "suppressed_duplicate";
}

export interface TrackingItem {
  id: string;
  user_id: string;
  kind: "tracking" | "goal";
  title: string;
  description?: string;
  criteria?: string;
  status: "active" | "needs_attention" | "paused" | "completed";
  category?: "productivity" | "career" | "finance" | "health" | "interests" | "custom";
  parent_id?: string;
  check_type?: "file" | "command" | "url" | "prompt";
  check_target?: string;
  cadence_ms?: number;
  notify_on: "change_only" | "always" | "threshold";
  last_value?: string;
  previous_value?: string;
  last_state_hash?: string;
  momentum?: string;
  diff_summary?: string;
  last_checked_at?: string;
  last_disposition?: "dispatched" | "suppressed_no_change" | "suppressed_duplicate";
  consecutive_errors: number;
  linked_cron_ids: string[];
  linked_memory_paths: string[];
  linked_space_slugs: string[];
  timeline: TrackingTimelineEntry[];
  created_at: string;
  updated_at: string;
}

export interface TrackingListResponse {
  tracking: TrackingItem[];
  goals: TrackingItem[];
  completed: TrackingItem[];
  inbox_stats: {
    total: number;
    pending: number;
    processing: number;
    done: number;
    failed: number;
    deduplicated: number;
    active_worker: boolean;
  };
  outbox_stats: {
    total: number;
    dispatched: number;
    suppressed_no_change: number;
    suppressed_duplicate: number;
  };
}

export interface StructuredTurn {
  id: string;
  thread_id: string;
  user_id: string;
  user_prompt: string;
  attachments: string[];
  steps: TurnStep[];
  reply: string;
  artifacts: TurnArtifact[];
  blocks: TurnContentBlock[];
  takeover_requested: boolean;
  takeover_reason?: string;
  provider: string;
  model: string;
  created_at: string;
  completed_at: string;
  aborted?: boolean;
  stream_lane?: "main" | "subagent";
  proactive?: boolean;
  activity_id?: string;
  worker_id?: string;
  sources?: WebSearchResultItem[];
  quick_replies?: string[];
}

export interface DirEntry {
  name: string;
  is_dir: boolean;
  size: number;
  mode: number;
}

export interface UnifiedSearchResult {
  query: string;
  threads: ThreadSummary[];
  spaces: SpaceRecord[];
  schedules: ScheduleRecord[];
  files: Array<{ name: string; path: string; size: number; is_dir: boolean }>;
}

export type ChatStreamEvent =
  | { event: "status"; data: { message: string } }
  | { event: "tool_start"; data: { step_id: string; tool: string; label: string; args: Record<string, unknown> } }
  | {
      event: "tool_end";
      data: {
        step_id: string;
        tool: string;
        label: string;
        ok: boolean;
        summary: string;
        result: string;
        duration_ms: number;
      };
    }
  | { event: "artifact"; data: TurnArtifact }
  | { event: "takeover_required"; data: { reason: string } }
  | { event: "done"; data: { turn: StructuredTurn } }
  | { event: "error"; data: { error: string } };

async function reqJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: apiHeaders({
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    }),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const apiClient = {
  spacePreviewUrl(userId: string, spaceName: string): string {
    return `${API_BASE}/spaces/${encodeURIComponent(userId)}/${encodeURIComponent(spaceName)}`;
  },

  getOverview(userId = "user_a"): Promise<OverviewResponse> {
    return reqJson<OverviewResponse>(`/api/v1/overview?user_id=${encodeURIComponent(userId)}`);
  },

  getSettings(): Promise<RuntimeSettings> {
    return reqJson<RuntimeSettings>("/api/v1/settings");
  },

  updateSettings(patch: {
    provider?: string;
    model?: string;
    base_url?: string;
    api_key?: string;
    auto_suspend_seconds?: number;
  }): Promise<RuntimeSettings> {
    return reqJson<RuntimeSettings>("/api/v1/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  search(userId: string, q: string): Promise<UnifiedSearchResult> {
    return reqJson<UnifiedSearchResult>(
      `/api/v1/users/${encodeURIComponent(userId)}/search?q=${encodeURIComponent(q)}`,
    );
  },

  listThreads(userId: string, includeArchived = true): Promise<{ threads: ThreadSummary[] }> {
    return reqJson<{ threads: ThreadSummary[] }>(
      `/api/v1/users/${encodeURIComponent(userId)}/threads?includeArchived=${includeArchived ? "true" : "false"}`,
    );
  },

  createThread(userId: string, title?: string, incognito = false): Promise<ThreadSummary> {
    return reqJson<ThreadSummary>(`/api/v1/users/${encodeURIComponent(userId)}/threads`, {
      method: "POST",
      body: JSON.stringify({ ...(title ? { title } : {}), ...(incognito ? { incognito: true } : {}) }),
    });
  },

  compactThread(
    userId: string,
    threadId: string,
    mode: "compact" | "reset_handoff" = "compact",
  ): Promise<{
    ok: boolean;
    compacted: boolean;
    reason?: string;
    thread_id: string;
    mode: string;
    tokens_before: number;
    tokens_after: number;
    messages_compacted: number;
    summary: string;
    working_context: WorkingContextStats;
    turn: StructuredTurn | null;
  }> {
    return reqJson(
      `/api/v1/users/${encodeURIComponent(userId)}/threads/${encodeURIComponent(threadId)}/compact`,
      {
        method: "POST",
        body: JSON.stringify({ mode }),
      },
    );
  },

  updateThread(
    userId: string,
    threadId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; unread_count?: number },
  ): Promise<ThreadSummary> {
    return reqJson<ThreadSummary>(
      `/api/v1/users/${encodeURIComponent(userId)}/threads/${encodeURIComponent(threadId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
  },

  deleteThread(userId: string, threadId: string): Promise<{ ok: boolean }> {
    return reqJson<{ ok: boolean }>(
      `/api/v1/users/${encodeURIComponent(userId)}/threads/${encodeURIComponent(threadId)}`,
      { method: "DELETE" },
    );
  },

  getThreadMessages(
    userId: string,
    threadId: string,
  ): Promise<{ thread: ThreadSummary; turns: StructuredTurn[] }> {
    return reqJson<{ thread: ThreadSummary; turns: StructuredTurn[] }>(
      `/api/v1/users/${encodeURIComponent(userId)}/threads/${encodeURIComponent(threadId)}/messages`,
    );
  },

  abortChat(userId: string, threadId?: string): Promise<{ ok: boolean; aborted: boolean }> {
    return reqJson<{ ok: boolean; aborted: boolean }>(
      `/api/v1/users/${encodeURIComponent(userId)}/chat/abort`,
      {
        method: "POST",
        body: JSON.stringify(threadId ? { thread_id: threadId } : {}),
      },
    );
  },

  async streamChat(
    userId: string,
    threadId: string,
    payload: { prompt: string; attachments?: string[] },
    onEvent: (evt: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await fetch(
      `${API_BASE}/api/v1/users/${encodeURIComponent(userId)}/threads/${encodeURIComponent(threadId)}/chat/stream`,
      {
        method: "POST",
        headers: apiHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" }),
        body: JSON.stringify(payload),
        signal,
      },
    );
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      throw new Error(txt || `Stream failed: HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const dispatchBlock = (block: string) => {
      let eventName = "message";
      const dataLines: string[] = [];
      for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(":")) continue;
        if (rawLine.startsWith("event:")) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      try {
        const parsed = JSON.parse(dataLines.join("\n"));
        onEvent({ event: eventName, data: parsed } as ChatStreamEvent);
      } catch {}
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) dispatchBlock(part);
      }
    }
    if (buffer.trim()) {
      dispatchBlock(buffer);
    }
  },

  uploadFile(
    userId: string,
    filename: string,
    contentBase64: string,
  ): Promise<{ path: string; name: string; size: number }> {
    return reqJson<{ path: string; name: string; size: number }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files/upload`,
      {
        method: "POST",
        body: JSON.stringify({ filename, content_base64: contentBase64 }),
      },
    );
  },

  listFiles(userId: string, dirPath: string, wake = false): Promise<{ entries: DirEntry[]; vm_cold?: boolean }> {
    return reqJson<{ entries: DirEntry[]; vm_cold?: boolean }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files?path=${encodeURIComponent(dirPath)}${wake ? "&wake=1" : ""}`,
    );
  },

  readFile(userId: string, filePath: string): Promise<{ path: string; content: string }> {
    return reqJson<{ path: string; content: string }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files/content?path=${encodeURIComponent(filePath)}`,
    );
  },

  saveFile(userId: string, filePath: string, content: string): Promise<{ path: string; written: number }> {
    return reqJson<{ path: string; written: number }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files/content`,
      {
        method: "PUT",
        body: JSON.stringify({ path: filePath, content }),
      },
    );
  },

  deleteFile(userId: string, filePath: string): Promise<{ ok: boolean; path: string }> {
    return reqJson<{ ok: boolean; path: string }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files?path=${encodeURIComponent(filePath)}`,
      { method: "DELETE" },
    );
  },

  listSpaces(userId: string, wake = false): Promise<{ spaces: SpaceRecord[]; vm_cold?: boolean }> {
    return reqJson<{ spaces: SpaceRecord[]; vm_cold?: boolean }>(
      `/api/v1/users/${encodeURIComponent(userId)}/spaces${wake ? "?wake=1" : ""}`,
    );
  },

  createSpace(
    userId: string,
    payload: { name: string; content?: string; format?: "html" | "md" },
  ): Promise<SpaceRecord> {
    return reqJson<SpaceRecord>(`/api/v1/users/${encodeURIComponent(userId)}/spaces`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  getConnectors(userId: string): Promise<{
    user_id: string;
    connectors: ConnectorBinding[];
    allow_rules: AllowRule[];
    audit_events: AuditEventRecord[];
  }> {
    return reqJson(`/api/v1/users/${encodeURIComponent(userId)}/connectors`);
  },

  updateConnectorPolicy(
    userId: string,
    tokenId: string,
    policy: "ALLOW" | "ESCALATE" | "DENY",
  ): Promise<{ binding: ConnectorBinding; policy: string }> {
    return reqJson(
      `/api/v1/users/${encodeURIComponent(userId)}/connectors/${encodeURIComponent(tokenId)}/policy`,
      {
        method: "PATCH",
        body: JSON.stringify({ policy }),
      },
    );
  },

  vmAction(userId: string, action: "start" | "suspend" | "resume"): Promise<SandboxInfo> {
    return reqJson<SandboxInfo>(`/api/v1/users/${encodeURIComponent(userId)}/vm/${action}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },

  execCommand(userId: string, cmd: string): Promise<{ stdout: string; stderr: string; exit_code: number }> {
    return reqJson<{ stdout: string; stderr: string; exit_code: number }>(
      `/api/v1/users/${encodeURIComponent(userId)}/exec`,
      {
        method: "POST",
        body: JSON.stringify({ cmd }),
      },
    );
  },

  browserAction(
    userId: string,
    action: "start" | "restart" | "takeover" | "handback" | "stop",
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return reqJson<Record<string, unknown>>(
      `/api/v1/users/${encodeURIComponent(userId)}/browser/${action}`,
      {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      },
    );
  },

  browserNavigate(
    userId: string,
    action: "goto" | "back" | "forward" | "reload",
    url?: string,
  ): Promise<{ ok: boolean; url?: string; title?: string; blocked_by_takeover?: boolean; error?: string }> {
    return reqJson(`/api/v1/users/${encodeURIComponent(userId)}/browser/navigate`, {
      method: "POST",
      body: JSON.stringify({ action, ...(url ? { url } : {}) }),
    });
  },

  getBrowserState(userId: string): Promise<{
    endpoint: { ok?: boolean } | null;
    cdp_state: BrowserState | null;
    vnc_ws_url: string | null;
    active_task: BrowserTaskInfo | null;
    tasks: BrowserTaskInfo[];
  }> {
    return reqJson(`/api/v1/users/${encodeURIComponent(userId)}/browser/state`);
  },

  listApprovals(): Promise<{
    approvals: ApprovalRecord[];
    pending: ApprovalRecord[];
    history: ApprovalRecord[];
    allow_rules: AllowRule[];
  }> {
    return reqJson("/api/v1/approvals");
  },

  decideApproval(
    id: string,
    decision: "allow_once" | "allow_always" | "deny",
    scope?: "destination_domain" | "connector",
  ): Promise<{ id: string; status: string; decision?: string; scope?: string; allow_rule?: AllowRule }> {
    return reqJson(`/api/v1/approvals/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      body: JSON.stringify({ decision, ...(scope ? { scope } : {}) }),
    });
  },

  listSchedules(userId: string): Promise<{ schedules: ScheduleRecord[] }> {
    return reqJson(`/api/v1/cron?user_id=${encodeURIComponent(userId)}`);
  },

  createSchedule(payload: {
    user_id: string;
    kind?: "schedule" | "follow_up";
    name: string;
    prompt: string;
    tracker_id?: string;
    delay_ms?: number;
    interval_ms?: number;
    idle_suspend_ms?: number;
  }): Promise<ScheduleRecord> {
    return reqJson<ScheduleRecord>("/api/v1/cron", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  updateSchedule(
    id: string,
    patch: { name?: string; prompt?: string; interval_ms?: number; delay_ms?: number; paused?: boolean; enabled?: boolean },
  ): Promise<ScheduleRecord> {
    return reqJson<ScheduleRecord>(`/api/v1/cron/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  triggerSchedule(id: string): Promise<ScheduleRunLog> {
    return reqJson<ScheduleRunLog>(`/api/v1/cron/${encodeURIComponent(id)}/run`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },

  deleteSchedule(id: string): Promise<{ ok: boolean }> {
    return reqJson<{ ok: boolean }>(`/api/v1/cron/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // Stage 7: Memory, Dreaming & Tracking APIs
  getMemoryOverview(userId: string, threadId = "main", wake = false): Promise<MemoryOverviewResponse> {
    return reqJson<MemoryOverviewResponse>(
      `/api/v1/memory/overview?user_id=${encodeURIComponent(userId)}&thread_id=${encodeURIComponent(threadId)}${wake ? "&wake=1" : ""}`,
    );
  },

  searchMemory(userId: string, q: string): Promise<{ query: string; hits: Array<{ path: string; layer: string; title: string; score: number; snippet: string }> }> {
    return reqJson(`/api/v1/memory/search?user_id=${encodeURIComponent(userId)}&q=${encodeURIComponent(q)}`);
  },

  importMemory(
    userId: string,
    text: string,
    sourceName?: string,
  ): Promise<{ ok: boolean; imported_facts: number; skipped_transient: number; skipped_sensitive: number; note_path: string }> {
    return reqJson(`/api/v1/memory/import?user_id=${encodeURIComponent(userId)}`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId, text, source_name: sourceName }),
    });
  },

  resetMemory(userId: string): Promise<{ ok: boolean; preserved: string[]; cleared: string[] }> {
    return reqJson(`/api/v1/memory/reset?user_id=${encodeURIComponent(userId)}`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  },

  triggerDream(userId: string, force = true): Promise<DreamDiaryEntry> {
    return reqJson<DreamDiaryEntry>(`/api/v1/memory/dream?user_id=${encodeURIComponent(userId)}`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId, trigger: "manual", force }),
    });
  },

  listDreams(userId: string): Promise<{ dreams: DreamDiaryEntry[]; dream_in_progress: boolean }> {
    return reqJson(`/api/v1/memory/dreams?user_id=${encodeURIComponent(userId)}`);
  },

  rollbackDream(userId: string, dreamId: string): Promise<{ ok: boolean; dream_id: string; restored_files: string[] }> {
    return reqJson(`/api/v1/memory/dreams/${encodeURIComponent(dreamId)}/rollback?user_id=${encodeURIComponent(userId)}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },

  updateDreamConfig(userId: string, patch: Partial<DreamConfig>): Promise<DreamConfig> {
    return reqJson(`/api/v1/memory/dream/config?user_id=${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  listTracking(userId: string): Promise<TrackingListResponse> {
    return reqJson<TrackingListResponse>(`/api/v1/tracking?user_id=${encodeURIComponent(userId)}`);
  },

  createTracking(
    userId: string,
    payload: {
      kind: "tracking" | "goal";
      title: string;
      description?: string;
      criteria?: string;
      category?: TrackingItem["category"];
      parent_id?: string;
      check_type?: TrackingItem["check_type"];
      check_target?: string;
      notify_on?: TrackingItem["notify_on"];
    },
  ): Promise<TrackingItem> {
    return reqJson<TrackingItem>(`/api/v1/tracking?user_id=${encodeURIComponent(userId)}`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId, ...payload }),
    });
  },

  updateTracking(
    userId: string,
    id: string,
    patch: Partial<{ title: string; status: TrackingItem["status"]; criteria: string; momentum: string }>,
  ): Promise<TrackingItem> {
    return reqJson<TrackingItem>(`/api/v1/tracking/${encodeURIComponent(id)}?user_id=${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteTracking(userId: string, id: string): Promise<{ ok: boolean }> {
    return reqJson<{ ok: boolean }>(`/api/v1/tracking/${encodeURIComponent(id)}?user_id=${encodeURIComponent(userId)}`, {
      method: "DELETE",
    });
  },

  checkTrackerNow(
    userId: string,
    id: string,
  ): Promise<{ deduplicated: boolean; result?: { tracker: TrackingItem; diff_summary: string; has_material_change: boolean; outbox: { disposition: string } } }> {
    return reqJson(`/api/v1/tracking/${encodeURIComponent(id)}/check?user_id=${encodeURIComponent(userId)}`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  },

  // Stage 8: Interactive Async Sub-Agent Workers & Activity Runs
  listActivities(
    userId: string,
    limit = 50,
  ): Promise<{ activities: ActivityRunWithSubagents[]; avatar_status: AvatarStatusState }> {
    return reqJson(`/api/v1/users/${encodeURIComponent(userId)}/activities?limit=${limit}`);
  },

  getActivity(userId: string, activityId: string): Promise<ActivityRunWithSubagents> {
    return reqJson(
      `/api/v1/users/${encodeURIComponent(userId)}/activities/${encodeURIComponent(activityId)}`,
    );
  },

  listWorkers(
    userId: string,
    status?: ActivityStatus,
  ): Promise<{ workers: SubAgentWorker[]; avatar_status: AvatarStatusState }> {
    const q = status ? `?status=${encodeURIComponent(status)}` : "";
    return reqJson(`/api/v1/users/${encodeURIComponent(userId)}/workers${q}`);
  },

  getWorker(userId: string, workerId: string): Promise<SubAgentWorker> {
    return reqJson(
      `/api/v1/users/${encodeURIComponent(userId)}/workers/${encodeURIComponent(workerId)}`,
    );
  },

  steerWorker(
    userId: string,
    workerId: string,
    instruction: string,
  ): Promise<{ ok: boolean; worker: SubAgentWorker; activity: ActivityRunWithSubagents }> {
    return reqJson(
      `/api/v1/users/${encodeURIComponent(userId)}/workers/${encodeURIComponent(workerId)}/steer`,
      {
        method: "POST",
        body: JSON.stringify({ instruction }),
      },
    );
  },

  stopWorker(
    userId: string,
    workerId: string,
    reason?: string,
  ): Promise<{ ok: boolean; worker: SubAgentWorker; activity: ActivityRunWithSubagents }> {
    return reqJson(
      `/api/v1/users/${encodeURIComponent(userId)}/workers/${encodeURIComponent(workerId)}/stop`,
      {
        method: "POST",
        body: JSON.stringify(reason ? { reason } : {}),
      },
    );
  },

  subscribeUserEvents(
    userId: string,
    onEvent: (eventType: string, payload: Record<string, unknown>) => void,
  ): () => void {
    const url = `${API_BASE}/api/v1/users/${encodeURIComponent(userId)}/events?client_type=${CLIENT_TYPE}`;
    const es = new EventSource(url);
    const types = [
      "connected",
      "vm_state",
      "approval_update",
      "browser_state",
      "schedule_run",
      "thread_updated",
      "file_updated",
      "space_updated",
      "connector_updated",
      "settings_updated",
      "memory_updated",
      "dream_started",
      "dream_completed",
      "tracking_updated",
      "outbox_dispatched",
      "context_compacted",
      "avatar_status",
      "activity_created",
      "activity_updated",
      "activity_completed",
      "worker_spawned",
      "worker_step",
      "worker_steered",
      "worker_completed",
      "worker_stopped",
      "worker_failed",
      "assistant_proactive_message",
    ];
    const listeners = types.map((t) => {
      const fn = (ev: MessageEvent) => {
        try {
          onEvent(t, JSON.parse(String(ev.data)) as Record<string, unknown>);
        } catch {}
      };
      es.addEventListener(t, fn);
      return { t, fn };
    });
    return () => {
      for (const { t, fn } of listeners) {
        es.removeEventListener(t, fn);
      }
      es.close();
    };
  },
};
