import React, { useCallback, useEffect, useRef, useState } from "react";
import { MarkdownView } from "./MarkdownView";
import { WorkbenchDrawer, type ActiveArtifactView, type DrawerTab } from "./WorkbenchDrawer";
import {
  apiClient,
  type ApprovalRecord,
  type ConnectorBinding,
  type DirEntry,
  type OverviewResponse,
  type StructuredTurn,
  type ThreadSummary,
  type TurnArtifact,
  type TurnStep,
} from "./apiClient";

interface StreamingState {
  user_prompt: string;
  attachments: string[];
  status: string;
  steps: Array<{
    step_id: string;
    tool: string;
    label: string;
    args: Record<string, unknown>;
    done: boolean;
    ok?: boolean;
    summary?: string;
    result?: string;
    duration_ms?: number;
  }>;
  artifacts: TurnArtifact[];
  takeover_reason?: string;
}

const STARTER_PROMPTS = [
  {
    icon: "📊",
    title: "分析销售数据并生成空间看板",
    desc: "读取工作区数据、运行脚本并发布交互式 HTML 空间",
    prompt:
      "Analyze /home/agent/workspace/sales.json by writing and running a Node.js script, write a Markdown report to /home/agent/workspace/report.md with total revenue and top region, and create an HTML Space preview named sales-dashboard.",
  },
  {
    icon: "🌐",
    title: "打开内网后台并协助 SSO+MFA 登录",
    desc: "隔离云端浏览器遇到登录门禁时自动交由人工安全接管",
    prompt:
      "Open browser at http://target.local/dashboard and read the authenticated dashboard secret (handle login/MFA if prompted).",
  },
  {
    icon: "💻",
    title: "查看云电脑隔离环境与工作区",
    desc: "检查当前硬件隔离 Linux 微虚拟机与持久化目录状态",
    prompt: "请检查当前专属云电脑的操作系统环境与 /home/agent/workspace 目录文件。",
  },
  {
    icon: "⏱",
    title: "配置 7×24 后台定时巡检",
    desc: "在云电脑休眠后由宿主机调度器自动唤醒执行巡检并归档日志",
    prompt: "Run scheduled background heartbeat check and append result to /home/agent/workspace/cron_runs.log",
  },
];

const ExecutionTimeline: React.FC<{ steps: TurnStep[] }> = ({ steps }) => {
  const [expanded, setExpanded] = useState(false);
  const [rawOpen, setRawOpen] = useState<Record<string, boolean>>({});

  if (steps.length === 0) return null;

  const totalMs = steps.reduce((acc, s) => acc + (s.duration_ms || 0), 0);
  const allOk = steps.every((s) => s.ok);

  return (
    <div className="timeline-box" data-testid="execution-timeline">
      <button
        type="button"
        className="timeline-toggle"
        data-testid="step-timeline-toggle"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className={`tl-icon ${allOk ? "ok" : "warn"}`}>{allOk ? "✓" : "!"}</span>
        <span>已完成 {steps.length} 步操作</span>
        <span className="tl-meta">{totalMs} ms</span>
        <span className="tl-caret">{expanded ? "▴" : "▾"}</span>
      </button>

      {expanded && (
        <div className="timeline-steps" data-testid="step-timeline-list">
          {steps.map((s) => (
            <div key={s.step_id} className="tl-step">
              <div className="tl-step-head">
                <span className={`tl-step-dot ${s.ok ? "ok" : "err"}`}>{s.ok ? "✓" : "✕"}</span>
                <span className="tl-step-label">{s.label}</span>
                <span className="tl-step-dur">{s.duration_ms}ms</span>
                <button
                  type="button"
                  className="tl-raw-btn"
                  onClick={() => setRawOpen((m) => ({ ...m, [s.step_id]: !m[s.step_id] }))}
                >
                  {rawOpen[s.step_id] ? "隐藏详情" : "原始输出"}
                </button>
              </div>
              {s.summary && <div className="tl-step-summary">{s.summary}</div>}
              {rawOpen[s.step_id] && (
                <pre className="tl-step-raw">
                  {`args: ${JSON.stringify(s.args, null, 2)}\nresult: ${s.result.slice(0, 1200)}`}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [userId, setUserId] = useState("user_a");
  const userGenRef = useRef(0);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState("main");
  const [turns, setTurns] = useState<StructuredTurn[]>([]);

  const [chatInput, setChatInput] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [streaming, setStreaming] = useState<StreamingState | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [files, setFiles] = useState<DirEntry[]>([]);
  const [spaces, setSpaces] = useState<string[]>([]);
  const [connectors, setConnectors] = useState<ConnectorBinding[]>([]);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("artifacts");
  const [activeSpace, setActiveSpace] = useState<string | null>(null);
  const [activeArtifact, setActiveArtifact] = useState<ActiveArtifactView | null>(null);
  const [browserActive, setBrowserActive] = useState(false);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [rfbConnectKey, setRfbConnectKey] = useState(0);

  const [termCmd, setTermCmd] = useState("hostname && uname -sr && ls -la /home/agent/workspace");
  const [termOut, setTermOut] = useState("");

  // Quick 7x24 Schedule popover state
  const [schedPopoverOpen, setSchedPopoverOpen] = useState(false);
  const [schedName, setSchedName] = useState("hourly-health-check");
  const [schedPrompt, setSchedPrompt] = useState("Run scheduled background heartbeat");
  const [schedBusyId, setSchedBusyId] = useState<string | null>(null);

  // Track approvals seen/decided in this session so cards remain visible inline with updated status
  const [decidedApprovals, setDecidedApprovals] = useState<Record<string, ApprovalRecord>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const refreshFiles = useCallback(async (targetUser: string, gen: number) => {
    try {
      const [ws, sp] = await Promise.all([
        apiClient.listFiles(targetUser, "/home/agent/workspace").catch(() => ({ entries: [] })),
        apiClient.listFiles(targetUser, "/home/agent/spaces").catch(() => ({ entries: [] })),
      ]);
      if (userGenRef.current !== gen) return;
      setFiles(ws.entries ?? []);
      setSpaces((sp.entries ?? []).map((e) => e.name).filter((n) => n.endsWith(".html")));
    } catch {}
  }, []);

  const refreshThreadData = useCallback(async (targetUser: string, targetThread: string, gen: number) => {
    try {
      const [thRes, msgRes] = await Promise.all([
        apiClient.listThreads(targetUser),
        apiClient.getThreadMessages(targetUser, targetThread),
      ]);
      if (userGenRef.current !== gen) return;
      setThreads(thRes.threads ?? []);
      setTurns(msgRes.turns ?? []);
    } catch {}
  }, []);

  const refreshOverview = useCallback(async (targetUser: string, gen: number) => {
    try {
      const [ov, connRes, bState] = await Promise.all([
        apiClient.getOverview(),
        apiClient.getConnectors(targetUser).catch(() => ({ user_id: targetUser, connectors: [] })),
        apiClient.getBrowserState(targetUser).catch(() => null),
      ]);
      if (userGenRef.current !== gen) return;
      setOverview(ov);
      setConnectors(connRes.connectors ?? []);
      if (bState?.endpoint?.ok) {
        setBrowserActive(true);
      }
      const vm = ov.sandboxes.find((s) => s.sandbox_id === targetUser);
      if (vm && vm.state === "RUNNING") {
        void refreshFiles(targetUser, gen);
      }
    } catch {}
  }, [refreshFiles]);

  // Reset ALL per-user UI state cleanly whenever switching users (zero cross-user state bleed!)
  const handleSwitchUser = (nextUser: string) => {
    if (nextUser === userId) return;
    abortRef.current?.abort();
    abortRef.current = null;
    userGenRef.current += 1;
    setUserId(nextUser);
    setActiveThreadId("main");
    setThreads([]);
    setTurns([]);
    setStreaming(null);
    setChatInput("");
    setPendingAttachments([]);
    setFiles([]);
    setSpaces([]);
    setConnectors([]);
    setActiveSpace(null);
    setActiveArtifact(null);
    setTermOut("");
    setBrowserActive(false);
    setDecidedApprovals({});
    setDrawerOpen(false);
  };

  // Subscribe to per-user resumable SSE event stream (/api/v1/users/:userId/events) + light fallback refresh
  useEffect(() => {
    const gen = userGenRef.current;
    void refreshOverview(userId, gen);
    void refreshThreadData(userId, activeThreadId, gen);

    const unsub = apiClient.subscribeUserEvents(userId, (eventType) => {
      if (userGenRef.current !== gen) return;
      if (eventType === "connected") return;
      void refreshOverview(userId, gen);
      if (eventType === "thread_updated" || eventType === "schedule_run") {
        void refreshThreadData(userId, activeThreadId, gen);
      }
    });

    const pollId = window.setInterval(() => {
      void refreshOverview(userId, gen);
    }, 2000);

    return () => {
      unsub();
      clearInterval(pollId);
    };
  }, [userId, activeThreadId, refreshOverview, refreshThreadData]);

  const currentVM = overview?.sandboxes.find((s) => s.sandbox_id === userId);
  const vmState = currentVM?.state ?? "COLD";
  const browserMode = overview?.browser_state?.mode ?? "AGENT_ACTIVE";
  const userSchedules = (overview?.schedules ?? []).filter((s) => s.user_id === userId);

  // Approvals for current user (pending from backend + recently decided in-session)
  const userApprovals = (overview?.approvals ?? []).filter(
    (a) => a.user_id === userId || a.sandbox_id === userId,
  );
  const pendingApprovals = userApprovals.filter((a) => a.status === "PENDING");
  const inlineApprovalCards: ApprovalRecord[] = [
    ...pendingApprovals,
    ...Object.values(decidedApprovals).filter((d) => !pendingApprovals.some((p) => p.id === d.id)),
  ];

  // Auto-scroll chat stream when new messages, live steps, inline approval cards, or drawer state change
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [turns.length, streaming?.steps.length, streaming?.status, inlineApprovalCards.length, drawerOpen]);

  // Auto-resize composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [chatInput]);

  const activeThread = threads.find((t) => t.id === activeThreadId) ?? {
    id: activeThreadId,
    user_id: userId,
    title: activeThreadId === "main" ? "主聊天" : "支线对话",
    is_main: activeThreadId === "main",
    created_at: "",
    updated_at: "",
    message_count: turns.length,
  };

  const openSpaceInDrawer = (spaceName: string) => {
    setActiveArtifact(null);
    setActiveSpace(spaceName);
    setDrawerTab("artifacts");
    setDrawerOpen(true);
  };

  const openFileInDrawer = async (filePath: string, name: string) => {
    try {
      const res = await apiClient.readFile(userId, filePath);
      setActiveSpace(null);
      setActiveArtifact({ path: res.path, name, content: res.content });
      setDrawerTab("artifacts");
      setDrawerOpen(true);
    } catch (err) {
      setActiveSpace(null);
      setActiveArtifact({
        path: filePath,
        name,
        content: `无法读取文件：${err instanceof Error ? err.message : String(err)}`,
      });
      setDrawerTab("artifacts");
      setDrawerOpen(true);
    }
  };

  const openBrowserDrawer = () => {
    setBrowserActive(true);
    setRfbConnectKey((k) => k + 1);
    setDrawerTab("browser");
    setDrawerOpen(true);
  };

  const streamPrompt = async (promptText: string, attachments: string[] = []) => {
    if (!promptText.trim() || streaming) return;
    const gen = userGenRef.current;
    const targetUser = userId;
    const targetThread = activeThreadId;

    const ac = new AbortController();
    abortRef.current = ac;

    setStreaming({
      user_prompt: promptText,
      attachments,
      status: vmState === "RUNNING" ? "正在思考…" : "正在唤醒云电脑…",
      steps: [],
      artifacts: [],
    });

    try {
      await apiClient.streamChat(
        targetUser,
        targetThread,
        { prompt: promptText, attachments },
        (evt) => {
          if (userGenRef.current !== gen) return;
          if (evt.event === "status") {
            setStreaming((prev) => (prev ? { ...prev, status: evt.data.message } : prev));
          } else if (evt.event === "tool_start") {
            setStreaming((prev) =>
              prev
                ? {
                    ...prev,
                    status: `正在云电脑中执行：${evt.data.label}`,
                    steps: [
                      ...prev.steps,
                      {
                        step_id: evt.data.step_id,
                        tool: evt.data.tool,
                        label: evt.data.label,
                        args: evt.data.args,
                        done: false,
                      },
                    ],
                  }
                : prev,
            );
          } else if (evt.event === "tool_end") {
            setStreaming((prev) =>
              prev
                ? {
                    ...prev,
                    steps: prev.steps.map((s) =>
                      s.step_id === evt.data.step_id
                        ? {
                            ...s,
                            done: true,
                            ok: evt.data.ok,
                            summary: evt.data.summary,
                            result: evt.data.result,
                            duration_ms: evt.data.duration_ms,
                          }
                        : s,
                    ),
                  }
                : prev,
            );
          } else if (evt.event === "artifact") {
            setStreaming((prev) => (prev ? { ...prev, artifacts: [...prev.artifacts, evt.data] } : prev));
          } else if (evt.event === "takeover_required") {
            setBrowserActive(true);
            setStreaming((prev) =>
              prev ? { ...prev, status: "等待人工接管浏览器…", takeover_reason: evt.data.reason } : prev,
            );
          } else if (evt.event === "done") {
            setTurns((prev) => [...prev, evt.data.turn]);
          }
        },
        ac.signal,
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        console.error("[streamChat]", err);
      }
    } finally {
      if (userGenRef.current === gen) {
        abortRef.current = null;
        setStreaming(null);
        await refreshThreadData(targetUser, targetThread, gen);
        await refreshOverview(targetUser, gen);
        await refreshFiles(targetUser, gen);
      }
    }
  };

  const handleSend = async () => {
    if (!chatInput.trim() || streaming) return;
    const text = chatInput.trim();
    const atts = [...pendingAttachments];
    setChatInput("");
    setPendingAttachments([]);
    await streamPrompt(text, atts);
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const handleCreateSideChat = async () => {
    const gen = userGenRef.current;
    const created = await apiClient.createThread(userId);
    if (userGenRef.current !== gen) return;
    setActiveThreadId(created.id);
    setTurns([]);
    await refreshThreadData(userId, created.id, gen);
  };

  const handleSelectThread = async (threadId: string) => {
    if (threadId === activeThreadId) return;
    const gen = userGenRef.current;
    setActiveThreadId(threadId);
    setTurns([]);
    await refreshThreadData(userId, threadId, gen);
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const b64 = btoa(binary);
      const uploaded = await apiClient.uploadFile(userId, file.name, b64);
      setPendingAttachments((prev) => (prev.includes(uploaded.name) ? prev : [...prev, uploaded.name]));
      await refreshOverview(userId, userGenRef.current);
      await refreshFiles(userId, userGenRef.current);
    } finally {
      setUploading(false);
    }
  };

  const handleVmAction = async (action: "start" | "suspend" | "resume") => {
    const gen = userGenRef.current;
    await apiClient.vmAction(userId, action);
    await refreshOverview(userId, gen);
    if (action !== "suspend") {
      await refreshFiles(userId, gen);
    }
  };

  const handleRunTerminal = async () => {
    try {
      const data = await apiClient.execCommand(userId, termCmd);
      setTermOut(`${data.stdout ?? ""}${data.stderr ?? ""}\n[exit=${data.exit_code}]`);
    } catch (err) {
      setTermOut(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    }
    await refreshOverview(userId, userGenRef.current);
  };

  const handleBrowserAction = async (action: "start" | "restart" | "takeover" | "handback") => {
    if (browserBusy) return;
    const gen = userGenRef.current;
    setBrowserBusy(true);
    try {
      const wasTakeover = browserMode === "HUMAN_TAKEOVER";
      await apiClient.browserAction(userId, action, { thread_id: activeThreadId });
      if (action === "start" || action === "restart") {
        setBrowserActive(true);
        setRfbConnectKey((k) => k + 1);
      }
      await refreshOverview(userId, gen);
      await refreshThreadData(userId, activeThreadId, gen);

      // When handing back control after HUMAN_TAKEOVER, automatically resume Agent so it reads the authenticated page!
      if (action === "handback" && wasTakeover) {
        setBrowserBusy(false);
        await streamPrompt(
          "HUMAN_TAKEOVER_COMPLETED: Authentication finished. Please inspect the authenticated browser page and extract the dashboard result.",
        );
        return;
      }
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleDecideApproval = async (approval: ApprovalRecord, decision: "approve" | "deny") => {
    const res = await apiClient.decideApproval(approval.id, decision);
    setDecidedApprovals((prev) => ({
      ...prev,
      [approval.id]: { ...approval, status: res.status || (decision === "approve" ? "APPROVED" : "DENIED") },
    }));
    await refreshOverview(userId, userGenRef.current);
  };

  const handleCreateSchedule = async () => {
    if (!schedPrompt.trim()) return;
    await apiClient.createSchedule({
      user_id: userId,
      name: schedName.trim() || `job-${Date.now() % 1000}`,
      prompt: schedPrompt.trim(),
      delay_ms: 600_000, // let user trigger immediately or wait
      idle_suspend_ms: 1500,
    });
    setSchedPopoverOpen(false);
    await refreshOverview(userId, userGenRef.current);
  };

  const handleTriggerSchedule = async (id: string) => {
    setSchedBusyId(id);
    try {
      await apiClient.triggerSchedule(id);
      await refreshOverview(userId, userGenRef.current);
      await refreshFiles(userId, userGenRef.current);
    } finally {
      setSchedBusyId(null);
    }
  };

  const vmDisplayStatus =
    streaming?.status && streaming.status.includes("唤醒")
      ? "正在唤醒…"
      : vmState === "RUNNING"
        ? "已连接"
        : vmState === "SUSPENDED_WARM"
          ? "已休眠"
          : "未启动";

  const rssMib = currentVM ? (currentVM.host_rss_bytes / 1048576).toFixed(1) : "0.0";
  const hasAlert = pendingApprovals.length > 0 || browserMode === "HUMAN_TAKEOVER";

  return (
    <div className="muse-app" data-theme={theme} data-testid="muse-app">
      {/* LEFT SIDEBAR */}
      {sidebarOpen && (
        <aside className="sidebar" data-testid="sidebar">
          <div className="sidebar-top">
            <div className="brand-row">
              <div className="brand-mark">
                <span className="brand-orb" />
                <span className="brand-name">Enterprise PA</span>
              </div>
              <div className="top-icon-actions">
                <button
                  type="button"
                  className="icon-btn"
                  title={theme === "light" ? "切换深色模式" : "切换浅色模式"}
                  onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
                  data-testid="theme-toggle-btn"
                >
                  {theme === "light" ? "☾" : "☀"}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="折叠侧边栏"
                  onClick={() => setSidebarOpen(false)}
                >
                  ◧
                </button>
              </div>
            </div>

            <div className="user-switcher" role="group" aria-label="User Switcher">
              {["user_a", "user_b"].map((u) => (
                <button
                  key={u}
                  type="button"
                  className={userId === u ? "user-pill active" : "user-pill"}
                  onClick={() => handleSwitchUser(u)}
                  data-testid={`switch-user-${u}`}
                >
                  <span className="user-avatar">{u === "user_a" ? "A" : "B"}</span>
                  <span>{u}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="sidebar-scroll">
            {/* Section 1: Threads / Side Chats */}
            <div className="nav-section">
              <div className="nav-section-head">
                <span className="nav-label">对话</span>
                <button
                  type="button"
                  className="nav-add-btn"
                  onClick={() => void handleCreateSideChat()}
                  data-testid="new-side-chat-btn"
                >
                  + 新建支线对话
                </button>
              </div>
              <div className="nav-list" data-testid="thread-list">
                {(threads.length > 0 ? threads : [activeThread]).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={activeThreadId === t.id ? "nav-item active" : "nav-item"}
                    onClick={() => void handleSelectThread(t.id)}
                    data-testid={`thread-item-${t.id}`}
                  >
                    <span className="nav-item-icon">{t.is_main ? "✦" : "↳"}</span>
                    <span className="nav-item-title">{t.title}</span>
                    {t.message_count > 0 && <span className="nav-count">{t.message_count}</span>}
                  </button>
                ))}
              </div>
            </div>

            {/* Section 2: Spaces */}
            <div className="nav-section">
              <div className="nav-section-head">
                <span className="nav-label">空间 (Spaces)</span>
                <span className="nav-count-muted">{spaces.length}</span>
              </div>
              <div className="nav-list" data-testid="sidebar-spaces-list">
                {spaces.length === 0 ? (
                  <div className="nav-empty">暂无交互式空间</div>
                ) : (
                  spaces.map((sp) => (
                    <button
                      key={sp}
                      type="button"
                      className={activeSpace === sp && drawerOpen ? "nav-item active" : "nav-item"}
                      onClick={() => openSpaceInDrawer(sp)}
                      data-testid={`sidebar-space-${sp}`}
                    >
                      <span className="nav-item-icon">🌐</span>
                      <span className="nav-item-title">{sp}</span>
                    </button>
                  ))
                )}
              </div>
            </div>

            {/* Section 3: 7x24 Schedules */}
            <div className="nav-section">
              <div className="nav-section-head">
                <span className="nav-label">定时任务 (7×24)</span>
                <button
                  type="button"
                  className="nav-add-btn"
                  onClick={() => setSchedPopoverOpen((v) => !v)}
                  data-testid="new-schedule-toggle"
                >
                  + 新建
                </button>
              </div>

              {schedPopoverOpen && (
                <div className="sched-popover" data-testid="schedule-popover">
                  <input
                    className="text-input sm"
                    value={schedName}
                    onChange={(e) => setSchedName(e.target.value)}
                    placeholder="任务名称"
                    data-testid="schedule-name-input"
                  />
                  <input
                    className="text-input sm"
                    value={schedPrompt}
                    onChange={(e) => setSchedPrompt(e.target.value)}
                    placeholder="定时执行的 Agent 指令…"
                    data-testid="schedule-prompt-input"
                  />
                  <div className="sched-pop-actions">
                    <button
                      type="button"
                      className="btn-ghost sm"
                      onClick={() => setSchedPopoverOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn-primary sm"
                      onClick={() => void handleCreateSchedule()}
                      data-testid="create-schedule-submit"
                    >
                      创建任务
                    </button>
                  </div>
                </div>
              )}

              <div className="nav-list" data-testid="sidebar-schedules-list">
                {userSchedules.length === 0 ? (
                  <div className="nav-empty">暂无后台定时任务</div>
                ) : (
                  userSchedules.map((s) => {
                    const lastRun = s.runs[s.runs.length - 1];
                    return (
                      <div key={s.id} className="sched-row" data-testid={`schedule-item-${s.name}`}>
                        <div className="sched-info">
                          <div className="sched-name">{s.name}</div>
                          <div className="sched-meta" data-testid="schedule-run-meta">
                            已运行 <strong>{s.runs.length}</strong> 次
                            {lastRun ? ` · ${lastRun.status}` : " · 待执行"}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn-ghost xs"
                          disabled={schedBusyId === s.id}
                          onClick={() => void handleTriggerSchedule(s.id)}
                          data-testid="trigger-schedule-btn"
                        >
                          {schedBusyId === s.id ? "执行中…" : "立即触发"}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* Bottom Cloud Computer Pill */}
          <div className="sidebar-footer">
            {hasAlert && (
              <button
                type="button"
                className="sidebar-alert-pill"
                onClick={() => {
                  setDrawerTab(browserMode === "HUMAN_TAKEOVER" ? "browser" : "security");
                  setDrawerOpen(true);
                }}
                data-testid="sidebar-alert-pill"
              >
                <span className="pulse-dot" />
                {browserMode === "HUMAN_TAKEOVER"
                  ? "浏览器等待人工接管"
                  : `Sentinel 待审批 (${pendingApprovals.length})`}
              </button>
            )}

            <div className="vm-pill-card" data-testid="cloud-computer-pill">
              <div className="vm-pill-top">
                <span className={`vm-dot state-${vmState}`} />
                <div className="vm-pill-text">
                  <div className="vm-pill-title" data-testid="vm-pill-status">
                    安全虚拟机 ·{" "}
                    {vmState === "RUNNING"
                      ? "运行中"
                      : vmState === "SUSPENDED_WARM"
                        ? "已休眠 (0 RAM)"
                        : "待启动"}
                  </div>
                  <div className="vm-pill-metrics" data-testid="vm-pill-metrics">
                    {vmState === "RUNNING"
                      ? currentVM?.resume_duration_ms
                        ? `Resume ${currentVM.resume_duration_ms}ms · RSS ${rssMib} MiB`
                        : `Boot ${currentVM?.boot_duration_ms ?? 0}ms · RSS ${rssMib} MiB`
                      : `RSS ${rssMib} MiB · PID ${currentVM?.host_pid ?? 0}`}
                  </div>
                </div>
              </div>
              <div className="vm-pill-actions">
                {vmState === "RUNNING" ? (
                  <button
                    type="button"
                    className="btn-ghost xs"
                    onClick={() => void handleVmAction("suspend")}
                    data-testid="vm-pill-suspend-btn"
                  >
                    休眠
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary xs"
                    onClick={() => void handleVmAction(vmState === "SUSPENDED_WARM" ? "resume" : "start")}
                    data-testid="vm-pill-wake-btn"
                  >
                    唤醒
                  </button>
                )}
                <button
                  type="button"
                  className="btn-secondary xs"
                  onClick={() => {
                    setDrawerTab("vm");
                    setDrawerOpen(true);
                  }}
                  data-testid="open-workbench-btn"
                >
                  打开工作台
                </button>
              </div>
            </div>
          </div>
        </aside>
      )}

      {/* CENTER MAIN CHAT STAGE */}
      <main className="chat-stage">
        <header className="chat-header">
          <div className="chat-header-left">
            {!sidebarOpen && (
              <button
                type="button"
                className="icon-btn"
                title="展开侧边栏"
                onClick={() => setSidebarOpen(true)}
              >
                ◧
              </button>
            )}
            <h1 className="thread-heading" data-testid="active-thread-title">
              {activeThread.title}
            </h1>
            <span className={`vm-header-badge state-${vmState}`} data-testid="header-vm-badge">
              <span className={`vm-dot sm state-${vmState}`} />
              {vmDisplayStatus}
            </span>
          </div>

          <div className="chat-header-right">
            <button
              type="button"
              className={drawerOpen ? "btn-secondary sm active-toggle" : "btn-secondary sm"}
              onClick={() => setDrawerOpen((v) => !v)}
              data-testid="toggle-workbench-btn"
            >
              {drawerOpen ? "收起工作台" : "工作台"}
            </button>
          </div>
        </header>

        {/* Active Browser Task Banner */}
        {browserMode === "HUMAN_TAKEOVER" && (
          <div className="browser-task-banner" data-testid="top-browser-banner">
            <div className="banner-left">
              <span className="pulse-dot amber" />
              <span>
                <strong>浏览器任务需要人工接管</strong> — 检测到登录 / MFA 验证页面，Agent 已锁定只读
              </span>
            </div>
            <button
              type="button"
              className="btn-primary sm"
              onClick={openBrowserDrawer}
              data-testid="top-banner-open-browser-btn"
            >
              点击打开实时画面
            </button>
          </div>
        )}

        {/* Conversational Stream */}
        <div className="chat-scroll" data-testid="chat-stream">
          <div className="chat-column">
            {/* Empty State */}
            {turns.length === 0 && !streaming && inlineApprovalCards.length === 0 && (
              <div className="empty-state" data-testid="chat-empty-state">
                <div className="empty-orb">✦</div>
                <h2>你的专属企业云电脑已就绪</h2>
                <p>
                  当前会话运行在 <strong>{userId}</strong> 专属硬件隔离微虚拟机中。所有支线对话共享持久化工作区，凭据零明文代持，浏览器支持实时人工接管。
                </p>
                <div className="starter-grid">
                  {STARTER_PROMPTS.map((sp) => (
                    <button
                      key={sp.title}
                      type="button"
                      className="starter-chip"
                      onClick={() => void streamPrompt(sp.prompt)}
                    >
                      <span className="starter-icon">{sp.icon}</span>
                      <div className="starter-body">
                        <div className="starter-title">{sp.title}</div>
                        <div className="starter-desc">{sp.desc}</div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Completed Turns */}
            {turns.map((turn) => (
              <div key={turn.id} className="turn-group" data-testid="chat-turn">
                {/* User Bubble */}
                <div className="msg-row user">
                  <div className="user-bubble" data-testid="user-bubble">
                    {turn.attachments.length > 0 && (
                      <div className="bubble-attachments">
                        {turn.attachments.map((att) => (
                          <span key={att} className="att-badge">
                            📎 {att}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="user-text">{turn.user_prompt}</div>
                  </div>
                </div>

                {/* Assistant Turn */}
                <div className="msg-row assistant">
                  <div className="assistant-avatar">✦</div>
                  <div className="assistant-body" data-testid="assistant-bubble">
                    <ExecutionTimeline steps={turn.steps} />

                    {turn.reply && (
                      <div className="assistant-prose" data-testid="assistant-prose">
                        <MarkdownView text={turn.reply} />
                      </div>
                    )}

                    {/* Inline Browser Takeover Card */}
                    {turn.takeover_requested && (
                      <div className="inline-card takeover-card" data-testid="inline-takeover-card">
                        <div className="inline-card-head">
                          <div className="inline-card-title">
                            <span>🔐</span>
                            <strong>浏览器人工接管</strong>
                          </div>
                          <span
                            className={`mode-chip ${browserMode === "HUMAN_TAKEOVER" ? "active" : "done"}`}
                            data-testid="inline-takeover-mode"
                          >
                            {browserMode}
                          </span>
                        </div>
                        <p className="inline-card-desc">
                          {turn.takeover_reason || "页面需要完成企业 SSO / MFA 人工认证"}
                        </p>
                        <div className="inline-card-actions">
                          <button
                            type="button"
                            className="btn-primary sm"
                            onClick={openBrowserDrawer}
                            data-testid="inline-takeover-open-btn"
                          >
                            接管浏览器
                          </button>
                          <button
                            type="button"
                            className="btn-success sm"
                            disabled={browserBusy || browserMode !== "HUMAN_TAKEOVER"}
                            onClick={() => void handleBrowserAction("handback")}
                            data-testid="inline-takeover-handback-btn"
                          >
                            交还给 Agent
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Inline Artifact & Space Cards */}
                    {turn.artifacts.length > 0 && (
                      <div className="artifact-card-row" data-testid="inline-artifacts-row">
                        {turn.artifacts.map((art) => (
                          <button
                            key={`${art.kind}:${art.path}`}
                            type="button"
                            className={`artifact-card kind-${art.kind}`}
                            data-testid={
                              art.kind === "space"
                                ? `space-card-${art.name}`
                                : `artifact-card-${art.name}`
                            }
                            onClick={() =>
                              art.kind === "space"
                                ? openSpaceInDrawer(art.name)
                                : void openFileInDrawer(art.path, art.name)
                            }
                          >
                            <span className="art-icon">{art.kind === "space" ? "🌐" : "📄"}</span>
                            <div className="art-info">
                              <div className="art-name">{art.name}</div>
                              <div className="art-action">
                                {art.kind === "space" ? "打开空间预览 →" : "查看构件 →"}
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}

            {/* Active Live Streaming Turn */}
            {streaming && (
              <div className="turn-group streaming" data-testid="streaming-turn">
                <div className="msg-row user">
                  <div className="user-bubble">
                    {streaming.attachments.length > 0 && (
                      <div className="bubble-attachments">
                        {streaming.attachments.map((att) => (
                          <span key={att} className="att-badge">
                            📎 {att}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="user-text">{streaming.user_prompt}</div>
                  </div>
                </div>

                <div className="msg-row assistant">
                  <div className="assistant-avatar pulsing">✦</div>
                  <div className="assistant-body">
                    <div className="live-status-pill" data-testid="live-stream-status">
                      <span className="spinner-dot" />
                      <span>{streaming.status}</span>
                    </div>
                    {streaming.steps.length > 0 && (
                      <div className="live-steps-list">
                        {streaming.steps.map((s) => (
                          <div key={s.step_id} className="live-step-row">
                            <span className={`tl-step-dot ${s.done ? (s.ok ? "ok" : "err") : "run"}`}>
                              {s.done ? (s.ok ? "✓" : "✕") : "⋯"}
                            </span>
                            <span>{s.label}</span>
                            {s.summary && <span className="tl-step-dur">{s.summary}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Inline Sentinel Approval Cards */}
            {inlineApprovalCards.length > 0 && (
              <div className="approval-inline-stack" data-testid="inline-approvals-stack">
                {inlineApprovalCards.map((a) => (
                  <div
                    key={a.id}
                    className={`inline-card approval-card status-${a.status}`}
                    data-testid="inline-approval-card"
                    data-approval-id={a.id}
                    data-approval-status={a.status}
                  >
                    <div className="inline-card-head">
                      <div className="inline-card-title">
                        <span>🛡️</span>
                        <strong>Sentinel 高危写操作审批</strong>
                      </div>
                      <span className={`approval-status-pill status-${a.status}`} data-testid="approval-status-badge">
                        {a.status === "PENDING"
                          ? "待审批"
                          : a.status === "APPROVED"
                            ? "已批准 ✓"
                            : "已拒绝 ✕"}
                      </span>
                    </div>
                    <div className="approval-target">
                      <span className="method-tag">{a.method}</span>
                      <code className="approval-url">{a.url}</code>
                    </div>
                    <div className="approval-meta">
                      <span>Sandbox: {a.sandbox_id}</span>
                      <span>User: {a.user_id}</span>
                      <span>Zero-Plaintext Surrogate Egress</span>
                    </div>
                    {a.status === "PENDING" && (
                      <div className="inline-card-actions">
                        <button
                          type="button"
                          className="btn-success sm"
                          onClick={() => void handleDecideApproval(a, "approve")}
                          data-testid="approval-approve-btn"
                        >
                          批准 (Approve)
                        </button>
                        <button
                          type="button"
                          className="btn-danger sm"
                          onClick={() => void handleDecideApproval(a, "deny")}
                          data-testid="approval-deny-btn"
                        >
                          拒绝 (Deny)
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div ref={chatEndRef} />
          </div>
        </div>

        {/* FLOATING PILL COMPOSER */}
        <div className="composer-dock">
          <div className="composer-shell">
            {pendingAttachments.length > 0 && (
              <div className="composer-attachments" data-testid="composer-attachments">
                {pendingAttachments.map((name) => (
                  <span key={name} className="composer-att-chip" data-testid={`attachment-chip-${name}`}>
                    <span>📎 {name}</span>
                    <button
                      type="button"
                      className="chip-remove"
                      onClick={() => setPendingAttachments((prev) => prev.filter((x) => x !== name))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="composer-row">
              <input
                ref={fileInputRef}
                type="file"
                className="sr-only-input"
                data-testid="file-upload-input"
                onChange={(e) => void handleFileSelected(e)}
              />
              <button
                type="button"
                className="attach-btn"
                title="上传文件到云电脑工作区"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                data-testid="attach-file-btn"
              >
                {uploading ? "…" : "📎"}
              </button>

              <textarea
                ref={textareaRef}
                rows={1}
                className="composer-input"
                placeholder="给你的个人助理发消息…（Enter 发送，Shift+Enter 换行）"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                data-testid="chat-input"
              />

              <div className="composer-right">
                <span className="model-badge" title={`Provider: ${overview?.llm.provider ?? "mock"}`}>
                  {overview?.llm.provider === "openai"
                    ? overview.llm.model
                    : "MockLLM"}
                </span>
                {streaming ? (
                  <button
                    type="button"
                    className="send-circle stop"
                    title="停止生成"
                    onClick={handleStop}
                    data-testid="chat-stop-btn"
                  >
                    ■
                  </button>
                ) : (
                  <button
                    type="button"
                    className="send-circle"
                    title="发送"
                    disabled={!chatInput.trim()}
                    onClick={() => void handleSend()}
                    data-testid="chat-send-btn"
                  >
                    ↑
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* RIGHT COLLAPSIBLE WORKBENCH DRAWER */}
      <WorkbenchDrawer
        open={drawerOpen}
        tab={drawerTab}
        onTabChange={setDrawerTab}
        onClose={() => setDrawerOpen(false)}
        userId={userId}
        currentVM={currentVM}
        browserMode={browserMode}
        browserState={overview?.browser_state ?? null}
        browserActive={browserActive}
        vncWsUrl={overview?.vnc_ws_url ?? null}
        rfbConnectKey={rfbConnectKey}
        spaces={spaces}
        activeSpace={activeSpace}
        onSelectSpace={openSpaceInDrawer}
        activeArtifact={activeArtifact}
        onOpenFile={(fp, name) => void openFileInDrawer(fp, name)}
        files={files}
        onRefreshFiles={() => void refreshFiles(userId, userGenRef.current)}
        termCmd={termCmd}
        onTermCmdChange={setTermCmd}
        termOut={termOut}
        onRunTerminal={() => void handleRunTerminal()}
        onVmAction={(action) => void handleVmAction(action)}
        onBrowserAction={(action) => void handleBrowserAction(action)}
        browserBusy={browserBusy}
        approvals={userApprovals}
        onDecideApproval={(id, decision) => {
          const found = userApprovals.find((a) => a.id === id);
          if (found) void handleDecideApproval(found, decision);
        }}
        connectors={connectors}
      />
    </div>
  );
};
