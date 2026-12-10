import React, { useRef, useState } from "react";
import type {
  AllowRule,
  AuditEventRecord,
  ConnectorBinding,
  DirEntry,
  ScheduleRecord,
  SpaceRecord,
  TrackingItem,
  TrackingListResponse,
} from "../apiClient";
import {
  IconArrowLeft,
  IconCheck,
  IconClock,
  IconClose,
  IconConnections,
  IconFile,
  IconGoals,
  IconGrid,
  IconLibrary,
  IconList,
  IconMaximize,
  IconMinimize,
  IconMore,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSpace,
  IconTrash,
  IconUpload,
} from "../icons";
import { MarkdownView } from "../MarkdownView";

/* ==========================================================================
   Mode D-1: Meta Muse v15.1 Goals, Continuous Tracking & 7x24 Timers Split Route
   ========================================================================== */
interface GoalsRouteProps {
  schedules: ScheduleRecord[];
  trackingData: TrackingListResponse | null;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  onCreateSchedule: (payload: {
    name: string;
    prompt: string;
    delay_ms: number;
    interval_ms?: number;
    kind?: "schedule" | "follow_up";
  }) => Promise<void>;
  onTogglePause: (id: string, paused: boolean) => Promise<void>;
  onTriggerNow: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onCreateTracking: (payload: {
    kind: "tracking" | "goal";
    title: string;
    description?: string;
    criteria?: string;
    category?: TrackingItem["category"];
    parent_id?: string;
    check_type?: TrackingItem["check_type"];
    check_target?: string;
    notify_on?: TrackingItem["notify_on"];
  }) => Promise<void>;
  onUpdateTracking: (
    id: string,
    patch: Partial<{ title: string; status: TrackingItem["status"]; criteria: string }>,
  ) => Promise<void>;
  onDeleteTracking: (id: string) => Promise<void>;
  onCheckTrackerNow: (id: string) => Promise<void>;
  onOpenFile: (path: string, name: string) => void;
  onDiscussInChat: (prompt: string) => void;
}

const CATEGORY_LABELS: Record<string, string> = {
  productivity: "效率",
  career: "业务",
  finance: "财务",
  health: "健康",
  interests: "研究",
  custom: "自定义",
};

export const GoalsRoute: React.FC<GoalsRouteProps> = ({
  schedules,
  trackingData,
  maximized,
  onToggleMaximize,
  onClose,
  onCreateSchedule,
  onTogglePause,
  onTriggerNow,
  onDelete,
  onCreateTracking,
  onUpdateTracking,
  onDeleteTracking,
  onCheckTrackerNow,
  onOpenFile,
  onDiscussInChat,
}) => {
  const [creatingMode, setCreatingMode] = useState<"none" | "cron" | "tracking" | "goal">("none");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [prioritize, setPrioritize] = useState<"tracking" | "goals">("tracking");
  const [showSubtitles, setShowSubtitles] = useState(true);
  const [showCompleted, setShowCompleted] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);

  // Cron creation state
  const [name, setName] = useState("每日安全巡检");
  const [prompt, setPrompt] = useState("执行定时后台心跳巡检并写入 cron_runs.log");
  const [delaySec, setDelaySec] = useState("2");
  const [intervalSec, setIntervalSec] = useState("0");
  const [timerKind, setTimerKind] = useState<"schedule" | "follow_up">("schedule");

  // Tracker / Goal creation state
  const [itemTitle, setItemTitle] = useState("");
  const [itemCriteria, setItemCriteria] = useState("");
  const [itemCheckTarget, setItemCheckTarget] = useState("/home/agent/workspace/sales.json");
  const [itemCheckType, setItemCheckType] = useState<"file" | "command" | "url" | "prompt">("file");
  const [itemCategory, setItemCategory] = useState<TrackingItem["category"]>("productivity");
  const [subgoalParentId, setSubgoalParentId] = useState<string | null>(null);
  const [subgoalDraft, setSubgoalDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const trackers = trackingData?.tracking ?? [];
  const goals = trackingData?.goals ?? [];
  const completed = trackingData?.completed ?? [];
  const allItems = [...trackers, ...goals, ...completed];
  const selectedItem = selectedId ? allItems.find((i) => i.id === selectedId) ?? null : null;

  const recurringSchedules = schedules.filter((s) => s.kind !== "follow_up");
  const followUpTimers = schedules.filter((s) => s.kind === "follow_up");

  const handleCreateCron = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    setBusy(true);
    try {
      const delayMs = Math.max(500, Math.round(Number(delaySec || 2) * 1000));
      const intervalMs =
        timerKind === "follow_up"
          ? undefined
          : Number(intervalSec || 0) > 0
            ? Math.round(Number(intervalSec) * 1000)
            : undefined;
      await onCreateSchedule({
        name: name.trim(),
        prompt: prompt.trim(),
        delay_ms: delayMs,
        interval_ms: intervalMs,
        kind: timerKind,
      });
      setCreatingMode("none");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!itemTitle.trim()) return;
    setBusy(true);
    try {
      if (creatingMode === "tracking") {
        await onCreateTracking({
          kind: "tracking",
          title: itemTitle.trim(),
          criteria: itemCriteria.trim() || "持续监测目标变化（Quiet-by-Default）",
          check_type: itemCheckType,
          check_target: itemCheckTarget.trim(),
          notify_on: "change_only",
        });
      } else {
        await onCreateTracking({
          kind: "goal",
          title: itemTitle.trim(),
          description: itemCriteria.trim(),
          category: itemCategory,
        });
      }
      setItemTitle("");
      setItemCriteria("");
      setCreatingMode("none");
    } finally {
      setBusy(false);
    }
  };

  const handleCheck = async (id: string) => {
    setCheckingId(id);
    try {
      await onCheckTrackerNow(id);
    } finally {
      setCheckingId(null);
    }
  };

  // Inline Muse Tracker/Goal Detail View
  if (selectedItem) {
    return (
      <section className="browser-session-panel" data-testid="tracker-detail-view">
        <header className="split-panel-header">
          <div className="split-header-title-wrap">
            <button
              type="button"
              className="icon-btn-sm"
              data-testid="tracker-detail-back"
              onClick={() => setSelectedId(null)}
            >
              <IconArrowLeft size={16} />
            </button>
            <div style={{ minWidth: 0 }}>
              <div className="split-header-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className={`section-accent-dot ${selectedItem.kind === "tracking" ? "tracking" : "goal"}`} />
                <span>{selectedItem.title}</span>
              </div>
              <div className="split-header-sub">
                {selectedItem.kind === "tracking" ? "持续追踪 · Tracking" : "目标 · Goal"} · {selectedItem.id}
              </div>
            </div>
          </div>
          <div className="split-header-actions">
            {selectedItem.kind === "tracking" && (
              <button
                type="button"
                className="muse-btn sm primary"
                data-testid="tracker-detail-check-now"
                disabled={checkingId === selectedItem.id}
                onClick={() => void handleCheck(selectedItem.id)}
              >
                <IconRefresh size={12} />
                <span>{checkingId === selectedItem.id ? "检查中…" : "立即检查"}</span>
              </button>
            )}
            <button
              type="button"
              className="muse-btn sm subtle"
              onClick={() =>
                onDiscussInChat(
                  `请帮我结合记忆分析并推进${selectedItem.kind === "tracking" ? "追踪项" : "目标"}「${selectedItem.title}」`,
                )
              }
            >
              在对话中讨论
            </button>
            <button type="button" className="icon-btn-sm" onClick={onToggleMaximize}>
              {maximized ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
            </button>
            <button type="button" className="icon-btn-sm" onClick={onClose}>
              <IconClose size={15} />
            </button>
          </div>
        </header>

        <div className="split-panel-body">
          <div className="muse-card">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <strong style={{ fontSize: 14 }}>当前观测状态与标准</strong>
              <span
                className={`status-pill ${
                  selectedItem.status === "needs_attention"
                    ? "attention"
                    : selectedItem.status === "completed"
                      ? "neutral"
                      : "success"
                }`}
              >
                {selectedItem.status === "needs_attention"
                  ? "有新变化"
                  : selectedItem.status === "completed"
                    ? "已完成"
                    : selectedItem.last_disposition === "suppressed_no_change"
                      ? "已静默 · 无变化"
                      : "监控中"}
              </span>
            </div>
            {selectedItem.criteria && (
              <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>{selectedItem.criteria}</div>
            )}
            {selectedItem.description && (
              <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>{selectedItem.description}</div>
            )}
            <div className="metric-chips-grid">
              <div className="metric-chip">
                <span className="metric-chip-k">动态趋势 · Momentum</span>
                <span className="metric-chip-v" data-testid="tracker-detail-momentum">
                  {selectedItem.momentum || "监控中"}
                </span>
              </div>
              <div className="metric-chip">
                <span className="metric-chip-k">最近观测值</span>
                <span className="metric-chip-v" data-testid="tracker-detail-value">
                  {selectedItem.last_value || "等待首次检查"}
                </span>
              </div>
              <div className="metric-chip">
                <span className="metric-chip-k">Outbox 策略</span>
                <span className="metric-chip-v">
                  {selectedItem.notify_on === "change_only" ? "静默优先 · 仅变化通知" : selectedItem.notify_on}
                </span>
              </div>
              <div className="metric-chip">
                <span className="metric-chip-k">检查源</span>
                <span className="metric-chip-v">
                  {selectedItem.check_type ? `${selectedItem.check_type}: ${selectedItem.check_target || "workspace"}` : "手动/对话推进"}
                </span>
              </div>
            </div>
            {selectedItem.diff_summary && (
              <div style={{ fontSize: 12.5, padding: "8px 10px", borderRadius: 10, background: "var(--fill-secondary)" }}>
                最近变更摘要：{selectedItem.diff_summary}
              </div>
            )}
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="muse-btn sm subtle"
                onClick={() =>
                  void onUpdateTracking(selectedItem.id, {
                    status: selectedItem.status === "completed" ? "active" : "completed",
                  })
                }
              >
                <IconCheck size={12} /> {selectedItem.status === "completed" ? "重新激活" : "标记完成"}
              </button>
              <button
                type="button"
                className="muse-btn sm danger-ghost"
                onClick={async () => {
                  await onDeleteTracking(selectedItem.id);
                  setSelectedId(null);
                }}
              >
                <IconTrash size={12} /> 删除
              </button>
            </div>
          </div>

          {/* Associated Memory / Cron / Space Chips */}
          <div>
            <div className="panel-section-head">
              <span>关联资源 · Associated Memory & Spaces</span>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="muse-btn sm"
                onClick={() =>
                  onOpenFile(`/home/agent/memory/tracking/${selectedItem.id}.md`, `${selectedItem.id}.md`)
                }
              >
                <IconFile size={12} /> memory/tracking/{selectedItem.id}.md
              </button>
              {(selectedItem.linked_memory_paths ?? []).map((mp) => (
                <button
                  key={mp}
                  type="button"
                  className="muse-btn sm subtle"
                  onClick={() => onOpenFile(mp, mp.split("/").pop() || "MEMORY.md")}
                >
                  <IconFile size={12} /> {mp.split("/").pop()}
                </button>
              ))}
              {(selectedItem.linked_space_slugs ?? []).map((sp) => (
                <span key={sp} className="status-pill neutral">
                  Space: {sp}
                </span>
              ))}
            </div>
          </div>

          {/* Activity Timeline */}
          <div>
            <div className="panel-section-head">
              <span>观测与变更时间线 · Activity Timeline ({selectedItem.timeline.length})</span>
            </div>
            <div className="tracker-timeline-list" data-testid="tracker-detail-timeline">
              {selectedItem.timeline.map((ev) => (
                <div className={`tracker-timeline-node ${ev.kind}`} key={ev.id}>
                  <div style={{ fontWeight: 600, color: "var(--text-primary)" }}>{ev.summary}</div>
                  <div style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                    {new Date(ev.ts).toLocaleString()} {ev.disposition ? `· ${ev.disposition}` : ""}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    );
  }

  const renderTrackingSection = () => (
    <div data-testid="goals-tracking-section">
      <div className="panel-section-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
          <span className="section-accent-dot tracking" />
          <span>追踪中 · Tracking ({trackers.length})</span>
        </span>
        <button
          type="button"
          className="panel-link-btn"
          data-testid="goals-new-tracking-btn"
          onClick={() => setCreatingMode((m) => (m === "tracking" ? "none" : "tracking"))}
        >
          + 新建追踪
        </button>
      </div>
      {trackers.length === 0 ? (
        <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
          暂无持续追踪项。创建后将通过 Event Inbox 串行巡检，仅在检测到实质变化时经由 Outbox 通知你。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {trackers.map((t) => {
            const badge =
              t.status === "needs_attention"
                ? { cls: "attention", text: "有新变化" }
                : t.last_disposition === "suppressed_no_change"
                  ? { cls: "neutral", text: "已静默" }
                  : { cls: "success", text: "监控中" };
            return (
              <div
                className="tracker-row-card"
                key={t.id}
                data-testid={`tracker-row-${t.id}`}
                onClick={() => setSelectedId(t.id)}
              >
                <div className="tracker-row-top">
                  <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                    <button
                      type="button"
                      className="tracker-check-circle"
                      title="标记为已完成"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onUpdateTracking(t.id, { status: "completed" });
                      }}
                    />
                    <strong style={{ fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {t.title}
                    </strong>
                  </div>
                  <span className={`status-pill ${badge.cls}`}>{badge.text}</span>
                </div>
                {showSubtitles && (
                  <div style={{ fontSize: 12.5, color: "var(--text-secondary)", paddingLeft: 27 }}>
                    {t.momentum || t.criteria || "Quiet-by-Default 持续监控"}
                  </div>
                )}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingLeft: 27, gap: 6 }}>
                  <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                    {t.last_checked_at ? `最近检查：${new Date(t.last_checked_at).toLocaleTimeString()}` : "等待首次检查"}
                  </span>
                  <div style={{ display: "inline-flex", gap: 5 }} onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="muse-btn sm primary"
                      data-testid={`tracker-check-${t.id}`}
                      disabled={checkingId === t.id}
                      onClick={() => void handleCheck(t.id)}
                    >
                      {checkingId === t.id ? "检查中…" : "立即检查"}
                    </button>
                    <button
                      type="button"
                      className="muse-btn sm subtle"
                      onClick={() => onDiscussInChat(`请查看追踪项「${t.title}」的最新状态并给出建议`)}
                    >
                      讨论
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderGoalsSection = () => {
    const topGoals = goals.filter((g) => !g.parent_id);
    const childrenByParent = new Map<string, TrackingItem[]>();
    for (const g of goals) {
      if (g.parent_id) {
        const list = childrenByParent.get(g.parent_id) ?? [];
        list.push(g);
        childrenByParent.set(g.parent_id, list);
      }
    }
    return (
      <div data-testid="goals-user-section">
        <div className="panel-section-head">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <span className="section-accent-dot goal" />
            <span>目标 · Goals ({topGoals.length})</span>
          </span>
          <button
            type="button"
            className="panel-link-btn"
            data-testid="goals-new-goal-btn"
            onClick={() => setCreatingMode((m) => (m === "goal" ? "none" : "goal"))}
          >
            + 新建目标
          </button>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {topGoals.map((g) => {
            const subs = childrenByParent.get(g.id) ?? [];
            return (
              <div
                className="tracker-row-card"
                key={g.id}
                data-testid={`goal-row-${g.id}`}
                onClick={() => setSelectedId(g.id)}
              >
                <div className="tracker-row-top">
                  <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                    <button
                      type="button"
                      className="tracker-check-circle"
                      title="标记目标完成"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onUpdateTracking(g.id, { status: "completed" });
                      }}
                    />
                    <strong style={{ fontSize: 14 }}>{g.title}</strong>
                  </div>
                  <span className="status-pill neutral">
                    {CATEGORY_LABELS[g.category ?? "productivity"] ?? g.category}
                  </span>
                </div>
                {showSubtitles && g.description && (
                  <div style={{ fontSize: 12.5, color: "var(--text-secondary)", paddingLeft: 27 }}>{g.description}</div>
                )}
                {subs.length > 0 && (
                  <div style={{ paddingLeft: 27, display: "flex", flexDirection: "column", gap: 4 }}>
                    {subs.map((sg) => (
                      <div key={sg.id} style={{ fontSize: 12, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 6 }}>
                        <span>↳</span>
                        <span>{sg.title}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }} onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="muse-btn sm subtle"
                    onClick={() => setSubgoalParentId((cur) => (cur === g.id ? null : g.id))}
                  >
                    + 子目标
                  </button>
                  <button
                    type="button"
                    className="muse-btn sm"
                    onClick={() => onDiscussInChat(`请帮我推进目标「${g.title}」：${g.description || ""}`)}
                  >
                    在对话中讨论
                  </button>
                </div>
                {subgoalParentId === g.id && (
                  <div
                    style={{ display: "flex", gap: 6, paddingLeft: 27, marginTop: 4 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      className="muse-input"
                      style={{ height: 30 }}
                      placeholder="输入子目标名称…"
                      value={subgoalDraft}
                      onChange={(e) => setSubgoalDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="muse-btn sm primary"
                      onClick={async () => {
                        if (!subgoalDraft.trim()) return;
                        await onCreateTracking({
                          kind: "goal",
                          parent_id: g.id,
                          title: subgoalDraft.trim(),
                          category: g.category,
                        });
                        setSubgoalDraft("");
                        setSubgoalParentId(null);
                      }}
                    >
                      添加
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <section className="browser-session-panel" data-testid="route-goals">
      <header className="split-panel-header">
        <div className="split-header-title-wrap">
          <IconGoals size={20} />
          <div>
            <div className="split-header-title">目标与追踪</div>
            <div className="split-header-sub">
              持续追踪 · 层级目标 · Event Inbox 串行调度 & Quiet Outbox
            </div>
          </div>
        </div>
        <div className="split-header-actions" style={{ position: "relative" }}>
          <button
            type="button"
            className="muse-btn sm primary"
            data-testid="goals-new-cron-btn"
            onClick={() => setCreatingMode((m) => (m === "cron" ? "none" : "cron"))}
          >
            <IconPlus size={13} />
            <span>新建定时</span>
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="goals-options-menu-btn"
            onClick={() => setOptionsOpen((v) => !v)}
            title="视图选项"
          >
            <IconMore size={15} />
          </button>
          {optionsOpen && (
            <div className="side-chats-options-menu" style={{ top: 38, right: 64, width: 210 }}>
              <button
                type="button"
                className="popover-item"
                onClick={() => {
                  setPrioritize((p) => (p === "tracking" ? "goals" : "tracking"));
                  setOptionsOpen(false);
                }}
              >
                <span>优先显示：{prioritize === "tracking" ? "追踪中" : "目标"}</span>
              </button>
              <button
                type="button"
                className="popover-item"
                onClick={() => {
                  setShowSubtitles((v) => !v);
                  setOptionsOpen(false);
                }}
              >
                <span>显示副标题</span>
                {showSubtitles && <IconCheck size={13} />}
              </button>
              <button
                type="button"
                className="popover-item"
                onClick={() => {
                  setShowCompleted((v) => !v);
                  setOptionsOpen(false);
                }}
              >
                <span>查看已完成 ({completed.length})</span>
                {showCompleted && <IconCheck size={13} />}
              </button>
            </div>
          )}
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="hatch-panel-maximize"
            onClick={onToggleMaximize}
            title={maximized ? "恢复分屏" : "全屏展开"}
          >
            {maximized ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
          </button>
          <button type="button" className="icon-btn-sm" onClick={onClose} title="关闭">
            <IconClose size={15} />
          </button>
        </div>
      </header>

      <div className="split-panel-body">
        {creatingMode === "cron" && (
          <form className="muse-card" data-testid="goals-create-cron-form" onSubmit={(e) => void handleCreateCron(e)}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <strong style={{ fontSize: 14 }}>创建 7×24 定时任务 / 跟进提醒</strong>
              <select
                className="muse-input"
                style={{ width: 150, height: 30 }}
                value={timerKind}
                onChange={(e) => setTimerKind(e.target.value as "schedule" | "follow_up")}
              >
                <option value="schedule">周期任务 (schedule)</option>
                <option value="follow_up">跟进提醒 (follow_up)</option>
              </select>
            </div>
            <input
              className="muse-input"
              placeholder="任务名称（如：每日财报巡检）"
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="cron-name-input"
            />
            <textarea
              className="muse-textarea"
              placeholder="唤醒云电脑后执行的 Agent 指令…"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              data-testid="cron-prompt-input"
            />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                首次触发延迟（秒）
                <input
                  type="number"
                  min={1}
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={delaySec}
                  onChange={(e) => setDelaySec(e.target.value)}
                  data-testid="cron-delay-input"
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                循环间隔（秒，0 表示单次）
                <input
                  type="number"
                  min={0}
                  disabled={timerKind === "follow_up"}
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={intervalSec}
                  onChange={(e) => setIntervalSec(e.target.value)}
                />
              </label>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="muse-btn sm subtle" onClick={() => setCreatingMode("none")}>
                取消
              </button>
              <button
                type="submit"
                className="muse-btn sm primary"
                disabled={busy}
                data-testid="cron-submit-btn"
              >
                {busy ? "创建中…" : "确认创建"}
              </button>
            </div>
          </form>
        )}

        {(creatingMode === "tracking" || creatingMode === "goal") && (
          <form className="muse-card" data-testid="goals-create-item-form" onSubmit={(e) => void handleCreateItem(e)}>
            <strong style={{ fontSize: 14 }}>
              {creatingMode === "tracking" ? "新建持续追踪项 (Tracking)" : "新建长期目标 (Goal)"}
            </strong>
            <input
              className="muse-input"
              placeholder={creatingMode === "tracking" ? "追踪标题（如：生产部署配置漂移监测）" : "目标名称"}
              value={itemTitle}
              onChange={(e) => setItemTitle(e.target.value)}
              data-testid="tracking-title-input"
            />
            <input
              className="muse-input"
              placeholder={creatingMode === "tracking" ? "评估标准 / 变化判定条件" : "目标描述与交付里程碑"}
              value={itemCriteria}
              onChange={(e) => setItemCriteria(e.target.value)}
            />
            {creatingMode === "tracking" ? (
              <div style={{ display: "grid", gridTemplateColumns: "120px 1fr", gap: 8 }}>
                <select
                  className="muse-input"
                  value={itemCheckType}
                  onChange={(e) => setItemCheckType(e.target.value as "file" | "command" | "url" | "prompt")}
                >
                  <option value="file">文件监测</option>
                  <option value="command">命令观测</option>
                  <option value="url">URL 状态</option>
                  <option value="prompt">Agent 检查</option>
                </select>
                <input
                  className="muse-input"
                  placeholder="/home/agent/workspace/status.txt 或 shell 命令"
                  value={itemCheckTarget}
                  onChange={(e) => setItemCheckTarget(e.target.value)}
                  data-testid="tracking-target-input"
                />
              </div>
            ) : (
              <select
                className="muse-input"
                value={itemCategory}
                onChange={(e) => setItemCategory(e.target.value as TrackingItem["category"])}
              >
                <option value="productivity">效率 · Productivity</option>
                <option value="career">业务 · Career</option>
                <option value="finance">财务 · Finance</option>
                <option value="health">健康 · Health</option>
                <option value="interests">研究 · Interests</option>
              </select>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="muse-btn sm subtle" onClick={() => setCreatingMode("none")}>
                取消
              </button>
              <button type="submit" className="muse-btn sm primary" disabled={busy} data-testid="tracking-submit-btn">
                {busy ? "保存中…" : "确认创建"}
              </button>
            </div>
          </form>
        )}

        {/* Section 1 & 2 ordered by Muse `优先显示` option */}
        {prioritize === "tracking" ? (
          <>
            {renderTrackingSection()}
            {renderGoalsSection()}
          </>
        ) : (
          <>
            {renderGoalsSection()}
            {renderTrackingSection()}
          </>
        )}

        {/* Completed Archive */}
        {showCompleted && completed.length > 0 && (
          <div>
            <div className="panel-section-head">
              <span>已完成归档 · Completed ({completed.length})</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {completed.map((c) => (
                <div className="tracker-row-card" key={c.id} onClick={() => setSelectedId(c.id)}>
                  <div className="tracker-row-top">
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="tracker-check-circle done">
                        <IconCheck size={11} />
                      </span>
                      <span style={{ textDecoration: "line-through", color: "var(--text-secondary)", fontSize: 13 }}>
                        {c.title}
                      </span>
                    </div>
                    <span className="status-pill neutral">已完成</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Section 3: 7x24 Timers (Recurring schedule + One-shot follow_up) & Inbox/Outbox Telemetry */}
        <div>
          <div className="panel-section-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <span className="section-accent-dot timer" />
              <span>7×24 定时任务与跟进 · Timers ({schedules.length})</span>
            </span>
            {trackingData && (
              <span className="status-pill neutral" data-testid="inbox-outbox-telemetry">
                Inbox {trackingData.inbox_stats.done} 完成 · Outbox {trackingData.outbox_stats.dispatched} 通知 /{" "}
                {trackingData.outbox_stats.suppressed_no_change} 静默
              </span>
            )}
          </div>
          {schedules.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              尚未配置定时任务。点击右上角「+ 新建定时」即可注册独立于微虚拟机之外的 7×24 周期任务或一次性跟进提醒。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {[...recurringSchedules, ...followUpTimers].map((sc) => {
                const lastRun = sc.runs[sc.runs.length - 1];
                const isFollowUp = sc.kind === "follow_up";
                return (
                  <div className="muse-card" key={sc.id} data-testid={`goals-schedule-card-${sc.id}`}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <IconClock size={16} />
                        <strong style={{ fontSize: 14 }}>{sc.name}</strong>
                        <span className="status-pill neutral">
                          {isFollowUp ? "跟进提醒 · follow_up" : "周期任务 · schedule"}
                        </span>
                      </div>
                      <span className={`status-pill ${sc.enabled ? "working" : "neutral"}`}>
                        {sc.enabled ? "已启用" : "已暂停"}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>{sc.prompt}</div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                      <span style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
                        执行次数：{sc.runs.length}
                        {lastRun
                          ? ` · 最近状态：${lastRun.status}（唤醒前：${lastRun.woke_from_state}${lastRun.auto_suspended ? " · 已自动休眠" : ""}）`
                          : " · 等待触发"}
                      </span>
                      <div style={{ display: "inline-flex", gap: 6 }}>
                        <button
                          type="button"
                          className="muse-btn sm subtle"
                          onClick={() => void onTogglePause(sc.id, sc.enabled)}
                        >
                          {sc.enabled ? <IconPause size={11} /> : <IconPlay size={11} />}
                          {sc.enabled ? "暂停" : "恢复"}
                        </button>
                        <button
                          type="button"
                          className="muse-btn sm primary"
                          data-testid={`cron-run-now-${sc.id}`}
                          onClick={() => void onTriggerNow(sc.id)}
                        >
                          立即执行
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="删除任务"
                          onClick={() => void onDelete(sc.id)}
                        >
                          <IconTrash size={14} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

/* ==========================================================================
   Mode D-2: Library & Spaces Split Route
   ========================================================================== */
interface LibraryRouteProps {
  spaces: SpaceRecord[];
  workspaceFiles: DirEntry[];
  activeSpace: SpaceRecord | null;
  activeSpaceContent: string;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  onSelectSpace: (sp: SpaceRecord | null) => void;
  onCreateSpace: (name: string, content: string, format: "html" | "md") => Promise<void>;
  onSaveSpaceContent: (path: string, content: string) => Promise<void>;
  onOpenFile: (path: string, name: string) => void;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  spacePreviewUrl: (filename: string) => string;
}

export const LibraryRoute: React.FC<LibraryRouteProps> = ({
  spaces,
  workspaceFiles,
  activeSpace,
  activeSpaceContent,
  maximized,
  onToggleMaximize,
  onClose,
  onSelectSpace,
  onCreateSpace,
  onSaveSpaceContent,
  onOpenFile,
  onUploadFiles,
  spacePreviewUrl,
}) => {
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [spaceName, setSpaceName] = useState("q4-okr-board");
  const [spaceFormat, setSpaceFormat] = useState<"html" | "md">("md");
  const [spaceBody, setSpaceBody] = useState("# Q4 企业 OKR 协同空间\n\n- 硬件级 MicroVM 沙箱隔离达标\n- 7×24 零内存挂起与自动唤醒稳定运行\n- 零明文凭证与实时审批流全覆盖");
  const [editingSpace, setEditingSpace] = useState(false);
  const [spaceEditDraft, setSpaceEditDraft] = useState(activeSpaceContent);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const q = query.trim().toLowerCase();
  const filteredSpaces = spaces.filter((s) => !q || s.name.toLowerCase().includes(q) || s.filename.toLowerCase().includes(q));
  const filteredFiles = workspaceFiles.filter((f) => !f.is_dir && (!q || f.name.toLowerCase().includes(q)));
  const docFiles = filteredFiles.filter((f) => /\.(md|txt|json|csv|html)$/i.test(f.name));

  // Inline Space Viewer when a Space is selected
  if (activeSpace) {
    const isHtml = activeSpace.format === "html" || /\.html?$/i.test(activeSpace.filename);
    return (
      <section className="browser-session-panel" data-testid="route-space-viewer">
        <header className="split-panel-header">
          <div className="split-header-title-wrap">
            <button
              type="button"
              className="icon-btn-sm"
              data-testid="space-viewer-back"
              onClick={() => {
                setEditingSpace(false);
                onSelectSpace(null);
              }}
            >
              <IconArrowLeft size={16} />
            </button>
            <div>
              <div className="split-header-title" data-testid="space-viewer-title">
                {activeSpace.name}
              </div>
              <div className="split-header-sub">持久化 Space · {activeSpace.path}</div>
            </div>
          </div>
          <div className="split-header-actions">
            <button
              type="button"
              className={`muse-btn sm ${editingSpace ? "primary" : "subtle"}`}
              data-testid="space-viewer-toggle-edit"
              onClick={() => {
                if (!editingSpace) {
                  setSpaceEditDraft(activeSpaceContent);
                }
                setEditingSpace((v) => !v);
              }}
            >
              {editingSpace ? "预览" : "编辑"}
            </button>
            {editingSpace && (
              <button
                type="button"
                className="muse-btn sm primary"
                onClick={async () => {
                  await onSaveSpaceContent(activeSpace.path, spaceEditDraft);
                  setEditingSpace(false);
                }}
              >
                保存
              </button>
            )}
            <button
              type="button"
              className="icon-btn-sm"
              data-testid="hatch-panel-maximize"
              onClick={onToggleMaximize}
            >
              {maximized ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
            </button>
            <button type="button" className="icon-btn-sm" onClick={onClose}>
              <IconClose size={15} />
            </button>
          </div>
        </header>

        <div className="split-panel-body">
          {editingSpace ? (
            <textarea
              className="file-source-editor"
              value={spaceEditDraft}
              onChange={(e) => setSpaceEditDraft(e.target.value)}
            />
          ) : isHtml ? (
            <iframe
              src={spacePreviewUrl(activeSpace.filename)}
              title={activeSpace.name}
              className="space-preview-iframe"
              sandbox="allow-same-origin allow-scripts"
            />
          ) : (
            <div className="muse-card" style={{ padding: 20 }}>
              <MarkdownView text={activeSpaceContent} />
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="browser-session-panel" data-testid="route-library">
      <header className="split-panel-header">
        <div className="split-header-title-wrap">
          <IconLibrary size={20} />
          <div>
            <div className="split-header-title">资料库</div>
            <div className="split-header-sub">持久化 Space 空间、产物与安全沙箱工作区文件</div>
          </div>
        </div>
        <div className="split-header-actions">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            data-testid="library-file-input"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                void onUploadFiles(e.target.files);
                e.target.value = "";
              }
            }}
          />
          <button
            type="button"
            className="muse-btn sm primary"
            data-testid="library-upload-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            <IconUpload size={13} />
            <span>上传文件</span>
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="hatch-panel-maximize"
            onClick={onToggleMaximize}
          >
            {maximized ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
          </button>
          <button type="button" className="icon-btn-sm" onClick={onClose}>
            <IconClose size={15} />
          </button>
        </div>
      </header>

      <div className="split-panel-body">
        {/* Search & Grid/List toggle */}
        <div className="library-toolbar">
          <div className="side-chats-search-box" style={{ flex: 1, height: 36, background: "var(--fill-primary)", border: "1px solid var(--fill-divider)" }}>
            <IconSearch size={14} />
            <input
              className="side-chats-search-input"
              placeholder="搜索文件与空间..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              data-testid="library-search-input"
            />
          </div>
          <button
            type="button"
            className={`icon-btn-sm ${viewMode === "grid" ? "active" : ""}`}
            onClick={() => setViewMode("grid")}
            title="网格视图"
          >
            <IconGrid size={15} />
          </button>
          <button
            type="button"
            className={`icon-btn-sm ${viewMode === "list" ? "active" : ""}`}
            onClick={() => setViewMode("list")}
            title="列表视图"
          >
            <IconList size={15} />
          </button>
        </div>

        {/* Spaces Section */}
        <div>
          <div className="panel-section-head">
            <span>空间 · Spaces ({filteredSpaces.length})</span>
            <button
              type="button"
              className="panel-link-btn"
              data-testid="library-new-space-btn"
              onClick={() => setCreatingSpace((v) => !v)}
            >
              + 新建空间
            </button>
          </div>

          {creatingSpace && (
            <div className="muse-card" style={{ marginBottom: 10 }} data-testid="library-create-space-form">
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="muse-input"
                  placeholder="空间名称（如 q4-okr-board）"
                  value={spaceName}
                  onChange={(e) => setSpaceName(e.target.value)}
                  data-testid="new-space-name-input"
                />
                <select
                  className="muse-input"
                  style={{ width: 130 }}
                  value={spaceFormat}
                  onChange={(e) => setSpaceFormat(e.target.value as "html" | "md")}
                >
                  <option value="md">Markdown</option>
                  <option value="html">HTML 看板</option>
                </select>
              </div>
              <textarea
                className="muse-textarea"
                value={spaceBody}
                onChange={(e) => setSpaceBody(e.target.value)}
                data-testid="new-space-content-input"
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button type="button" className="muse-btn sm subtle" onClick={() => setCreatingSpace(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="muse-btn sm primary"
                  data-testid="new-space-submit-btn"
                  onClick={async () => {
                    if (!spaceName.trim()) return;
                    await onCreateSpace(spaceName.trim(), spaceBody, spaceFormat);
                    setCreatingSpace(false);
                  }}
                >
                  创建并打开
                </button>
              </div>
            </div>
          )}

          {filteredSpaces.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              暂无 Space 空间，点击右上角「+ 新建空间」或让助理生成交互式看板。
            </div>
          ) : (
            <div className={viewMode === "grid" ? "library-grid" : "library-list"}>
              {filteredSpaces.map((sp) => (
                <div
                  key={sp.id}
                  className={viewMode === "grid" ? "library-card" : "library-list-row"}
                  data-testid={`library-space-${sp.name}`}
                  onClick={() => onSelectSpace(sp)}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <div className="space-prop-monogram" style={{ width: 36, height: 36, fontSize: 13, borderRadius: 10 }}>
                      <IconSpace size={17} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>{sp.name}</div>
                      <div style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                        {sp.format.toUpperCase()} · {sp.size} B
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Artifacts & Documents */}
        <div>
          <div className="panel-section-head">
            <span>产物与文档 · Artifacts & Documents ({docFiles.length})</span>
          </div>
          {docFiles.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              暂无文档产物。
            </div>
          ) : (
            <div className={viewMode === "grid" ? "library-grid" : "library-list"}>
              {docFiles.map((f) => (
                <div
                  key={`doc-${f.name}`}
                  className={viewMode === "grid" ? "library-card" : "library-list-row"}
                  onClick={() => onOpenFile(`/home/agent/workspace/${f.name}`, f.name)}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <IconFile size={16} />
                    <span style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {f.name}
                    </span>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>{f.size} B</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* All Workspace Files */}
        <div>
          <div className="panel-section-head">
            <span>沙箱全部文件 · /home/agent/workspace ({filteredFiles.length})</span>
          </div>
          {filteredFiles.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              工作区为空。
            </div>
          ) : (
            <div className="library-list" data-testid="library-all-files-list">
              {filteredFiles.map((f) => (
                <div
                  key={f.name}
                  className="library-list-row"
                  data-testid={`library-file-${f.name}`}
                  onClick={() => onOpenFile(`/home/agent/workspace/${f.name}`, f.name)}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <IconFile size={15} />
                    <span style={{ fontSize: 13, fontWeight: 500 }}>{f.name}</span>
                  </div>
                  <span style={{ fontSize: 12, color: "var(--text-tertiary)" }}>{f.size} B</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

/* ==========================================================================
   Mode D-3: Connections & Zero-Plaintext Credential Vault Split Route
   ========================================================================== */
interface ConnectionsRouteProps {
  connectors: ConnectorBinding[];
  allowRules: AllowRule[];
  auditEvents: AuditEventRecord[];
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  onUpdatePolicy: (tokenId: string, policy: "ALLOW" | "ESCALATE" | "DENY") => Promise<void>;
  onTestEgress: (connector: ConnectorBinding) => Promise<void>;
}

function deriveConnectorPolicy(c: ConnectorBinding): "ALLOW" | "ESCALATE" | "DENY" {
  if (c.allowed_methods?.includes("__NONE__")) return "DENY";
  if ((c.require_approval_methods ?? []).length > 0) return "ESCALATE";
  return "ALLOW";
}

export const ConnectionsRoute: React.FC<ConnectionsRouteProps> = ({
  connectors,
  allowRules,
  auditEvents,
  maximized,
  onToggleMaximize,
  onClose,
  onUpdatePolicy,
  onTestEgress,
}) => {
  return (
    <section className="browser-session-panel" data-testid="route-connections">
      <header className="split-panel-header">
        <div className="split-header-title-wrap">
          <IconConnections size={20} />
          <div>
            <div className="split-header-title">连接器与凭证保险库</div>
            <div className="split-header-sub">零明文替代凭证 · Sentinel 宿主机代理策略控制</div>
          </div>
        </div>
        <div className="split-header-actions">
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="hatch-panel-maximize"
            onClick={onToggleMaximize}
          >
            {maximized ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
          </button>
          <button type="button" className="icon-btn-sm" onClick={onClose}>
            <IconClose size={15} />
          </button>
        </div>
      </header>

      <div className="split-panel-body">
        <div>
          <div className="panel-section-head">
            <span>已绑定替代连接器 ({connectors.length})</span>
            <span className="status-pill success">Surrogate Active · Zero Plaintext</span>
          </div>

          {connectors.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              当前暂无已签发的替代连接器绑定。真实密钥始终加密保存在宿主机保险库，绝不进入微虚拟机内存或磁盘。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {connectors.map((c) => {
                const policy = deriveConnectorPolicy(c);
                return (
                  <div className="muse-card" key={c.token_id} data-testid={`connector-card-${c.token_id}`}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <div>
                        <div style={{ fontSize: 14, fontWeight: 600 }}>
                          {c.allowed_hosts.join(", ") || "Enterprise Service"}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-tertiary)", fontFamily: "monospace" }}>
                          {c.token_id} · Surrogate Active · Zero Plaintext
                        </div>
                      </div>
                      <span className={`status-pill ${policy === "ALLOW" ? "success" : policy === "DENY" ? "error" : "attention"}`}>
                        {policy}
                      </span>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "inline-flex", gap: 4 }}>
                        {(["ALLOW", "ESCALATE", "DENY"] as const).map((p) => (
                          <button
                            key={p}
                            type="button"
                            className={`muse-btn sm ${policy === p ? "primary" : "subtle"}`}
                            data-testid={`connector-policy-${c.token_id}-${p}`}
                            onClick={() => void onUpdatePolicy(c.token_id, p)}
                          >
                            {p}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="muse-btn sm"
                        data-testid={`connector-test-${c.token_id}`}
                        onClick={() => void onTestEgress(c)}
                      >
                        测试出网策略
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {allowRules.length > 0 && (
          <div>
            <div className="panel-section-head">
              <span>已生效的「始终允许」规则 ({allowRules.length})</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {allowRules.map((r) => (
                <div className="muse-card" key={r.key} style={{ padding: "8px 12px", flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: 13, fontFamily: "monospace" }}>
                    {r.scope === "connector" ? `连接器 ${r.token_id}` : `域名 ${r.host}`}
                  </span>
                  <span className="status-pill success">自动放行</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="panel-section-head">
            <span>最近出网审计日志 ({auditEvents.length})</span>
          </div>
          {auditEvents.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              暂无出网审计记录。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {[...auditEvents].reverse().slice(0, 12).map((ev, i) => (
                <div
                  key={`${ev.timestamp}-${i}`}
                  className="muse-card"
                  style={{ padding: "8px 11px", flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, fontFamily: "monospace" }}>
                      {ev.method} {ev.host}{ev.path}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-tertiary)" }}>{ev.reason}</div>
                  </div>
                  <span className={`status-pill ${ev.decision.includes("DENY") || ev.decision.includes("DENIED") ? "error" : "success"}`}>
                    {ev.decision}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
