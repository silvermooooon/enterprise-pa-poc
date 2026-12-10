// Pure decoupled API client for the Enterprise Personal Agent Backend (/api/v1).
// Zero backend code imports; configurable base URL via VITE_API_BASE_URL for Web/Desktop/Mobile parity.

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
  resume_duration_ms: number;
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
  name: string;
  prompt: string;
  delay_ms?: number;
  interval_ms?: number;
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

export interface OverviewResponse {
  api_version: string;
  client_type: string;
  llm: { provider: string; model: string; api_mode?: string };
  sandboxes: SandboxInfo[];
  approvals: ApprovalRecord[];
  schedules: ScheduleRecord[];
  browser_state: BrowserState | null;
  vnc_ws_url: string | null;
}

export interface ThreadSummary {
  id: string;
  user_id: string;
  title: string;
  is_main: boolean;
  created_at: string;
  updated_at: string;
  message_count: number;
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
  | { type: "takeover"; reason: string; status: "PENDING" | "COMPLETED" };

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
}

export interface DirEntry {
  name: string;
  is_dir: boolean;
  size: number;
  mode: number;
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

  getOverview(): Promise<OverviewResponse> {
    return reqJson<OverviewResponse>("/api/v1/overview");
  },

  listThreads(userId: string): Promise<{ threads: ThreadSummary[] }> {
    return reqJson<{ threads: ThreadSummary[] }>(`/api/v1/users/${encodeURIComponent(userId)}/threads`);
  },

  createThread(userId: string, title?: string): Promise<ThreadSummary> {
    return reqJson<ThreadSummary>(`/api/v1/users/${encodeURIComponent(userId)}/threads`, {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    });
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

  listFiles(userId: string, dirPath: string): Promise<{ entries: DirEntry[] }> {
    return reqJson<{ entries: DirEntry[] }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files?path=${encodeURIComponent(dirPath)}`,
    );
  },

  readFile(userId: string, filePath: string): Promise<{ path: string; content: string }> {
    return reqJson<{ path: string; content: string }>(
      `/api/v1/users/${encodeURIComponent(userId)}/files/read?path=${encodeURIComponent(filePath)}`,
    );
  },

  getConnectors(userId: string): Promise<{ user_id: string; connectors: ConnectorBinding[] }> {
    return reqJson<{ user_id: string; connectors: ConnectorBinding[] }>(
      `/api/v1/users/${encodeURIComponent(userId)}/connectors`,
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
    action: "start" | "restart" | "takeover" | "handback",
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

  getBrowserState(
    userId: string,
  ): Promise<{ endpoint: { ok?: boolean } | null; cdp_state: BrowserState | null; vnc_ws_url: string | null }> {
    return reqJson(`/api/v1/users/${encodeURIComponent(userId)}/browser/state`);
  },

  decideApproval(id: string, decision: "approve" | "deny"): Promise<{ id: string; status: string }> {
    return reqJson<{ id: string; status: string }>(
      `/api/v1/approvals/${encodeURIComponent(id)}/${decision}`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },

  createSchedule(payload: {
    user_id: string;
    name: string;
    prompt: string;
    delay_ms?: number;
    idle_suspend_ms?: number;
  }): Promise<ScheduleRecord> {
    return reqJson<ScheduleRecord>("/api/v1/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  triggerSchedule(id: string): Promise<ScheduleRunLog> {
    return reqJson<ScheduleRunLog>(`/api/v1/schedules/${encodeURIComponent(id)}/trigger`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },

  deleteSchedule(id: string): Promise<{ ok: boolean }> {
    return reqJson<{ ok: boolean }>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  subscribeUserEvents(
    userId: string,
    onEvent: (eventType: string, payload: Record<string, unknown>) => void,
  ): () => void {
    const url = `${API_BASE}/api/v1/users/${encodeURIComponent(userId)}/events?client_type=${CLIENT_TYPE}`;
    const es = new EventSource(url);
    const types = ["connected", "vm_state", "approval_update", "browser_state", "schedule_run", "thread_updated"];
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
