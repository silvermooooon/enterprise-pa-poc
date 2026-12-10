import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiClient,
  type ActivityRunWithSubagents,
  type AllowRule,
  type ApprovalRecord,
  type AuditEventRecord,
  type AvatarStatusState,
  type BrowserState,
  type BrowserTaskInfo,
  type ConnectorBinding,
  type DirEntry,
  type DreamDiaryEntry,
  type MemoryOverviewResponse,
  type PoolStats,
  type RuntimeSettings,
  type SandboxInfo,
  type ScheduleRecord,
  type SpaceRecord,
  type StructuredTurn,
  type SubAgentWorker,
  type ThreadSummary,
  type TrackingListResponse,
  type TurnArtifact,
  type TurnStep,
  type UnifiedSearchResult,
} from "./apiClient";
import { ActivityDetailsModal } from "./components/ActivityDetailsModal";
import { BrowserSessionPanel } from "./components/BrowserSessionPanel";
import { ChatPane, type LiveStreamingTurn } from "./components/ChatPane";
import { DockRail, type ActiveNavRoute } from "./components/DockRail";
import { FileSidePanel } from "./components/FileSidePanel";
import {
  KeyboardShortcutsModal,
  QuickSearchModal,
  SettingsModal,
  type ThemePreference,
} from "./components/Modals";
import { ResizeDivider } from "./components/ResizeDivider";
import { SideChatsDrawer } from "./components/SideChatsDrawer";
import { ConnectionsRoute, GoalsRoute, LibraryRoute } from "./components/SplitRoutes";
import { StatusPanel, type StatusPanelTab } from "./components/StatusPanel";

type RightPanelMode =
  | { kind: "closed" }
  | { kind: "status"; tab: StatusPanelTab }
  | { kind: "browser" }
  | { kind: "file"; path: string; name: string; previewUrl?: string }
  | { kind: "goals" }
  | { kind: "library" }
  | { kind: "connections" };

const DEFAULT_USER_ID = "user_a";

function readInitialTheme(): ThemePreference {
  try {
    const v = localStorage.getItem("pa_muse_theme");
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {}
  return "light";
}

function resolveEffectiveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function readInitialSidePinned(): boolean {
  try {
    return localStorage.getItem("pa_muse_side_chats_pinned") === "true";
  } catch {
    return false;
  }
}

export const App: React.FC = () => {
  const userId = DEFAULT_USER_ID;

  // Theme
  const [themePref, setThemePref] = useState<ThemePreference>(readInitialTheme);
  useEffect(() => {
    const apply = () => {
      document.documentElement.setAttribute("data-theme", resolveEffectiveTheme(themePref));
    };
    apply();
    try {
      localStorage.setItem("pa_muse_theme", themePref);
    } catch {}
    if (themePref === "system" && window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [themePref]);

  // Shell & Panel Geometry State
  const [sideChatsPinned, setSideChatsPinned] = useState<boolean>(readInitialSidePinned);
  const [sideChatsOpen, setSideChatsOpen] = useState<boolean>(readInitialSidePinned);
  const [sideChatsWidth, setSideChatsWidth] = useState<number>(240);

  const [rightPanel, setRightPanel] = useState<RightPanelMode>(() =>
    typeof window !== "undefined" && window.innerWidth >= 1200
      ? { kind: "status", tab: "activity" }
      : { kind: "closed" },
  );
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(380);
  const [rightPanelMaximized, setRightPanelMaximized] = useState<boolean>(false);

  // Modals
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [quickSearchQuery, setQuickSearchQuery] = useState("");
  const [quickSearchResults, setQuickSearchResults] = useState<UnifiedSearchResult | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // Domain State (100% fetched from /api/v1)
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>("main");
  const [turns, setTurns] = useState<StructuredTurn[]>([]);
  const [streamingTurn, setStreamingTurn] = useState<LiveStreamingTurn | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Array<{ name: string; path: string; size: number }>>([]);

  const [sandboxes, setSandboxes] = useState<SandboxInfo[]>([]);
  const [poolStats, setPoolStats] = useState<PoolStats | null>(null);
  const [settings, setSettings] = useState<RuntimeSettings | null>(null);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [allowRules, setAllowRules] = useState<AllowRule[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [browserState, setBrowserState] = useState<BrowserState | null>(null);
  const [activeBrowserTask, setActiveBrowserTask] = useState<BrowserTaskInfo | null>(null);
  const [browserTasks, setBrowserTasks] = useState<BrowserTaskInfo[]>([]);
  const [vncWsUrl, setVncWsUrl] = useState<string | null>(null);
  const [vncConnectKey, setVncConnectKey] = useState(0);

  const [spaces, setSpaces] = useState<SpaceRecord[]>([]);
  const [activeSpace, setActiveSpace] = useState<SpaceRecord | null>(null);
  const [activeSpaceContent, setActiveSpaceContent] = useState("");
  const [workspaceFiles, setWorkspaceFiles] = useState<DirEntry[]>([]);
  const [connectors, setConnectors] = useState<ConnectorBinding[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEventRecord[]>([]);
  const [memoryOverview, setMemoryOverview] = useState<MemoryOverviewResponse | null>(null);
  const [dreams, setDreams] = useState<DreamDiaryEntry[]>([]);
  const [dreamBusy, setDreamBusy] = useState(false);
  const [trackingData, setTrackingData] = useState<TrackingListResponse | null>(null);
  const [activities, setActivities] = useState<ActivityRunWithSubagents[]>([]);
  const [avatarStatus, setAvatarStatus] = useState<AvatarStatusState | null>(null);
  const [selectedActivityId, setSelectedActivityId] = useState<string | null>(null);

  // File Side Panel Content
  const [openFileContent, setOpenFileContent] = useState("");
  const [openFileLoading, setOpenFileLoading] = useState(false);

  // Busy & Toast states
  const [vmBusy, setVmBusy] = useState(false);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  // Data Refreshers
  const refreshOverview = useCallback(async () => {
    try {
      const ov = await apiClient.getOverview(userId);
      setSandboxes(ov.sandboxes ?? []);
      setPoolStats(ov.pool_stats ?? null);
      if (ov.settings) setSettings(ov.settings);
      setApprovals(ov.approvals ?? []);
      setAllowRules(ov.allow_rules ?? []);
      setSchedules((ov.schedules ?? []).filter((s) => s.user_id === userId));
      setBrowserState(ov.browser_state ?? null);
      if (ov.active_browser_task !== undefined) setActiveBrowserTask(ov.active_browser_task ?? null);
      if (ov.browser_tasks) setBrowserTasks(ov.browser_tasks);
      if (ov.avatar_status) setAvatarStatus(ov.avatar_status);
      if (ov.vnc_ws_url) setVncWsUrl(ov.vnc_ws_url);
    } catch {}
  }, [userId]);

  const refreshActivities = useCallback(async () => {
    try {
      const res = await apiClient.listActivities(userId, 50);
      setActivities(res.activities ?? []);
      if (res.avatar_status) setAvatarStatus(res.avatar_status);
    } catch {}
  }, [userId]);

  const refreshThreads = useCallback(async () => {
    try {
      const res = await apiClient.listThreads(userId, true);
      setThreads(res.threads ?? []);
    } catch {}
  }, [userId]);

  const refreshMessages = useCallback(
    async (tid: string) => {
      try {
        const res = await apiClient.getThreadMessages(userId, tid);
        setTurns(res.turns ?? []);
      } catch {}
    },
    [userId],
  );

  const refreshFilesAndSpaces = useCallback(
    async (wake = false) => {
      try {
        const [filesRes, spacesRes] = await Promise.all([
          apiClient.listFiles(userId, "/home/agent/workspace", wake).catch(() => ({ entries: [] })),
          apiClient.listSpaces(userId, wake).catch(() => ({ spaces: [] })),
        ]);
        setWorkspaceFiles(filesRes.entries ?? []);
        setSpaces(spacesRes.spaces ?? []);
      } catch {}
    },
    [userId],
  );

  const refreshConnectors = useCallback(async () => {
    try {
      const res = await apiClient.getConnectors(userId);
      setConnectors(res.connectors ?? []);
      setAllowRules(res.allow_rules ?? []);
      setAuditEvents(res.audit_events ?? []);
    } catch {}
  }, [userId]);

  const refreshBrowserState = useCallback(async () => {
    try {
      const st = await apiClient.getBrowserState(userId);
      setBrowserState(st.cdp_state ?? null);
      setActiveBrowserTask(st.active_task ?? null);
      setBrowserTasks(st.tasks ?? []);
      if (st.vnc_ws_url) setVncWsUrl(st.vnc_ws_url);
    } catch {}
  }, [userId]);

  const refreshMemoryAndDreams = useCallback(
    async (wake = false) => {
      try {
        const [memOv, dreamRes] = await Promise.all([
          apiClient.getMemoryOverview(userId, activeThreadId, wake).catch(() => null),
          apiClient.listDreams(userId).catch(() => ({ dreams: [], dream_in_progress: false })),
        ]);
        if (memOv) setMemoryOverview(memOv);
        setDreams(dreamRes.dreams ?? []);
      } catch {}
    },
    [userId, activeThreadId],
  );

  const refreshTracking = useCallback(async () => {
    try {
      const res = await apiClient.listTracking(userId);
      setTrackingData(res);
    } catch {}
  }, [userId]);

  // Initial Load & Real-Time SSE Subscription
  useEffect(() => {
    void refreshOverview();
    void refreshThreads();
    void refreshMessages(activeThreadId);
    void refreshFilesAndSpaces();
    void refreshConnectors();
    void refreshTracking();
    void refreshMemoryAndDreams();
    void refreshActivities();

    const unsub = apiClient.subscribeUserEvents(userId, (eventType, envelope) => {
      const payload = ((envelope as { data?: Record<string, unknown> }).data ?? envelope) as Record<string, unknown>;
      if (eventType === "vm_state" || eventType === "approval_update" || eventType === "schedule_run") {
        void refreshOverview();
      }
      if (eventType === "approval_update" || eventType === "connector_updated") {
        void refreshConnectors();
      }
      if (eventType === "browser_state") {
        void refreshBrowserState();
        void refreshOverview();
      }
      if (eventType === "thread_updated" || eventType === "context_compacted") {
        void refreshThreads();
        void refreshMessages(activeThreadId);
      }
      if (eventType === "file_updated" || eventType === "space_updated") {
        void refreshFilesAndSpaces();
      }
      if (eventType === "settings_updated") {
        void refreshOverview();
      }
      if (eventType === "memory_updated" || eventType === "dream_started" || eventType === "dream_completed") {
        void refreshMemoryAndDreams();
      }
      if (eventType === "tracking_updated" || eventType === "outbox_dispatched") {
        void refreshTracking();
        void refreshMessages(activeThreadId);
      }
      if (eventType === "avatar_status") {
        setAvatarStatus(payload as unknown as AvatarStatusState);
      }
      if (
        eventType === "activity_created" ||
        eventType === "activity_updated" ||
        eventType === "activity_completed"
      ) {
        const act = payload.activity as ActivityRunWithSubagents | undefined;
        if (act && act.id) {
          setActivities((prev) => {
            const exists = prev.some((a) => a.id === act.id);
            if (!exists) return [act, ...prev];
            return prev.map((a) => (a.id === act.id ? act : a));
          });
        }
        void refreshActivities();
      }
      if (
        eventType === "worker_spawned" ||
        eventType === "worker_step" ||
        eventType === "worker_steered" ||
        eventType === "worker_completed" ||
        eventType === "worker_stopped" ||
        eventType === "worker_failed"
      ) {
        void refreshActivities();
      }
      if (eventType === "assistant_proactive_message") {
        const tid = String(payload.thread_id ?? "main");
        const proactiveTurn = payload.turn as StructuredTurn | undefined;
        if (tid === activeThreadId && proactiveTurn && proactiveTurn.id) {
          setTurns((prev) => (prev.some((t) => t.id === proactiveTurn.id) ? prev : [...prev, proactiveTurn]));
        }
        void refreshActivities();
        void refreshThreads();
      }
    });

    const poll = window.setInterval(() => {
      void refreshOverview();
      void refreshActivities();
    }, 3000);

    return () => {
      unsub();
      window.clearInterval(poll);
    };
  }, [
    userId,
    activeThreadId,
    refreshOverview,
    refreshThreads,
    refreshMessages,
    refreshFilesAndSpaces,
    refreshConnectors,
    refreshBrowserState,
    refreshMemoryAndDreams,
    refreshTracking,
    refreshActivities,
  ]);

  // Quick Search Live Query
  useEffect(() => {
    if (!quickSearchOpen) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await apiClient.search(userId, quickSearchQuery);
        if (!cancelled) setQuickSearchResults(res);
      } catch {}
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [quickSearchOpen, quickSearchQuery, userId]);

  // Global Keyboard Shortcuts (⌘K, ⌘J, ⌘,, ⌘/, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setQuickSearchOpen((v) => !v);
        return;
      }
      if (mod && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (rightPanel.kind === "goals" || rightPanel.kind === "library" || rightPanel.kind === "connections") {
          setRightPanel({ kind: "closed" });
          setRightPanelMaximized(false);
        } else {
          setSideChatsOpen((v) => !v);
        }
        return;
      }
      if (mod && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((v) => !v);
        return;
      }
      if (mod && e.key === "/") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (e.key === "Escape") {
        if (quickSearchOpen) setQuickSearchOpen(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (shortcutsOpen) setShortcutsOpen(false);
        else if (rightPanel.kind === "status") {
          setRightPanel({ kind: "closed" });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [quickSearchOpen, settingsOpen, shortcutsOpen, rightPanel.kind]);

  // Derived Domain Views
  const vmInfo = useMemo(() => sandboxes.find((s) => s.sandbox_id === userId), [sandboxes, userId]);
  const activeThread = useMemo(() => threads.find((t) => t.id === activeThreadId) ?? threads[0], [threads, activeThreadId]);

  const pendingApprovals = useMemo(
    () =>
      approvals
        .filter((a) => (a.user_id === userId || a.sandbox_id === userId) && a.status === "PENDING")
        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [approvals, userId],
  );
  const approvalHistory = useMemo(
    () =>
      approvals
        .filter((a) => (a.user_id === userId || a.sandbox_id === userId) && a.status !== "PENDING")
        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [approvals, userId],
  );

  const activeWorkers = useMemo<SubAgentWorker[]>(() => {
    const running: SubAgentWorker[] = [];
    for (const act of activities) {
      for (const w of act.subagents) {
        if (w.status === "running") running.push(w);
      }
    }
    return running;
  }, [activities]);

  const selectedActivity = useMemo(
    () => (selectedActivityId ? activities.find((a) => a.id === selectedActivityId) ?? null : null),
    [activities, selectedActivityId],
  );

  const handleStopWorker = useCallback(
    async (workerId: string) => {
      try {
        await apiClient.stopWorker(userId, workerId, "用户在界面停止任务");
        await refreshActivities();
        showToast("已停止后台子智能体任务");
      } catch (err) {
        showToast(`停止失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [userId, refreshActivities, showToast],
  );

  const handleOpenActivityModal = useCallback(
    (activityId: string) => {
      setSelectedActivityId(activityId);
      void apiClient
        .getActivity(userId, activityId)
        .then((fresh) => {
          setActivities((prev) =>
            prev.some((a) => a.id === fresh.id) ? prev.map((a) => (a.id === fresh.id ? fresh : a)) : [fresh, ...prev],
          );
        })
        .catch(() => {});
    },
    [userId],
  );

  const activityFeed = useMemo(() => {
    const items: Array<{ id: string; source: string; title: string; status: string; time: string; detail?: string }> = [];
    for (const sc of schedules) {
      for (const r of sc.runs) {
        items.push({
          id: `cron-${r.run_id}`,
          source: "定时任务",
          title: `${sc.name}（唤醒自 ${r.woke_from_state}）`,
          status: r.status,
          time: new Date(r.started_at).toLocaleTimeString(),
          detail: r.output || r.error,
        });
      }
    }
    const workerOrchestrationTools = new Set(["spawn_worker", "list_workers", "get_worker_status", "steer_worker", "stop_worker"]);
    for (const t of [...turns]
      .reverse()
      .filter((x) => {
        if (x.proactive || !x.user_prompt.trim()) return false;
        // UI Polish: deduplicate raw [对话] rows for turns already represented by structured ActivityRuns
        if (x.activity_id) return false;
        if (activities.length > 0 && x.steps.length > 0 && x.steps.every((s) => workerOrchestrationTools.has(s.tool))) {
          return false;
        }
        return true;
      })
      .slice(0, 6)) {
      items.push({
        id: `turn-${t.id}`,
        source: "对话",
        title: t.user_prompt.slice(0, 36),
        status: "OK",
        time: new Date(t.created_at).toLocaleTimeString(),
        detail: `${t.steps.length} 步工具调用 · ${t.reply.slice(0, 120)}`,
      });
    }
    return items;
  }, [schedules, turns, activities.length]);

  const activeNav: ActiveNavRoute = (() => {
    if (rightPanel.kind === "goals") return "goals";
    if (rightPanel.kind === "library") return activeSpace ? "space" : "library";
    if (rightPanel.kind === "connections") return "connections";
    return "chat";
  })();

  const openPanel = (next: RightPanelMode, defaultW?: number) => {
    setRightPanelMaximized(false);
    setRightPanel(next);
    if (defaultW) {
      setRightPanelWidth(defaultW);
    }
  };

  // Actions
  const handleToggleSidePinned = () => {
    setSideChatsPinned((prev) => {
      const next = !prev;
      setSideChatsOpen(next);
      try {
        localStorage.setItem("pa_muse_side_chats_pinned", next ? "true" : "false");
      } catch {}
      return next;
    });
  };

  const handleSelectThread = async (tid: string) => {
    setActiveThreadId(tid);
    await refreshMessages(tid);
    void refreshThreads();
  };

  const handleCreateThread = async (incognito = false) => {
    const created = await apiClient.createThread(userId, undefined, incognito);
    await refreshThreads();
    setActiveThreadId(created.id);
    setTurns([]);
    showToast(incognito ? `已新建无痕对话（不写入记忆）：${created.title}` : `已新建子对话：${created.title}`);
  };

  const handleCompactActiveThread = async () => {
    const res = await apiClient.compactThread(userId, activeThreadId, "compact");
    await Promise.all([refreshMessages(activeThreadId), refreshThreads(), refreshMemoryAndDreams()]);
    if (!res.compacted) {
      showToast(`当前对话已精简（${res.tokens_before} tokens，无需压缩）`);
    } else {
      showToast(`已压缩上下文：${res.tokens_before} → ${res.tokens_after} tokens（压缩 ${res.messages_compacted} 条）`);
    }
  };

  const handleTriggerDream = async () => {
    setDreamBusy(true);
    try {
      const entry = await apiClient.triggerDream(userId, true);
      await Promise.all([refreshMemoryAndDreams(), refreshOverview()]);
      showToast(`Dreaming 完成：${entry.summary}`);
    } catch (err) {
      showToast(`Dreaming 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDreamBusy(false);
    }
  };

  const handleRollbackDream = async (dreamId: string) => {
    setDreamBusy(true);
    try {
      await apiClient.rollbackDream(userId, dreamId);
      await refreshMemoryAndDreams();
      showToast(`已回滚整理 ${dreamId} 并重建索引`);
    } catch (err) {
      showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDreamBusy(false);
    }
  };

  const handleRenameThread = async (tid: string, title: string) => {
    await apiClient.updateThread(userId, tid, { title });
    await refreshThreads();
  };

  const handlePinThread = async (tid: string, pinned: boolean) => {
    await apiClient.updateThread(userId, tid, { pinned });
    await refreshThreads();
  };

  const handleArchiveThread = async (tid: string, archived: boolean) => {
    await apiClient.updateThread(userId, tid, { archived });
    await refreshThreads();
    if (archived && activeThreadId === tid) {
      setActiveThreadId("main");
      await refreshMessages("main");
    }
    showToast(archived ? "已归档子对话" : "已取消归档");
  };

  const handleDeleteThread = async (tid: string) => {
    await apiClient.deleteThread(userId, tid);
    await refreshThreads();
    if (activeThreadId === tid) {
      setActiveThreadId("main");
      await refreshMessages("main");
    }
    showToast("已删除子对话");
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    for (const f of arr) {
      const buf = await f.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const b64 = btoa(binary);
      const uploaded = await apiClient.uploadFile(userId, f.name, b64);
      setAttachments((prev) => [...prev.filter((x) => x.name !== uploaded.name), uploaded]);
      showToast(`已上传 ${uploaded.name} 至云电脑工作区`);
    }
    void refreshFilesAndSpaces();
  };

  const handleOpenFilePanel = async (filePath: string, fileName: string, previewUrl?: string) => {
    openPanel({ kind: "file", path: filePath, name: fileName, previewUrl }, Math.round(window.innerWidth * 0.48));
    setOpenFileLoading(true);
    try {
      const res = await apiClient.readFile(userId, filePath);
      setOpenFileContent(res.content);
    } catch (err) {
      setOpenFileContent(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOpenFileLoading(false);
    }
  };

  const handleOpenSpaceInLibrary = async (sp: SpaceRecord) => {
    setActiveSpace(sp);
    openPanel({ kind: "library" }, Math.round(window.innerWidth * 0.5));
    try {
      const res = await apiClient.readFile(userId, sp.path);
      setActiveSpaceContent(res.content);
    } catch {
      setActiveSpaceContent("");
    }
  };

  const handleOpenBrowserPanel = async () => {
    openPanel({ kind: "browser" }, Math.round(window.innerWidth * 0.52));
    setVncConnectKey((k) => k + 1);
    await refreshBrowserState();
    if (!vncWsUrl) {
      setBrowserBusy(true);
      try {
        await apiClient.browserAction(userId, "start");
        await refreshBrowserState();
        setVncConnectKey((k) => k + 1);
      } finally {
        setBrowserBusy(false);
      }
    }
  };

  const handleSendMessage = async (prompt: string) => {
    if (abortControllerRef.current) return;
    const attNames = attachments.map((a) => a.name);
    setDraft("");
    setAttachments([]);
    const ac = new AbortController();
    abortControllerRef.current = ac;

    const live: LiveStreamingTurn = {
      user_prompt: prompt,
      attachments: attNames,
      status: "正在连接云电脑…",
      steps: [],
      artifacts: [],
    };
    setStreamingTurn(live);

    try {
      await apiClient.streamChat(
        userId,
        activeThreadId,
        { prompt, attachments: attNames },
        (evt) => {
          if (evt.event === "status") {
            setStreamingTurn((cur) => (cur ? { ...cur, status: evt.data.message } : cur));
          } else if (evt.event === "tool_start") {
            const pendingStep: TurnStep = {
              step_id: evt.data.step_id,
              tool: evt.data.tool,
              label: evt.data.label,
              args: evt.data.args,
              ok: true,
              summary: "执行中…",
              result: "",
              duration_ms: 0,
            };
            setStreamingTurn((cur) => (cur ? { ...cur, status: evt.data.label, steps: [...cur.steps, pendingStep] } : cur));
          } else if (evt.event === "tool_end") {
            setStreamingTurn((cur) =>
              cur
                ? {
                    ...cur,
                    steps: cur.steps.map((s) =>
                      s.step_id === evt.data.step_id
                        ? { ...s, ok: evt.data.ok, summary: evt.data.summary, result: evt.data.result, duration_ms: evt.data.duration_ms }
                        : s,
                    ),
                  }
                : cur,
            );
          } else if (evt.event === "artifact") {
            setStreamingTurn((cur) => (cur ? { ...cur, artifacts: [...cur.artifacts, evt.data as TurnArtifact] } : cur));
          } else if (evt.event === "takeover_required") {
            setStreamingTurn((cur) => (cur ? { ...cur, takeoverReason: evt.data.reason } : cur));
            void refreshBrowserState();
          } else if (evt.event === "done") {
            setTurns((prev) => (prev.some((t) => t.id === evt.data.turn.id) ? prev : [...prev, evt.data.turn]));
            setStreamingTurn(null);
            if (abortControllerRef.current === ac) {
              abortControllerRef.current = null;
            }
          } else if (evt.event === "error") {
            showToast(`执行出错：${evt.data.error}`);
            setStreamingTurn(null);
            if (abortControllerRef.current === ac) {
              abortControllerRef.current = null;
            }
          }
        },
        ac.signal,
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        showToast(err instanceof Error ? err.message : "流式对话失败");
      }
      setStreamingTurn(null);
    } finally {
      if (abortControllerRef.current === ac) {
        abortControllerRef.current = null;
      }
      void Promise.all([
        refreshThreads(),
        refreshOverview(),
        refreshFilesAndSpaces(),
        refreshBrowserState(),
        refreshMemoryAndDreams(),
        refreshActivities(),
      ]);
    }
  };

  const handleAbortMessage = () => {
    abortControllerRef.current?.abort();
    void apiClient.abortChat(userId, activeThreadId);
    setStreamingTurn(null);
    showToast("已停止生成");
  };

  const handleExecuteSlashCommand = (cmd: string) => {
    setDraft("");
    switch (cmd) {
      case "/compact":
        void handleCompactActiveThread();
        break;
      case "/dream":
        void handleTriggerDream();
        break;
      case "/memory":
        void refreshMemoryAndDreams(true);
        openPanel({ kind: "status", tab: "identity" }, 380);
        break;
      case "/track":
        void refreshTracking();
        openPanel({ kind: "goals" }, Math.round(window.innerWidth * 0.48));
        break;
      case "/browser":
        void handleOpenBrowserPanel();
        break;
      case "/computer":
        openPanel({ kind: "status", tab: "computer" }, 380);
        break;
      case "/cron":
        void refreshTracking();
        openPanel({ kind: "goals" }, Math.round(window.innerWidth * 0.48));
        break;
      case "/space":
      case "/files":
        setActiveSpace(null);
        void refreshFilesAndSpaces();
        openPanel({ kind: "library" }, Math.round(window.innerWidth * 0.48));
        break;
      case "/connectors":
        void refreshConnectors();
        openPanel({ kind: "connections" }, Math.round(window.innerWidth * 0.48));
        break;
      case "/clear":
        void handleCreateThread(false);
        break;
      default:
        break;
    }
  };

  const handleDecideApproval = async (
    id: string,
    decision: "allow_once" | "allow_always" | "deny",
    scope?: "destination_domain" | "connector",
  ) => {
    await apiClient.decideApproval(id, decision, scope);
    await Promise.all([refreshOverview(), refreshConnectors()]);
    showToast(
      decision === "deny"
        ? "已拒绝出网请求"
        : decision === "allow_always"
          ? "已允许并保存「始终允许」规则"
          : "已批准本次出网请求",
    );
  };

  const handleVmAction = async (action: "start" | "suspend" | "resume") => {
    setVmBusy(true);
    try {
      await apiClient.vmAction(userId, action);
      await refreshOverview();
      showToast(action === "suspend" ? "云电脑已挂起，宿主机内存已回收至 0 MB" : "云电脑已就绪运行");
    } finally {
      setVmBusy(false);
    }
  };

  const handleTakeControl = async () => {
    setBrowserBusy(true);
    try {
      await apiClient.browserAction(userId, "takeover", { reason: "用户手动接管浏览器", thread_id: activeThreadId });
      await refreshBrowserState();
      await refreshOverview();
      setVncConnectKey((k) => k + 1);
      showToast("你已接管浏览器控制权（Agent CDP 已互斥锁定）");
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleDoneControl = async () => {
    setBrowserBusy(true);
    try {
      await apiClient.browserAction(userId, "handback", { thread_id: activeThreadId });
      await refreshBrowserState();
      await refreshOverview();
      showToast("已交还控制权给 Agent，正在继续读取认证后页面");
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleStopBrowser = async () => {
    setBrowserBusy(true);
    try {
      await apiClient.browserAction(userId, "stop");
      await refreshBrowserState();
      showToast("已停止浏览器任务");
    } finally {
      setBrowserBusy(false);
    }
  };

  const orbStatus: "idle" | "working" | "attention" | "suspended" =
    pendingApprovals.length > 0 || browserState?.mode === "HUMAN_TAKEOVER"
      ? "attention"
      : streamingTurn || activeWorkers.length > 0
        ? "working"
        : vmInfo?.state === "SUSPENDED_WARM"
          ? "suspended"
          : "idle";

  const hasRightPanel = rightPanel.kind !== "closed";
  const chatCollapsed = hasRightPanel && rightPanelMaximized;

  return (
    <div className="muse-shell" data-testid="muse-app-shell">
      {toast && (
        <div className="muse-toast" data-testid="muse-toast">
          {toast}
        </div>
      )}

      {/* Layer 1: Far-Left 78px Icon Dock Rail */}
      <DockRail
        activeNav={activeNav}
        activeSpaceId={activeSpace?.id}
        chatCollapsed={chatCollapsed}
        hasChatNotification={threads.some((t) => t.unread_count > 0)}
        hasAttention={pendingApprovals.length > 0 || browserState?.mode === "HUMAN_TAKEOVER"}
        agentOrbStatus={orbStatus}
        spaces={spaces}
        vmDriver={poolStats?.driver ?? "apple-vz"}
        settings={settings}
        onRestoreChat={() => setRightPanelMaximized(false)}
        onClickChat={() => {
          if (activeNav !== "chat") {
            setRightPanelMaximized(false);
            setRightPanel({ kind: "closed" });
          } else {
            setSideChatsOpen((v) => !v);
          }
        }}
        onOpenSearch={() => setQuickSearchOpen(true)}
        onOpenRoute={(route) => {
          setRightPanelMaximized(false);
          if (route === "library") {
            setActiveSpace(null);
            void refreshFilesAndSpaces(true);
          } else if (route === "connections") {
            void refreshConnectors();
          } else if (route === "goals") {
            void refreshTracking();
          }
          openPanel({ kind: route }, Math.round(window.innerWidth * 0.48));
        }}
        onOpenSpace={(sp) => void handleOpenSpaceInLibrary(sp)}
        onSwitchProvider={async (prov) => {
          try {
            const updated = await apiClient.updateSettings({ provider: prov });
            setSettings(updated);
            showToast(`已切换推理引擎：${updated.model}`);
          } catch (err) {
            showToast(err instanceof Error ? err.message : "切换失败");
          }
        }}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onOpenSettings={() => {
          void refreshMemoryAndDreams(true);
          setSettingsOpen(true);
        }}
      />

      {/* Layer 2: Collapsible & Pinnable Side Chats Drawer */}
      <SideChatsDrawer
        open={sideChatsOpen}
        pinned={sideChatsPinned}
        width={sideChatsWidth}
        threads={threads}
        activeThreadId={activeThreadId}
        onOpen={() => setSideChatsOpen(true)}
        onClose={() => setSideChatsOpen(false)}
        onTogglePinned={handleToggleSidePinned}
        onResize={setSideChatsWidth}
        onSelectThread={(tid) => void handleSelectThread(tid)}
        onCreateThread={handleCreateThread}
        onRenameThread={handleRenameThread}
        onPinThread={handlePinThread}
        onArchiveThread={handleArchiveThread}
        onDeleteThread={handleDeleteThread}
      />

      {/* Layer 3: Main Chat Pane */}
      <ChatPane
        collapsed={chatCollapsed}
        activeThread={activeThread}
        turns={turns}
        streamingTurn={streamingTurn}
        vmInfo={vmInfo}
        vmWaking={vmBusy}
        browserState={browserState}
        activeBrowserTask={activeBrowserTask}
        activeWorkers={activeWorkers}
        pendingApprovals={pendingApprovals}
        statusPanelOpen={rightPanel.kind === "status"}
        hasUnreadThreads={threads.some((t) => t.unread_count > 0)}
        draft={draft}
        attachments={attachments}
        onDraftChange={setDraft}
        onToggleSideChats={() => setSideChatsOpen((v) => !v)}
        onToggleStatusPanel={() => {
          if (rightPanel.kind === "status") {
            setRightPanel({ kind: "closed" });
          } else {
            openPanel({ kind: "status", tab: pendingApprovals.length > 0 ? "approvals" : "activity" }, 380);
          }
        }}
        onOpenBrowserPanel={() => void handleOpenBrowserPanel()}
        onStopBrowserTask={() => void handleStopBrowser()}
        onOpenActivityModal={handleOpenActivityModal}
        onStopWorker={handleStopWorker}
        onOpenFilePanel={(fp, fn) => void handleOpenFilePanel(fp, fn)}
        onOpenSpacePreview={(name, fp) => {
          const found = spaces.find((s) => s.filename === name || s.path === fp);
          if (found) {
            void handleOpenSpaceInLibrary(found);
          } else {
            void handleOpenFilePanel(fp, name, apiClient.spacePreviewUrl(userId, name));
          }
        }}
        onCreateSpaceFromProposal={async (name) => {
          const created = await apiClient.createSpace(userId, { name, format: "html" });
          await refreshFilesAndSpaces();
          void handleOpenSpaceInLibrary(created);
        }}
        onDecideApproval={handleDecideApproval}
        onSendMessage={handleSendMessage}
        onAbortMessage={handleAbortMessage}
        onUploadFiles={handleUploadFiles}
        onRemoveAttachment={(name) => setAttachments((prev) => prev.filter((a) => a.name !== name))}
        onExecuteSlashCommand={handleExecuteSlashCommand}
        onToast={showToast}
      />

      {/* Layer 4: Right Contextual Side Panels & Resizable Split-View Architecture */}
      {hasRightPanel && !chatCollapsed && (
        <ResizeDivider
          ariaLabel="调整右侧面板宽度"
          onDelta={(dx) =>
            setRightPanelWidth((w) => {
              const maxW = Math.max(380, window.innerWidth - 78 - (sideChatsPinned ? sideChatsWidth : 0) - 360);
              return Math.max(320, Math.min(maxW, w - dx));
            })
          }
        />
      )}

      {hasRightPanel ? (
        <div
          className={`right-panel-shell ${rightPanelMaximized ? "maximized" : ""}`}
          style={rightPanelMaximized ? undefined : { width: rightPanelWidth }}
        >
          {rightPanel.kind === "status" && (
            <StatusPanel
              activeTab={rightPanel.tab}
              onTabChange={(tab) => {
                setRightPanel({ kind: "status", tab });
                if (tab === "identity") void refreshMemoryAndDreams(true);
              }}
              onClose={() => setRightPanel({ kind: "closed" })}
              vmInfo={vmInfo}
              poolStats={poolStats}
              vmBusy={vmBusy}
              browserState={browserState}
              browserTasks={browserTasks}
              schedules={schedules}
              pendingApprovals={pendingApprovals}
              approvalHistory={approvalHistory}
              activities={activities}
              avatarStatus={avatarStatus}
              activityFeed={activityFeed}
              memoryOverview={memoryOverview}
              dreams={dreams}
              dreamBusy={dreamBusy}
              onVmAction={handleVmAction}
              onOpenBrowserPanel={() => void handleOpenBrowserPanel()}
              onStartNewBrowser={async () => {
                setBrowserBusy(true);
                try {
                  await apiClient.browserAction(userId, "start");
                  await refreshBrowserState();
                  openPanel({ kind: "browser" }, Math.round(window.innerWidth * 0.52));
                  setVncConnectKey((k) => k + 1);
                } finally {
                  setBrowserBusy(false);
                }
              }}
              onOpenAllGoals={() => {
                void refreshTracking();
                openPanel({ kind: "goals" }, Math.round(window.innerWidth * 0.48));
              }}
              onOpenFile={(fp, fn) => void handleOpenFilePanel(fp, fn)}
              onOpenActivityModal={handleOpenActivityModal}
              onStopWorker={handleStopWorker}
              onTriggerDream={handleTriggerDream}
              onRollbackDream={handleRollbackDream}
              onToggleSchedulePause={async (id, currentlyEnabled) => {
                await apiClient.updateSchedule(id, { paused: currentlyEnabled });
                await refreshOverview();
              }}
              onTriggerSchedule={async (id) => {
                await apiClient.triggerSchedule(id);
                await refreshOverview();
                showToast("已触发 7×24 定时任务执行");
              }}
              onDecideApproval={handleDecideApproval}
            />
          )}

          {rightPanel.kind === "browser" && (
            <BrowserSessionPanel
              browserState={browserState}
              activeTask={activeBrowserTask}
              vncWsUrl={vncWsUrl}
              connectKey={vncConnectKey}
              busy={browserBusy}
              onTakeControl={handleTakeControl}
              onDoneControl={handleDoneControl}
              onStopSession={handleStopBrowser}
              onStartBrowser={async () => {
                setBrowserBusy(true);
                try {
                  await apiClient.browserAction(userId, "start");
                  await refreshBrowserState();
                  setVncConnectKey((k) => k + 1);
                } finally {
                  setBrowserBusy(false);
                }
              }}
              onNavigate={async (action, targetUrl) => {
                const res = await apiClient.browserNavigate(userId, action, targetUrl);
                if (!res.ok && res.error) {
                  showToast(res.error);
                } else {
                  await refreshBrowserState();
                }
              }}
              onClose={() => setRightPanel({ kind: "closed" })}
              onToast={showToast}
            />
          )}

          {rightPanel.kind === "file" && (
            <FileSidePanel
              filePath={rightPanel.path}
              fileName={rightPanel.name}
              content={openFileContent}
              loading={openFileLoading}
              maximized={rightPanelMaximized}
              previewUrl={rightPanel.previewUrl}
              onToggleMaximize={() => setRightPanelMaximized((v) => !v)}
              onSave={async (fp, nextContent) => {
                await apiClient.saveFile(userId, fp, nextContent);
                setOpenFileContent(nextContent);
                void refreshFilesAndSpaces();
                if (fp === "/home/agent/SOUL.md" || fp === "/home/agent/MEMORY.md" || fp.startsWith("/home/agent/memory/")) {
                  void refreshMemoryAndDreams();
                }
              }}
              onDelete={async (fp) => {
                await apiClient.deleteFile(userId, fp);
                setRightPanel({ kind: "closed" });
                setRightPanelMaximized(false);
                void refreshFilesAndSpaces();
                showToast("已删除文件");
              }}
              onClose={() => {
                setRightPanel({ kind: "closed" });
                setRightPanelMaximized(false);
              }}
              onToast={showToast}
            />
          )}

          {rightPanel.kind === "goals" && (
            <GoalsRoute
              schedules={schedules}
              trackingData={trackingData}
              maximized={rightPanelMaximized}
              onToggleMaximize={() => setRightPanelMaximized((v) => !v)}
              onClose={() => {
                setRightPanel({ kind: "closed" });
                setRightPanelMaximized(false);
              }}
              onCreateSchedule={async (payload) => {
                await apiClient.createSchedule({ user_id: userId, idle_suspend_ms: 1500, ...payload });
                await refreshOverview();
                showToast(`已创建${payload.kind === "follow_up" ? "跟进提醒" : "定时任务"}：${payload.name}`);
              }}
              onTogglePause={async (id, currentlyEnabled) => {
                await apiClient.updateSchedule(id, { paused: currentlyEnabled });
                await refreshOverview();
              }}
              onTriggerNow={async (id) => {
                await apiClient.triggerSchedule(id);
                await refreshOverview();
                showToast("定时任务已执行完成");
              }}
              onDelete={async (id) => {
                await apiClient.deleteSchedule(id);
                await refreshOverview();
                showToast("已删除定时任务");
              }}
              onCreateTracking={async (payload) => {
                await apiClient.createTracking(userId, payload);
                await refreshTracking();
                showToast(payload.kind === "tracking" ? `已创建追踪项：${payload.title}` : `已创建目标：${payload.title}`);
              }}
              onUpdateTracking={async (id, patch) => {
                await apiClient.updateTracking(userId, id, patch);
                await refreshTracking();
              }}
              onDeleteTracking={async (id) => {
                await apiClient.deleteTracking(userId, id);
                await refreshTracking();
                showToast("已删除追踪/目标");
              }}
              onCheckTrackerNow={async (id) => {
                const res = await apiClient.checkTrackerNow(userId, id);
                await Promise.all([refreshTracking(), refreshMessages(activeThreadId)]);
                const disp = res.result?.outbox.disposition;
                showToast(
                  disp === "dispatched"
                    ? `监测到变化并已通过 Outbox 通知：${res.result?.diff_summary}`
                    : `检查完成：${res.result?.diff_summary || "无变化（已静默）"}`,
                );
              }}
              onOpenFile={(fp, fn) => void handleOpenFilePanel(fp, fn)}
              onDiscussInChat={(prompt) => {
                setRightPanelMaximized(false);
                setDraft(prompt);
              }}
            />
          )}

          {rightPanel.kind === "library" && (
            <LibraryRoute
              spaces={spaces}
              workspaceFiles={workspaceFiles}
              activeSpace={activeSpace}
              activeSpaceContent={activeSpaceContent}
              maximized={rightPanelMaximized}
              onToggleMaximize={() => setRightPanelMaximized((v) => !v)}
              onClose={() => {
                setActiveSpace(null);
                setRightPanel({ kind: "closed" });
                setRightPanelMaximized(false);
              }}
              onSelectSpace={(sp) => {
                if (!sp) {
                  setActiveSpace(null);
                } else {
                  void handleOpenSpaceInLibrary(sp);
                }
              }}
              onCreateSpace={async (name, content, format) => {
                const created = await apiClient.createSpace(userId, { name, content, format });
                await refreshFilesAndSpaces();
                setActiveSpace(created);
                setActiveSpaceContent(content);
                showToast(`已创建持久化空间：${created.name}`);
              }}
              onSaveSpaceContent={async (fp, nextContent) => {
                await apiClient.saveFile(userId, fp, nextContent);
                setActiveSpaceContent(nextContent);
                showToast("空间内容已保存");
              }}
              onOpenFile={(fp, fn) => void handleOpenFilePanel(fp, fn)}
              onUploadFiles={handleUploadFiles}
              spacePreviewUrl={(fn) => apiClient.spacePreviewUrl(userId, fn)}
            />
          )}

          {rightPanel.kind === "connections" && (
            <ConnectionsRoute
              connectors={connectors}
              allowRules={allowRules}
              auditEvents={auditEvents}
              maximized={rightPanelMaximized}
              onToggleMaximize={() => setRightPanelMaximized((v) => !v)}
              onClose={() => {
                setRightPanel({ kind: "closed" });
                setRightPanelMaximized(false);
              }}
              onUpdatePolicy={async (tokenId, policy) => {
                await apiClient.updateConnectorPolicy(userId, tokenId, policy);
                await refreshConnectors();
                showToast(`连接器策略已更新为 ${policy}`);
              }}
              onTestEgress={async (c) => {
                const host = c.allowed_hosts[0] || "corp.internal";
                showToast(`已检查 ${host} 的零明文替代凭证绑定（${c.token_id}）`);
              }}
            />
          )}
        </div>
      ) : (
        <button
          type="button"
          className="right-edge-open-handle"
          data-testid="hatch-status-panel-open-drag-handle"
          title="展开右侧状态面板"
          aria-label="展开右侧状态面板"
          onClick={() => openPanel({ kind: "status", tab: "activity" }, 380)}
        >
          <span className="side-chats-edge-pill" />
        </button>
      )}

      {/* Layer 5: Global Modals */}
      <QuickSearchModal
        open={quickSearchOpen}
        results={quickSearchResults}
        query={quickSearchQuery}
        onQueryChange={setQuickSearchQuery}
        onClose={() => setQuickSearchOpen(false)}
        onSelectNav={(nav) => {
          if (nav === "chat") {
            setRightPanelMaximized(false);
            setRightPanel({ kind: "closed" });
          } else if (nav === "settings") {
            setSettingsOpen(true);
          } else {
            if (nav === "library") {
              setActiveSpace(null);
              void refreshFilesAndSpaces();
            }
            if (nav === "connections") void refreshConnectors();
            openPanel({ kind: nav }, Math.round(window.innerWidth * 0.48));
          }
        }}
        onSelectThread={(tid) => void handleSelectThread(tid)}
        onSelectSpace={(name) => {
          const found = spaces.find((s) => s.name === name);
          if (found) void handleOpenSpaceInLibrary(found);
          else openPanel({ kind: "library" }, Math.round(window.innerWidth * 0.48));
        }}
        onSelectFile={(fp, fn) => void handleOpenFilePanel(fp, fn)}
      />

      <SettingsModal
        open={settingsOpen}
        themePref={themePref}
        settings={settings}
        vmInfo={vmInfo}
        poolStats={poolStats}
        memoryOverview={memoryOverview}
        dreams={dreams}
        dreamBusy={dreamBusy}
        onThemeChange={setThemePref}
        onSaveSettings={async (patch) => {
          const updated = await apiClient.updateSettings(patch);
          setSettings(updated);
          showToast("设置已保存");
        }}
        onVmAction={handleVmAction}
        onOpenConnections={() => {
          void refreshConnectors();
          openPanel({ kind: "connections" }, Math.round(window.innerWidth * 0.48));
        }}
        onImportMemory={async (text) => {
          const res = await apiClient.importMemory(userId, text);
          await refreshMemoryAndDreams();
          showToast(`已导入 ${res.imported_facts} 条长期记忆并重建索引`);
        }}
        onResetMemory={async () => {
          await apiClient.resetMemory(userId);
          await refreshMemoryAndDreams();
          showToast("已安全清空记忆并重建索引（SOUL.md 与工作区完整保留）");
        }}
        onTriggerDream={handleTriggerDream}
        onRollbackDream={handleRollbackDream}
        onUpdateDreamConfig={async (patch) => {
          await apiClient.updateDreamConfig(userId, patch);
          await refreshMemoryAndDreams();
          showToast("已更新 Dreaming 策略");
        }}
        onToast={showToast}
        onClose={() => setSettingsOpen(false)}
      />

      <KeyboardShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <ActivityDetailsModal
        activity={selectedActivity}
        onClose={() => setSelectedActivityId(null)}
        onStopWorker={handleStopWorker}
      />
    </div>
  );
};
