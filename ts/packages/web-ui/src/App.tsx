import React, { useCallback, useEffect, useState } from "react";
import { BrowserCanvas } from "./BrowserCanvas";

interface SandboxInfo {
  sandbox_id: string;
  user_id: string;
  state: string;
  memory_mib: number;
  host_pid: number;
  host_rss_bytes: number;
  boot_duration_ms: number;
  resume_duration_ms: number;
}

interface Approval {
  id: string;
  sandbox_id: string;
  user_id: string;
  method: string;
  url: string;
  status: string;
}

interface Schedule {
  id: string;
  user_id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  runs: Array<{ run_id: string; status: string; woke_from_state: string; output?: string }>;
}

interface Overview {
  llm: { provider: string; model: string };
  sandboxes: SandboxInfo[];
  approvals: Approval[];
  schedules: Schedule[];
  browser_state: { mode: string; blocked_writes: number; scrubbed_events: number; dropped_rfb_inputs: number } | null;
  vnc_ws_url: string | null;
}

interface ChatMsg {
  role: string;
  content: string;
}

export const App: React.FC = () => {
  const [userId, setUserId] = useState("user_a");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [busy, setBusy] = useState(false);

  const [termCmd, setTermCmd] = useState("hostname && uname -sr && ls -la /home/agent/workspace");
  const [termOut, setTermOut] = useState("");

  const [files, setFiles] = useState<Array<{ name: string; is_dir: boolean; size: number }>>([]);
  const [spaces, setSpaces] = useState<string[]>([]);
  const [activeSpace, setActiveSpace] = useState<string | null>(null);
  const [browserStarted, setBrowserStarted] = useState(false);

  const [schedPrompt, setSchedPrompt] = useState("Run scheduled background heartbeat");

  const refresh = useCallback(async () => {
    try {
      const ov = (await (await fetch("/api/overview")).json()) as Overview;
      setOverview(ov);
      const msgRes = (await (await fetch(`/api/users/${encodeURIComponent(userId)}/messages`)).json()) as {
        messages: ChatMsg[];
      };
      setMessages(msgRes.messages ?? []);
    } catch {}
  }, [userId]);

  const refreshFiles = useCallback(async () => {
    try {
      const ws = (await (await fetch(`/api/users/${encodeURIComponent(userId)}/files?path=/home/agent/workspace`)).json()) as {
        entries?: Array<{ name: string; is_dir: boolean; size: number }>;
      };
      setFiles(ws.entries ?? []);
      const sp = (await (await fetch(`/api/users/${encodeURIComponent(userId)}/files?path=/home/agent/spaces`)).json()) as {
        entries?: Array<{ name: string }>;
      };
      setSpaces((sp.entries ?? []).map((e) => e.name).filter((n) => n.endsWith(".html")));
    } catch {}
  }, [userId]);

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), 2500);
    return () => clearInterval(id);
  }, [refresh]);

  const currentVM = overview?.sandboxes.find((s) => s.sandbox_id === userId);
  const browserMode = overview?.browser_state?.mode ?? "AGENT_ACTIVE";
  const pendingApprovals = (overview?.approvals ?? []).filter((a) => a.status === "PENDING");

  const sendChat = async () => {
    if (!chatInput.trim() || busy) return;
    setBusy(true);
    try {
      await fetch(`/api/users/${encodeURIComponent(userId)}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: chatInput }),
      });
      setChatInput("");
      await refresh();
      await refreshFiles();
    } finally {
      setBusy(false);
    }
  };

  const vmAction = async (action: "start" | "suspend" | "resume") => {
    await fetch(`/api/users/${encodeURIComponent(userId)}/vm/${action}`, { method: "POST" });
    await refresh();
    if (action !== "suspend") await refreshFiles();
  };

  const runTerminal = async () => {
    const res = await fetch(`/api/users/${encodeURIComponent(userId)}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd: termCmd }),
    });
    const data = (await res.json()) as { stdout?: string; stderr?: string; exit_code?: number; error?: string };
    setTermOut(data.error ? `ERROR: ${data.error}` : `${data.stdout ?? ""}${data.stderr ?? ""}\n[exit=${data.exit_code}]`);
    await refresh();
  };

  const browserAction = async (action: "start" | "restart" | "takeover" | "handback") => {
    await fetch(`/api/users/${encodeURIComponent(userId)}/browser/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (action === "start" || action === "restart") setBrowserStarted(true);
    await refresh();
  };

  const decideApproval = async (id: string, decision: "approve" | "deny") => {
    await fetch(`/api/approvals/${encodeURIComponent(id)}/${decision}`, { method: "POST" });
    await refresh();
  };

  const addSchedule = async () => {
    await fetch("/api/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: userId, name: `job-${Date.now() % 1000}`, prompt: schedPrompt, delay_ms: 5000 }),
    });
    await refresh();
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <strong>Enterprise Personal Agent</strong>
          <span className="pill">
            LLM: {overview?.llm.provider ?? "..."} ({overview?.llm.model ?? ""})
          </span>
        </div>
        <div className="user-switch">
          {["user_a", "user_b"].map((u) => (
            <button key={u} className={userId === u ? "btn active" : "btn"} onClick={() => setUserId(u)}>
              {u}
            </button>
          ))}
        </div>
      </header>

      <main className="grid">
        {/* Panel 1: Chat & Sentinel Approval Cards */}
        <section className="panel">
          <h2>1. Chat & Sentinel Approvals</h2>
          {pendingApprovals.length > 0 && (
            <div className="approval-stack">
              {pendingApprovals.map((a) => (
                <div key={a.id} className="approval-card">
                  <div className="approval-title">ESCALATE: {a.method} {a.url}</div>
                  <div className="muted">sandbox={a.sandbox_id} user={a.user_id}</div>
                  <div className="row">
                    <button className="btn good" onClick={() => decideApproval(a.id, "approve")}>Approve</button>
                    <button className="btn danger" onClick={() => decideApproval(a.id, "deny")}>Deny</button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="chat-log">
            {messages.filter((m) => m.role !== "system").map((m, idx) => (
              <div key={idx} className={`msg msg-${m.role}`}>
                <span className="msg-role">{m.role}</span>
                <pre>{m.content}</pre>
              </div>
            ))}
          </div>
          <div className="row">
            <input
              className="input"
              placeholder="Ask your Personal Agent..."
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void sendChat()}
            />
            <button className="btn primary" disabled={busy} onClick={() => void sendChat()}>
              {busy ? "Running..." : "Send"}
            </button>
          </div>
        </section>

        {/* Panel 2: Cloud Computer Status & Terminal */}
        <section className="panel">
          <h2>2. Cloud Computer ({userId})</h2>
          <div className="metrics-row">
            <span className={`pill state-${currentVM?.state ?? "COLD"}`}>{currentVM?.state ?? "COLD"}</span>
            <span className="pill">RSS: {currentVM ? (currentVM.host_rss_bytes / 1048576).toFixed(1) : "0.0"} MiB</span>
            <span className="pill">Boot: {currentVM?.boot_duration_ms ?? 0}ms</span>
            <span className="pill">Resume: {currentVM?.resume_duration_ms ?? 0}ms</span>
          </div>
          <div className="row">
            <button className="btn primary" onClick={() => void vmAction("start")}>Start VM</button>
            <button className="btn" onClick={() => void vmAction("suspend")}>Suspend (0 RAM)</button>
            <button className="btn good" onClick={() => void vmAction("resume")}>Resume</button>
          </div>
          <div className="row">
            <input className="input" value={termCmd} onChange={(e) => setTermCmd(e.target.value)} />
            <button className="btn" onClick={() => void runTerminal()}>Exec</button>
          </div>
          <pre className="terminal">{termOut || "$ ready (hardware air-gapped Linux microVM over virtio-vsock)"}</pre>
        </section>

        {/* Panel 3: Live Browser Cell & Takeover/Handback */}
        <section className="panel">
          <h2>3. Browser Cell & Live Takeover</h2>
          <div className={`lock-banner mode-${browserMode}`}>
            Mode: <strong>{browserMode}</strong>
            {overview?.browser_state && (
              <span>
                {" "}· Blocked CDP: {overview.browser_state.blocked_writes} · Scrubbed Cookies: {overview.browser_state.scrubbed_events} · Dropped RFB: {overview.browser_state.dropped_rfb_inputs}
              </span>
            )}
          </div>
          <div className="row">
            <button className="btn" onClick={() => void browserAction("start")}>Launch Browser</button>
            <button className="btn danger" onClick={() => void browserAction("takeover")}>Take Control</button>
            <button className="btn good" onClick={() => void browserAction("handback")}>Hand Back to Agent</button>
            <button className="btn" onClick={() => void browserAction("restart")}>Restart Supervisor</button>
          </div>
          <BrowserCanvas
            vncWsUrl={browserStarted ? overview?.vnc_ws_url ?? null : null}
            interactive={browserMode === "HUMAN_TAKEOVER"}
          />
        </section>

        {/* Panel 4: Workspace Files, Spaces Preview & 7x24 Scheduled Tasks */}
        <section className="panel">
          <h2>4. Files, Spaces & 7×24 Scheduler</h2>
          <div className="row">
            <button className="btn" onClick={() => void refreshFiles()}>Refresh Files</button>
            {spaces.map((s) => (
              <button key={s} className="btn primary" onClick={() => setActiveSpace(s)}>
                Preview {s}
              </button>
            ))}
          </div>
          <div className="file-list">
            {files.length === 0 ? <span className="muted">No workspace files loaded yet.</span> : files.map((f) => (
              <div key={f.name} className="file-item">{f.is_dir ? "📁" : "📄"} {f.name} ({f.size}B)</div>
            ))}
          </div>
          {activeSpace && (
            <iframe
              title="Space Preview"
              sandbox="allow-scripts"
              className="space-frame"
              src={`/spaces/${encodeURIComponent(userId)}/${encodeURIComponent(activeSpace)}`}
            />
          )}
          <h3>7×24 External Scheduler</h3>
          <div className="row">
            <input className="input" value={schedPrompt} onChange={(e) => setSchedPrompt(e.target.value)} />
            <button className="btn primary" onClick={() => void addSchedule()}>Schedule (+5s)</button>
          </div>
          <div className="sched-list">
            {(overview?.schedules ?? []).map((s) => (
              <div key={s.id} className="sched-item">
                <strong>{s.name}</strong> ({s.user_id}) — runs: {s.runs.length}
                <button
                  className="btn"
                  onClick={() => void fetch(`/api/schedules/${encodeURIComponent(s.id)}/trigger`, { method: "POST" }).then(refresh)}
                >
                  Trigger Now
                </button>
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
};
