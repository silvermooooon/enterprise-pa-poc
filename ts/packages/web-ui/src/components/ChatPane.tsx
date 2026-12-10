import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalRecord,
  BrowserState,
  BrowserTaskInfo,
  SandboxInfo,
  StructuredTurn,
  SubAgentWorker,
  ThreadSummary,
  TurnArtifact,
  TurnStep,
} from "../apiClient";
import {
  AgentOrbAvatar,
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconDownload,
  IconFile,
  IconGlobe,
  IconIncognito,
  IconMore,
  IconPlus,
  IconReply,
  IconSearch,
  IconShieldAlert,
  IconSidebar,
  IconSparkles,
  IconStop,
  IconTerminal,
  IconTrash,
} from "../icons";
import { MarkdownView } from "../MarkdownView";

export interface LiveStreamingTurn {
  user_prompt: string;
  attachments: string[];
  status: string;
  steps: TurnStep[];
  artifacts: TurnArtifact[];
  takeoverReason?: string;
}

export interface SlashCommandItem {
  cmd: string;
  desc: string;
  category: string;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  { cmd: "/compact", desc: "压缩当前会话上下文，保留关键决策与文件状态", category: "记忆" },
  { cmd: "/dream", desc: "立即执行离线 Dreaming 记忆整理与 Wiki 断链修复", category: "记忆" },
  { cmd: "/memory", desc: "打开身份与记忆面板（SOUL / MEMORY / Dream Diary）", category: "记忆" },
  { cmd: "/track", desc: "打开目标与持续追踪视图（Tracking & Goals）", category: "追踪" },
  { cmd: "/browser", desc: "打开云端浏览器并接管会话", category: "云电脑" },
  { cmd: "/computer", desc: "打开云电脑状态面板与算力控制", category: "云电脑" },
  { cmd: "/cron", desc: "打开目标与 7×24 定时任务", category: "自动化" },
  { cmd: "/space", desc: "浏览或新建持久化 Space 空间", category: "资料库" },
  { cmd: "/files", desc: "打开资料库与沙箱工作区文件", category: "资料库" },
  { cmd: "/connectors", desc: "管理零明文连接器与出网策略", category: "安全" },
  { cmd: "/clear", desc: "清空当前会话视图并新建子对话", category: "对话" },
];

interface ChatPaneProps {
  collapsed: boolean;
  activeThread: ThreadSummary | undefined;
  turns: StructuredTurn[];
  streamingTurn: LiveStreamingTurn | null;
  vmInfo: SandboxInfo | undefined;
  vmWaking: boolean;
  browserState: BrowserState | null;
  activeBrowserTask: BrowserTaskInfo | null;
  activeWorkers: SubAgentWorker[];
  pendingApprovals: ApprovalRecord[];
  statusPanelOpen: boolean;
  hasUnreadThreads: boolean;
  draft: string;
  attachments: Array<{ name: string; path: string; size: number }>;
  onDraftChange: (v: string) => void;
  onToggleSideChats: () => void;
  onToggleStatusPanel: () => void;
  onOpenBrowserPanel: () => void;
  onStopBrowserTask: () => void;
  onOpenActivityModal: (activityId: string) => void;
  onStopWorker: (workerId: string) => Promise<void>;
  onOpenFilePanel: (filePath: string, fileName: string) => void;
  onOpenSpacePreview: (name: string, path: string) => void;
  onCreateSpaceFromProposal: (name: string) => Promise<void>;
  onDecideApproval: (
    id: string,
    decision: "allow_once" | "allow_always" | "deny",
    scope?: "destination_domain" | "connector",
  ) => Promise<void>;
  onSendMessage: (prompt: string) => Promise<void>;
  onAbortMessage: () => void;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  onRemoveAttachment: (name: string) => void;
  onExecuteSlashCommand: (cmd: string) => void;
  onToast: (msg: string) => void;
}

const ToolAccordion: React.FC<{ steps: TurnStep[]; defaultOpen?: boolean }> = ({ steps, defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen);
  if (steps.length === 0) return null;
  const okCount = steps.filter((s) => s.ok).length;
  const totalMs = steps.reduce((acc, s) => acc + (s.duration_ms || 0), 0);

  return (
    <div className="hatch-tool-message" data-testid="hatch-tool-message">
      <button type="button" className="tool-accordion-head" onClick={() => setOpen((v) => !v)}>
        <span className="tool-head-left">
          <IconTerminal size={14} />
          <span>
            已执行 {steps.length} 项工具调用（{okCount}/{steps.length} 成功）
          </span>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          <span>{totalMs}ms</span>
          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        </span>
      </button>
      {open && (
        <div className="tool-steps-body">
          {steps.map((st) => (
            <div className="tool-step-row" key={st.step_id}>
              <div style={{ minWidth: 0 }}>
                <div className="tool-step-name">
                  {st.ok ? "✓" : "✕"} {st.label}
                </div>
                <div className="tool-step-summary">{st.summary}</div>
              </div>
              <span className="tool-step-meta">
                {st.tool} · {st.duration_ms}ms
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const ChatPane: React.FC<ChatPaneProps> = ({
  collapsed,
  activeThread,
  turns,
  streamingTurn,
  vmInfo,
  vmWaking,
  browserState,
  activeBrowserTask,
  activeWorkers,
  pendingApprovals,
  statusPanelOpen,
  hasUnreadThreads,
  draft,
  attachments,
  onDraftChange,
  onToggleSideChats,
  onToggleStatusPanel,
  onOpenBrowserPanel,
  onStopBrowserTask,
  onOpenActivityModal,
  onStopWorker,
  onOpenFilePanel,
  onOpenSpacePreview,
  onCreateSpaceFromProposal,
  onDecideApproval,
  onSendMessage,
  onAbortMessage,
  onUploadFiles,
  onRemoveAttachment,
  onExecuteSlashCommand,
  onToast,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const compositionJustEndedRef = useRef(false);
  const compositionEndTimerRef = useRef<number | null>(null);
  const discardCompositionRef = useRef(false);
  const discardTimerRef = useRef<number | null>(null);
  const submittingRef = useRef(false);

  const [inChatSearchOpen, setInChatSearchOpen] = useState(false);
  const [inChatQuery, setInChatQuery] = useState("");
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [quotedText, setQuotedText] = useState<string | null>(null);
  const [hiddenTurnIds, setHiddenTurnIds] = useState<Set<string>>(new Set());
  const [dragActive, setDragActive] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [approvalIdx, setApprovalIdx] = useState(0);
  const [approvalPayloadOpen, setApprovalPayloadOpen] = useState(false);
  const [alwaysAllowOpen, setAlwaysAllowOpen] = useState(false);
  const [openFileMenuPath, setOpenFileMenuPath] = useState<string | null>(null);
  const [createdProposalSpaces, setCreatedProposalSpaces] = useState<Record<string, boolean>>({});

  // Cleanup composition timers on unmount
  useEffect(() => {
    return () => {
      if (compositionEndTimerRef.current !== null) {
        window.clearTimeout(compositionEndTimerRef.current);
      }
      if (discardTimerRef.current !== null) {
        window.clearTimeout(discardTimerRef.current);
      }
    };
  }, []);

  // Release submit lock immediately when streaming settles so the next message can be sent without delay
  useEffect(() => {
    if (!streamingTurn) {
      submittingRef.current = false;
    }
  }, [streamingTurn]);

  // Reset thread-scoped quoted reply when switching threads
  useEffect(() => {
    setQuotedText(null);
  }, [activeThread?.id]);

  // Synchronize empty DOM value & auto-resize composer textarea before paint
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (draft === "" && !isComposingRef.current && el.value !== "") {
      el.value = "";
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(192, Math.max(32, el.scrollHeight))}px`;
  }, [draft]);

  // Keep approval deck index in bounds
  useEffect(() => {
    if (approvalIdx >= pendingApprovals.length) {
      setApprovalIdx(Math.max(0, pendingApprovals.length - 1));
    }
    setAlwaysAllowOpen(false);
  }, [pendingApprovals.length, approvalIdx]);

  // Auto-scroll to bottom when a new turn arrives, streaming updates, or container resizes (e.g. split panel opens)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const snapBottom = () => {
      el.scrollTop = el.scrollHeight;
      setShowJumpLatest(false);
    };
    snapBottom();
    const raf = window.requestAnimationFrame(snapBottom);
    return () => window.cancelAnimationFrame(raf);
  }, [turns.length, streamingTurn?.steps.length, streamingTurn?.status, activeBrowserTask?.status, pendingApprovals.length]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!showJumpLatest) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [showJumpLatest]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpLatest(distFromBottom > 120);
  };

  const scrollToLatest = () => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      setShowJumpLatest(false);
    }
  };

  // Slash command matching
  const slashMatches = useMemo(() => {
    if (!draft.startsWith("/")) return [];
    const token = draft.split(/\s/)[0].toLowerCase();
    if (draft.includes(" ")) return [];
    return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(token));
  }, [draft]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatches.length, draft]);

  const showSlashMenu = slashMatches.length > 0;

  const isTakeoverActive = browserState?.mode === "HUMAN_TAKEOVER" || activeBrowserTask?.status === "needs_you";
  const showBrowserBanner = Boolean(
    activeBrowserTask && (activeBrowserTask.status === "working" || activeBrowserTask.status === "needs_you" || isTakeoverActive),
  );

  const vmChip = (() => {
    if (vmWaking) return { cls: "waking", label: "正在唤醒..." };
    const st = (vmInfo?.state ?? "COLD").toUpperCase();
    if (st === "RUNNING") return { cls: "running", label: "运行中" };
    if (st === "SUSPENDED_WARM") return { cls: "suspended", label: "已挂起 · 0 RAM" };
    return { cls: "suspended", label: "待机 · 按需启动" };
  })();

  const orbStatus: "idle" | "working" | "attention" | "suspended" =
    pendingApprovals.length > 0 || isTakeoverActive
      ? "attention"
      : streamingTurn || activeWorkers.length > 0
        ? "working"
        : vmInfo?.state === "SUSPENDED_WARM"
          ? "suspended"
          : "idle";

  const visibleTurns = useMemo(() => {
    const q = inChatQuery.trim().toLowerCase();
    return turns.filter((t) => {
      if (hiddenTurnIds.has(t.id)) return false;
      if (!q) return true;
      return t.user_prompt.toLowerCase().includes(q) || t.reply.toLowerCase().includes(q);
    });
  }, [turns, hiddenTurnIds, inChatQuery]);

  const clearComposerInput = (wasComposing: boolean) => {
    if (wasComposing) {
      discardCompositionRef.current = true;
      if (discardTimerRef.current !== null) {
        window.clearTimeout(discardTimerRef.current);
      }
      discardTimerRef.current = window.setTimeout(() => {
        discardCompositionRef.current = false;
        discardTimerRef.current = null;
      }, 150);
      textareaRef.current?.blur();
    }
    onDraftChange("");
    const el = textareaRef.current;
    if (el) {
      if (wasComposing && el.value !== "") {
        el.value = "";
      }
      el.style.height = "auto";
      el.style.height = `${Math.min(192, Math.max(32, el.scrollHeight))}px`;
    }
  };

  const handleSubmit = async () => {
    if (streamingTurn || submittingRef.current) return;
    const wasComposing = isComposingRef.current;
    const rawValue = wasComposing ? (textareaRef.current?.value ?? draft) : draft;
    const trimmed = rawValue.trim();
    if (!trimmed && attachments.length === 0) return;
    if (showSlashMenu && slashMatches[slashIndex]) {
      const cmd = slashMatches[slashIndex].cmd;
      setQuotedText(null);
      clearComposerInput(wasComposing);
      onExecuteSlashCommand(cmd);
      return;
    }
    const finalPrompt = quotedText
      ? `> ${quotedText.slice(0, 220).replace(/\n/g, " ")}\n\n${trimmed}`
      : trimmed;
    submittingRef.current = true;
    setQuotedText(null);
    clearComposerInput(wasComposing);
    try {
      await onSendMessage(finalPrompt);
    } finally {
      submittingRef.current = false;
    }
  };

  const isImeComposingEvent = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const native = e.nativeEvent;
    return (
      native.isComposing ||
      isComposingRef.current ||
      compositionJustEndedRef.current ||
      e.keyCode === 229 ||
      native.keyCode === 229
    );
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
    discardCompositionRef.current = false;
    compositionJustEndedRef.current = false;
    if (compositionEndTimerRef.current !== null) {
      window.clearTimeout(compositionEndTimerRef.current);
      compositionEndTimerRef.current = null;
    }
    if (discardTimerRef.current !== null) {
      window.clearTimeout(discardTimerRef.current);
      discardTimerRef.current = null;
    }
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = false;
    if (discardCompositionRef.current) {
      if (discardTimerRef.current !== null) {
        window.clearTimeout(discardTimerRef.current);
      }
      discardTimerRef.current = window.setTimeout(() => {
        discardCompositionRef.current = false;
        discardTimerRef.current = null;
      }, 0);
      if (e.currentTarget.value !== "") {
        e.currentTarget.value = "";
      }
      onDraftChange("");
      return;
    }
    compositionJustEndedRef.current = true;
    if (compositionEndTimerRef.current !== null) {
      window.clearTimeout(compositionEndTimerRef.current);
    }
    compositionEndTimerRef.current = window.setTimeout(() => {
      compositionJustEndedRef.current = false;
      compositionEndTimerRef.current = null;
    }, 0);
    const nextVal = e.currentTarget.value;
    if (nextVal !== draft) {
      onDraftChange(nextVal);
    }
  };

  const handleComposerChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (discardCompositionRef.current) {
      if (e.target.value !== "") {
        e.target.value = "";
      }
      onDraftChange("");
      return;
    }
    onDraftChange(e.target.value);
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingEvent(e)) {
      return;
    }
    if (showSlashMenu) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = slashMatches[slashIndex];
        if (chosen) {
          setQuotedText(null);
          clearComposerInput(false);
          onExecuteSlashCommand(chosen.cmd);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        clearComposerInput(false);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!streamingTurn) {
        void handleSubmit();
      }
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData("text");
    if (text && text.length > 4096) {
      e.preventDefault();
      const file = new File([text], `pasted_${Date.now()}.txt`, { type: "text/plain" });
      await onUploadFiles([file]);
      onToast("已将超长粘贴文本自动附加为 .txt 文件");
    }
  };

  const handleCopyText = async (txt: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      onToast("已复制到剪贴板");
    } catch {
      onToast("已复制");
    }
  };

  const activeApproval = pendingApprovals[approvalIdx] ?? pendingApprovals[0] ?? null;

  return (
    <main
      className={`hatch-chat-pane ${collapsed ? "collapsed" : ""}`}
      data-hatch-pane-frame="chat"
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          void onUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Drag-and-drop overlay */}
      {dragActive && (
        <div className="drag-drop-overlay">
          <IconFile size={32} />
          <span>松开鼠标附加文件到云电脑</span>
        </div>
      )}

      {/* Floating Translucent Pill Top Header */}
      <header className="chat-floating-header">
        {/* Left: Chat Switcher Pill + Compact Non-Wrapping Incognito Pill */}
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 0 }}>
          <button
            type="button"
            className="floating-pill-btn"
            data-testid="hatch-chat-switcher"
            onClick={onToggleSideChats}
          >
            {activeThread?.incognito && <IconIncognito size={14} />}
            <span className="floating-pill-title">{activeThread?.title || "主对话"}</span>
            {hasUnreadThreads && <span className="nav-row-dot" />}
            <IconChevronDown size={14} />
          </button>
          {activeThread?.incognito && (
            <span
              className="incognito-header-pill"
              data-testid="incognito-header-badge"
              title="无痕模式 · 不写入记忆"
            >
              <IconIncognito size={12} />
              <span>无痕</span>
            </span>
          )}
        </div>

        {/* Center: Clickable Agent Avatar + Name + VM Status Pill */}
        <button
          type="button"
          className="chat-center-agent-pill"
          data-testid="hatch-header-agent-pill"
          onClick={onToggleStatusPanel}
          title="点击展开或收起右侧状态面板"
        >
          <AgentOrbAvatar size={28} status={orbStatus} />
          <span className="agent-pill-name">Enterprise PA</span>
          <span className={`vm-status-chip ${vmChip.cls}`} data-testid="hatch-vm-status-pill">
            <span className="status-dot-sm" />
            {vmChip.label}
          </span>
        </button>

        {/* Right: Trailing Circular Pills */}
        <div className="chat-trailing-controls" data-testid="hatch-chat-trailing-controls">
          {turns.length > 0 && (
            <button
              type="button"
              className="context-meter-pill"
              data-testid="chat-compact-context-btn"
              onClick={() => onExecuteSlashCommand("/compact")}
              title="点击压缩早期对话上下文 (/compact)"
            >
              <IconSparkles size={12} />
              <span>
                {activeThread?.working_context?.working_tokens
                  ? `${Math.max(1, Math.round(activeThread.working_context.working_tokens / 100) / 10)}k`
                  : "压缩"}
              </span>
            </button>
          )}
          <button
            type="button"
            className={`floating-circle-btn ${inChatSearchOpen ? "active" : ""}`}
            data-testid="hatch-inchat-search-btn"
            onClick={() => setInChatSearchOpen((v) => !v)}
            title="在当前对话中搜索"
          >
            <IconSearch size={16} />
          </button>
          <button
            type="button"
            className={`floating-circle-btn ${statusPanelOpen ? "active" : ""}`}
            data-testid="hatch-status-panel-toggle"
            onClick={onToggleStatusPanel}
            title="切换云电脑与状态面板"
          >
            <IconSidebar size={17} />
            {(pendingApprovals.length > 0 || isTakeoverActive) && (
              <span
                className={`dock-badge-dot ${pendingApprovals.length > 0 || isTakeoverActive ? "attention" : ""}`}
                style={{ top: 5, right: 5 }}
              />
            )}
          </button>
        </div>
      </header>

      {/* In-chat Search Popover */}
      {inChatSearchOpen && (
        <div className="inchat-search-popover" data-testid="hatch-inchat-search-popover">
          <IconSearch size={14} />
          <input
            autoFocus
            className="inchat-search-input"
            placeholder="过滤当前对话消息..."
            value={inChatQuery}
            onChange={(e) => setInChatQuery(e.target.value)}
          />
          <button
            type="button"
            className="icon-btn-sm"
            onClick={() => {
              setInChatQuery("");
              setInChatSearchOpen(false);
            }}
          >
            <IconClose size={14} />
          </button>
        </div>
      )}

      {/* Floating Active Browser Task Banner */}
      {showBrowserBanner && activeBrowserTask && (
        <div className="hatch-browser-task-banner-wrap">
          <div className="hatch-browser-task-banner" data-testid="hatch-browser-task-banner">
            <div
              className={`banner-thumb-box ${isTakeoverActive ? "needs_you" : "working"}`}
              onClick={onOpenBrowserPanel}
              style={{ cursor: "pointer" }}
            >
              {activeBrowserTask.thumbnail_b64 ? (
                <img
                  src={`data:image/png;base64,${activeBrowserTask.thumbnail_b64}`}
                  alt="浏览器实时缩略图"
                />
              ) : (
                <IconGlobe size={18} />
              )}
            </div>
            <button
              type="button"
              className="banner-main-btn"
              data-testid="hatch-browser-task-banner-open"
              onClick={onOpenBrowserPanel}
            >
              <span className="banner-title">{activeBrowserTask.title || "云端浏览器会话"}</span>
              <span className={`banner-sub ${isTakeoverActive ? "needs_you" : ""}`}>
                {isTakeoverActive
                  ? "等待你接管 · 点击打开浏览器完成认证"
                  : `正在浏览 ${activeBrowserTask.domain || "..."}`}
              </span>
            </button>
            <button
              type="button"
              className="banner-stop-btn"
              title="停止浏览器任务"
              data-testid="hatch-browser-task-banner-stop"
              onClick={onStopBrowserTask}
            >
              <IconStop size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Chat Message Feed */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={`chat-scroll-feed ${showBrowserBanner ? "has-banner" : ""} ${pendingApprovals.length > 0 ? "has-approval-deck" : ""}`}
        data-testid="hatch-chat-feed"
      >
        <div className="chat-column">
          {activeThread?.incognito && (
            <div className="incognito-notice-strip" data-testid="incognito-notice-strip">
              <IconIncognito size={13} />
              <span>无痕模式 · 不写入记忆、片段日志或做梦整理</span>
            </div>
          )}
          {visibleTurns.length === 0 && !streamingTurn ? (
            <div className="chat-welcome-hero">
              <AgentOrbAvatar size={64} status={orbStatus} />
              <h1 className="welcome-title">你好，我是你的专属企业云电脑助理</h1>
              <p className="welcome-sub">
                每项任务均运行在你的硬件隔离安全微虚拟机中，支持文件分析、交互式 Space 看板、7×24 定时巡检、零明文凭证出网审批与云端浏览器实时接管。
              </p>
              <div className="welcome-suggestions">
                <button
                  type="button"
                  className="suggestion-card"
                  onClick={() => {
                    onDraftChange("分析 /home/agent/workspace/sales.json 销售数据并生成报告与空间看板");
                    textareaRef.current?.focus();
                  }}
                >
                  <span className="suggestion-card-title">数据分析与空间看板</span>
                  <span className="suggestion-card-desc">在隔离云电脑运行脚本、生成 Markdown 报告与交互式 Space</span>
                </button>
                <button
                  type="button"
                  className="suggestion-card"
                  onClick={() => onExecuteSlashCommand("/browser")}
                >
                  <span className="suggestion-card-title">启动云端隔离浏览器</span>
                  <span className="suggestion-card-desc">实时查看 Chromium 画面并在需要登录/MFA 时人工接管</span>
                </button>
                <button
                  type="button"
                  className="suggestion-card"
                  onClick={() => onExecuteSlashCommand("/cron")}
                >
                  <span className="suggestion-card-title">配置 7×24 定时任务</span>
                  <span className="suggestion-card-desc">云电脑挂起零内存时也能按时自动毫秒唤醒执行巡检</span>
                </button>
                <button
                  type="button"
                  className="suggestion-card"
                  onClick={() => onExecuteSlashCommand("/connectors")}
                >
                  <span className="suggestion-card-title">零明文连接器与审批</span>
                  <span className="suggestion-card-desc">宿主机代理代换真实密钥，高风险请求实时卡片审批</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              {visibleTurns.map((turn) => {
                const compactionBlock = turn.blocks.find((b) => b.type === "compaction_divider");
                if (compactionBlock && compactionBlock.type === "compaction_divider") {
                  return (
                    <div
                      key={turn.id}
                      className="compaction-divider-banner"
                      data-testid="compaction-divider-banner"
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <IconSparkles size={13} />
                        <strong>已压缩早期对话上下文 · 保留关键决策与文件状态</strong>
                      </span>
                      <span style={{ fontFamily: "monospace", fontSize: 11.5 }}>
                        {compactionBlock.tokens_before} → {compactionBlock.tokens_after} tok · {compactionBlock.messages_compacted} 条
                      </span>
                    </div>
                  );
                }

                const outboxBlock = turn.blocks.find((b) => b.type === "outbox_notice");
                if (outboxBlock && outboxBlock.type === "outbox_notice") {
                  return (
                    <div
                      key={turn.id}
                      className="outbox-notice-card"
                      data-testid={`outbox-notice-${turn.id}`}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <strong>🔔 追踪变化通知 · {outboxBlock.title}</strong>
                        <span className="status-pill success">Outbox</span>
                      </div>
                      <div style={{ color: "var(--text-primary)" }}>{outboxBlock.message}</div>
                    </div>
                  );
                }

                const hasBrowserActivity =
                  turn.takeover_requested || turn.steps.some((s) => s.tool.startsWith("browser_"));
                const fileArtifacts = turn.artifacts.filter((a) => a.kind === "file");
                const spaceArtifacts = turn.artifacts.filter((a) => a.kind === "space");
                const browserStatus: "working" | "needs_you" | "completed" = turn.takeover_requested
                  ? isTakeoverActive
                    ? "needs_you"
                    : "completed"
                  : "completed";

                return (
                  <section
                    className={`turn-group ${turn.proactive ? "is-proactive" : ""}`}
                    key={turn.id}
                    data-testid={`chat-turn-${turn.id}`}
                    data-proactive={turn.proactive ? "true" : undefined}
                  >
                    {/* User Bubble (omitted for proactive background worker completion turns!) */}
                    {Boolean(turn.user_prompt?.trim()) && (
                      <div className="user-msg-row">
                        <div className="user-bubble" data-testid="hatch-user-bubble">
                          {turn.user_prompt}
                        </div>
                        {turn.attachments.length > 0 && (
                          <div className="msg-attachments-strip">
                            {turn.attachments.map((att) => (
                              <span className="msg-attachment-chip" key={att}>
                                <IconFile size={12} />
                                {att}
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="msg-hover-actions">
                          <button
                            type="button"
                            className="msg-action-pill"
                            onClick={() => void handleCopyText(turn.user_prompt)}
                          >
                            <IconCopy size={12} /> 复制
                          </button>
                          <button
                            type="button"
                            className="msg-action-pill"
                            onClick={() => {
                              setQuotedText(turn.user_prompt);
                              textareaRef.current?.focus();
                            }}
                          >
                            <IconReply size={12} /> 引用
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Assistant Blocks */}
                    <div className="assistant-msg-block">
                      {turn.proactive && (
                        <div className="proactive-worker-badge" data-testid="proactive-worker-badge">
                          <IconSparkles size={12} />
                          <span>后台子智能体已完成并推送结果</span>
                        </div>
                      )}

                      <ToolAccordion steps={turn.steps} />

                      {turn.reply && (
                        <div className="assistant-prose">
                          <MarkdownView text={turn.reply} />
                        </div>
                      )}

                      {/* Muse-style clickable source citation chips + Activity Details link */}
                      {((turn.sources && turn.sources.length > 0) || turn.activity_id) && (
                        <div className="chat-sources-footer" data-testid="chat-sources-footer">
                          {turn.sources && turn.sources.length > 0 && (
                            <div className="chat-source-chips-bar" data-testid="chat-source-chips">
                              {turn.sources.slice(0, 6).map((src, sIdx) => (
                                <a
                                  key={`${src.url}-${sIdx}`}
                                  href={src.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="chat-source-chip"
                                  title={src.title}
                                >
                                  <IconGlobe size={11} />
                                  <span className="chat-source-domain">{src.domain}</span>
                                  <span className="chat-source-title">{src.title}</span>
                                </a>
                              ))}
                            </div>
                          )}
                          {turn.activity_id && (
                            <button
                              type="button"
                              className="chat-activity-detail-link"
                              data-testid="chat-open-activity-detail-btn"
                              onClick={() => onOpenActivityModal(turn.activity_id!)}
                            >
                              <IconSearch size={12} />
                              <span>查看子智能体执行详情</span>
                              <IconChevronRight size={12} />
                            </button>
                          )}
                        </div>
                      )}

                      {/* Inline Browser Task Card */}
                      {hasBrowserActivity && (
                        <div className="hatch-browser-task-card" data-testid="hatch-browser-task-card">
                          <div className="browser-card-top">
                            <div className={`browser-card-icon-tile ${browserStatus}`}>
                              <IconGlobe size={20} />
                            </div>
                            <div className="browser-card-meta">
                              <div className="browser-card-title">
                                {activeBrowserTask?.title || "云端浏览器任务"}
                              </div>
                              <div className="browser-card-sub">
                                {browserStatus === "needs_you"
                                  ? turn.takeover_reason || "等待你接管完成登录 / MFA 认证"
                                  : "浏览器操作已完成 · 可随时打开查看"}
                              </div>
                            </div>
                            {browserStatus === "needs_you" && (
                              <button
                                type="button"
                                className="banner-stop-btn"
                                onClick={onStopBrowserTask}
                                title="停止任务"
                              >
                                <IconStop size={12} />
                              </button>
                            )}
                          </div>
                          {activeBrowserTask?.thumbnail_b64 && (
                            <div className="browser-card-preview" onClick={onOpenBrowserPanel}>
                              <img
                                src={`data:image/png;base64,${activeBrowserTask.thumbnail_b64}`}
                                alt="浏览器页面预览"
                              />
                            </div>
                          )}
                          <button
                            type="button"
                            className={`browser-card-cta ${browserStatus === "needs_you" ? "needs_you" : ""}`}
                            data-testid="hatch-browser-card-open-btn"
                            onClick={onOpenBrowserPanel}
                          >
                            {browserStatus === "needs_you" ? "接管浏览器" : "打开浏览器"}
                          </button>
                        </div>
                      )}

                      {/* Inline Sandbox File / Artifact Cards */}
                      {fileArtifacts.map((art) => (
                        <div
                          key={art.path}
                          className="hatch-sandbox-file-card"
                          data-testid="hatch-sandbox-file-card"
                          onClick={() => onOpenFilePanel(art.path, art.name)}
                        >
                          <div className="file-card-badge">
                            {art.name.split(".").pop()?.toUpperCase().slice(0, 4) || "FILE"}
                          </div>
                          <div className="file-card-info">
                            <div className="file-card-name">{art.name}</div>
                            <div className="file-card-sub">{art.path}</div>
                          </div>
                          <div
                            style={{ position: "relative" }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              className="icon-btn-sm"
                              onClick={() =>
                                setOpenFileMenuPath((cur) => (cur === art.path ? null : art.path))
                              }
                            >
                              <IconMore size={15} />
                            </button>
                            {openFileMenuPath === art.path && (
                              <div
                                className="side-chats-options-menu"
                                style={{ top: 34, right: 0, width: 150 }}
                              >
                                <button
                                  type="button"
                                  className="popover-item"
                                  onClick={() => {
                                    setOpenFileMenuPath(null);
                                    void handleCopyText(art.path);
                                  }}
                                >
                                  <span className="popover-item-left">
                                    <IconCopy size={14} /> 复制路径
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="popover-item"
                                  onClick={() => {
                                    setOpenFileMenuPath(null);
                                    onOpenFilePanel(art.path, art.name);
                                  }}
                                >
                                  <span className="popover-item-left">
                                    <IconDownload size={14} /> 查看/下载
                                  </span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      ))}

                      {/* Inline Space Proposal / Created Cards */}
                      {spaceArtifacts.map((sp) => {
                        const isReady = createdProposalSpaces[sp.name] ?? true;
                        const cleanName = sp.name.replace(/\.(html|md)$/i, "");
                        return (
                          <div
                            key={sp.path}
                            className="hatch-space-proposal-card"
                            data-testid="hatch-space-proposal-card"
                          >
                            <div className="space-prop-head">
                              <div className="space-prop-monogram">
                                {cleanName.slice(0, 2).toUpperCase()}
                              </div>
                              <div>
                                <div className="browser-card-title">{cleanName}</div>
                                <div className="browser-card-sub">空间提案 / Space proposal</div>
                              </div>
                            </div>
                            <ul className="space-prop-list">
                              <li>持久化保存于专属云电脑沙箱（{sp.path}）</li>
                              <li>支持右侧分屏实时预览、源码编辑与资料库快速检索</li>
                            </ul>
                            <div className="space-prop-footer">
                              {isReady ? (
                                <button
                                  type="button"
                                  className="muse-btn primary"
                                  data-testid="hatch-space-card-open-btn"
                                  onClick={() => onOpenSpacePreview(sp.name, sp.path)}
                                >
                                  打开空间
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="muse-btn primary"
                                  onClick={async () => {
                                    await onCreateSpaceFromProposal(cleanName);
                                    setCreatedProposalSpaces((prev) => ({ ...prev, [sp.name]: true }));
                                  }}
                                >
                                  立即创建
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}

                      <div className="msg-hover-actions">
                        <button
                          type="button"
                          className="msg-action-pill"
                          onClick={() => void handleCopyText(turn.reply)}
                        >
                          <IconCopy size={12} /> 复制
                        </button>
                        <button
                          type="button"
                          className="msg-action-pill"
                          data-testid={`quote-turn-${turn.id}`}
                          onClick={() => {
                            setQuotedText(turn.reply.slice(0, 180));
                            textareaRef.current?.focus();
                          }}
                        >
                          <IconReply size={12} /> 引用
                        </button>
                        <button
                          type="button"
                          className="msg-action-pill"
                          onClick={() =>
                            setHiddenTurnIds((prev) => {
                              const next = new Set(prev);
                              next.add(turn.id);
                              return next;
                            })
                          }
                        >
                          <IconTrash size={12} /> 删除
                        </button>
                      </div>
                    </div>
                  </section>
                );
              })}

              {/* Live Streaming Turn */}
              {streamingTurn && (
                <section className="turn-group" data-testid="hatch-streaming-turn">
                  <div className="user-msg-row">
                    <div className="user-bubble">{streamingTurn.user_prompt}</div>
                  </div>
                  <div className="assistant-msg-block">
                    <ToolAccordion steps={streamingTurn.steps} defaultOpen />
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text-secondary)" }}>
                      <span className="status-pill working">{streamingTurn.status || "正在处理…"}</span>
                    </div>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {/* Floating Bottom Overlay: Jump-to-Latest + Approval Card Deck + Floating Pill Composer */}
      <div className="chat-bottom-overlay">
        {showJumpLatest && (
          <button
            type="button"
            className="hatch-jump-to-latest"
            data-testid="hatch-jump-to-latest"
            onClick={scrollToLatest}
          >
            <IconArrowDown size={13} /> 回到底部
          </button>
        )}

        {/* Stacked Approval Card Deck directly above Composer */}
        {activeApproval && (
          <div className="hatch-approval-card-deck" data-testid="hatch-approval-card-deck">
            <div className="approval-deck-head">
              <div className="approval-deck-title-row">
                <div className="approval-icon-badge">
                  <IconShieldAlert size={18} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div className="approval-summary-text">
                    Enterprise PA 需要你的批准：向 {activeApproval.host || "目标服务"} 发送 {activeApproval.method} 请求
                  </div>
                  <div className="approval-sub-text">
                    {activeApproval.method} {activeApproval.url}
                  </div>
                </div>
              </div>
              {pendingApprovals.length > 1 && (
                <div className="approval-pager">
                  <button
                    type="button"
                    className="icon-btn-sm"
                    onClick={() => setApprovalIdx((i) => Math.max(0, i - 1))}
                    disabled={approvalIdx === 0}
                  >
                    <IconChevronLeft size={14} />
                  </button>
                  <span>
                    审批 {approvalIdx + 1} / {pendingApprovals.length}
                  </span>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    onClick={() => setApprovalIdx((i) => Math.min(pendingApprovals.length - 1, i + 1))}
                    disabled={approvalIdx >= pendingApprovals.length - 1}
                  >
                    <IconChevronRight size={14} />
                  </button>
                </div>
              )}
            </div>

            <div className="approval-payload-box">
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {approvalPayloadOpen
                  ? JSON.stringify(
                      {
                        approval_id: activeApproval.id,
                        token_id: activeApproval.token_id,
                        method: activeApproval.method,
                        host: activeApproval.host,
                        path: activeApproval.path,
                        zero_plaintext: true,
                      },
                      null,
                      0,
                    )
                  : `连接器凭证：${activeApproval.token_id} · 路径 ${activeApproval.path || "/"}（零明文宿主机代换）`}
              </span>
              <div style={{ display: "inline-flex", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="muse-btn sm subtle"
                  onClick={() => setApprovalPayloadOpen((v) => !v)}
                >
                  {approvalPayloadOpen ? "收起" : "详情"}
                </button>
                <button
                  type="button"
                  className="muse-btn sm subtle"
                  onClick={() => void handleCopyText(`${activeApproval.method} ${activeApproval.url}`)}
                >
                  <IconCopy size={12} />
                </button>
              </div>
            </div>

            <div className="approval-actions-row">
              <button
                type="button"
                className="muse-btn danger-ghost"
                data-testid="approval-deck-deny"
                onClick={() => void onDecideApproval(activeApproval.id, "deny")}
              >
                拒绝
              </button>
              <button
                type="button"
                className="muse-btn"
                data-testid="approval-deck-allow-once"
                onClick={() => void onDecideApproval(activeApproval.id, "allow_once")}
              >
                仅允许本次
              </button>
              <div style={{ position: "relative" }}>
                <button
                  type="button"
                  className="muse-btn primary"
                  data-testid="approval-deck-always-allow-trigger"
                  onClick={() => setAlwaysAllowOpen((v) => !v)}
                >
                  <span>始终允许</span>
                  <IconChevronDown size={13} />
                </button>
                {alwaysAllowOpen && (
                  <div className="always-allow-dropdown" data-testid="approval-deck-always-allow-menu">
                    <button
                      type="button"
                      className="popover-item"
                      data-testid="approval-deck-always-allow-domain"
                      onClick={() => {
                        setAlwaysAllowOpen(false);
                        void onDecideApproval(activeApproval.id, "allow_always", "destination_domain");
                      }}
                    >
                      <span className="popover-item-left">
                        <IconCheck size={14} /> 始终允许此域名
                      </span>
                    </button>
                    <button
                      type="button"
                      className="popover-item"
                      data-testid="approval-deck-always-allow-connector"
                      onClick={() => {
                        setAlwaysAllowOpen(false);
                        void onDecideApproval(activeApproval.id, "allow_always", "connector");
                      }}
                    >
                      <span className="popover-item-left">
                        <IconCheck size={14} /> 始终允许此连接器
                      </span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Live Background Sub-Agent Worker Bar (Composer stays unlocked!) */}
        {activeWorkers.length > 0 && (
          <div className="live-worker-bar" data-testid="live-worker-bar">
            <div className="live-worker-bar-left">
              <span className="pulse-dot-inline" />
              <span className="live-worker-label">
                <strong>{activeWorkers[0].subagent_label}</strong> · {activeWorkers[0].title}
              </span>
              <span className="live-worker-sub">：{activeWorkers[0].current_subtitle}</span>
              {activeWorkers.length > 1 && (
                <span className="live-worker-extra">+{activeWorkers.length - 1} 个运行中</span>
              )}
            </div>
            <div className="live-worker-bar-actions">
              <button
                type="button"
                className="muse-btn sm subtle"
                data-testid="live-worker-view-btn"
                onClick={() => onOpenActivityModal(activeWorkers[0].activity_id)}
              >
                查看动态
              </button>
              <button
                type="button"
                className="muse-btn sm danger-ghost"
                data-testid="live-worker-stop-btn"
                onClick={() => void onStopWorker(activeWorkers[0].id)}
              >
                <IconStop size={11} /> 停止
              </button>
            </div>
          </div>
        )}

        {/* Floating Pill Composer (rounded-32) + Slash Command Menu */}
        <div className="composer-anchor-wrap">
          {showSlashMenu && (
            <div className="hatch-slash-command-menu" data-testid="hatch-slash-command-menu">
              {slashMatches.map((item, idx) => (
                <button
                  key={item.cmd}
                  type="button"
                  className={`slash-item ${idx === slashIndex ? "active" : ""}`}
                  data-testid={`slash-cmd-${item.cmd.slice(1)}`}
                  onMouseEnter={() => setSlashIndex(idx)}
                  onClick={() => {
                    setQuotedText(null);
                    clearComposerInput(isComposingRef.current);
                    onExecuteSlashCommand(item.cmd);
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="slash-cmd-name">{item.cmd}</span>
                    <span className="slash-cmd-desc">{item.desc}</span>
                  </div>
                  <span className="slash-cmd-cat">{item.category}</span>
                </button>
              ))}
            </div>
          )}

          <div className="hatch-composer" data-testid="hatch-composer">
            {quotedText && (
              <div className="composer-quote-strip" data-testid="composer-quote-strip">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  引用：{quotedText}
                </span>
                <button type="button" className="icon-btn-sm" onClick={() => setQuotedText(null)}>
                  <IconClose size={13} />
                </button>
              </div>
            )}

            {attachments.length > 0 && (
              <div className="composer-attachments-strip">
                {attachments.map((a) => (
                  <span className="composer-attachment-pill" key={a.name}>
                    <IconFile size={13} />
                    <span>{a.name}</span>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      style={{ width: 18, height: 18 }}
                      onClick={() => onRemoveAttachment(a.name)}
                    >
                      <IconClose size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="composer-input-row">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                data-testid="composer-file-input"
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    void onUploadFiles(e.target.files);
                    e.target.value = "";
                  }
                }}
              />
              <button
                type="button"
                className="composer-attach-btn"
                title="附加文件到云电脑"
                data-testid="composer-attach-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <IconPlus size={18} />
              </button>

              <textarea
                ref={textareaRef}
                rows={1}
                className="composer-textarea"
                data-testid="composer-input"
                placeholder="发消息给 Enterprise PA，或输入 / 调出快捷指令…"
                value={draft}
                onChange={handleComposerChange}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                onKeyDown={handleComposerKeyDown}
                onPaste={(e) => void handlePaste(e)}
              />

              <div className="composer-action-slot" data-hatch-composer-action-slot="true">
                {streamingTurn ? (
                  <button
                    type="button"
                    className="composer-stop-btn"
                    data-testid="hatch-composer-stop-button"
                    data-hatch-composer-action="stop"
                    title="停止生成"
                    onClick={onAbortMessage}
                  >
                    <IconStop size={12} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="composer-send-btn"
                    data-testid="composer-send-button"
                    data-hatch-composer-action="send"
                    title="发送"
                    disabled={!draft.trim() && attachments.length === 0}
                    onClick={() => void handleSubmit()}
                  >
                    <IconArrowUp size={16} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
};
