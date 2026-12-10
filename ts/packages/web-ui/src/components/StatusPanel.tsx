import React, { useMemo, useState } from "react";
import type {
  ActivityRunWithSubagents,
  ApprovalRecord,
  AvatarStatusState,
  BrowserState,
  BrowserTaskInfo,
  DreamDiaryEntry,
  MemoryOverviewResponse,
  PoolStats,
  SandboxInfo,
  ScheduleRecord,
} from "../apiClient";
import {
  AgentOrbAvatar,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEdit,
  IconFile,
  IconGlobe,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconRollback,
  IconSearch,
  IconShieldAlert,
  IconSparkles,
  IconStop,
} from "../icons";

export type StatusPanelTab = "activity" | "approvals" | "computer" | "identity";

interface StatusPanelProps {
  activeTab: StatusPanelTab;
  onTabChange: (tab: StatusPanelTab) => void;
  onClose: () => void;
  vmInfo: SandboxInfo | undefined;
  poolStats: PoolStats | null;
  vmBusy: boolean;
  browserState: BrowserState | null;
  browserTasks: BrowserTaskInfo[];
  schedules: ScheduleRecord[];
  pendingApprovals: ApprovalRecord[];
  approvalHistory: ApprovalRecord[];
  activities: ActivityRunWithSubagents[];
  avatarStatus: AvatarStatusState | null;
  activityFeed: Array<{ id: string; source: string; title: string; status: string; time: string; detail?: string }>;
  memoryOverview: MemoryOverviewResponse | null;
  dreams: DreamDiaryEntry[];
  dreamBusy: boolean;
  onVmAction: (action: "start" | "suspend" | "resume") => Promise<void>;
  onOpenBrowserPanel: () => void;
  onStartNewBrowser: () => Promise<void>;
  onOpenAllGoals: () => void;
  onOpenFile: (path: string, name: string) => void;
  onOpenActivityModal: (activityId: string) => void;
  onStopWorker: (workerId: string) => Promise<void>;
  onTriggerDream: () => Promise<void>;
  onRollbackDream: (dreamId: string) => Promise<void>;
  onToggleSchedulePause: (id: string, paused: boolean) => Promise<void>;
  onTriggerSchedule: (id: string) => Promise<void>;
  onDecideApproval: (
    id: string,
    decision: "allow_once" | "allow_always" | "deny",
    scope?: "destination_domain" | "connector",
  ) => Promise<void>;
}

function formatMuseDate(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return "01.01.26";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  return `${mm}.${dd}.${yy}`;
}

function formatBytesMiB(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function timeAgo(iso?: string): string {
  if (!iso) return "刚刚";
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return `${secs}s 前`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m 前`;
  return `${Math.floor(mins / 60)}h 前`;
}

function formatDayGroupLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "今天";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}月${dd}日`;
}

function formatClock(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export const StatusPanel: React.FC<StatusPanelProps> = ({
  activeTab,
  onTabChange,
  onClose,
  vmInfo,
  poolStats,
  vmBusy,
  browserState,
  browserTasks,
  schedules,
  pendingApprovals,
  approvalHistory,
  activities,
  avatarStatus,
  activityFeed,
  memoryOverview,
  dreams,
  dreamBusy,
  onVmAction,
  onOpenBrowserPanel,
  onStartNewBrowser,
  onOpenAllGoals,
  onOpenFile,
  onOpenActivityModal,
  onStopWorker,
  onTriggerDream,
  onRollbackDream,
  onToggleSchedulePause,
  onTriggerSchedule,
  onDecideApproval,
}) => {
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(null);
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [expandedDreamId, setExpandedDreamId] = useState<string | null>(null);
  const [alwaysMenuId, setAlwaysMenuId] = useState<string | null>(null);
  const [collapsedDays, setCollapsedDays] = useState<Record<string, boolean>>({});

  const vmState = (vmInfo?.state ?? "COLD").toUpperCase();
  const isRunning = vmState === "RUNNING";
  const isSuspended = vmState === "SUSPENDED_WARM";
  const isTakeover = browserState?.mode === "HUMAN_TAKEOVER";
  const runningActivity = useMemo(() => activities.find((a) => a.status === "running") ?? null, [activities]);
  const isWorkerActive = avatarStatus?.state === "working" || Boolean(runningActivity);

  const groupedActivities = useMemo(() => {
    const groups: Array<{ label: string; items: ActivityRunWithSubagents[] }> = [];
    const byLabel = new Map<string, ActivityRunWithSubagents[]>();
    for (const act of activities) {
      const lbl = formatDayGroupLabel(act.created_at);
      let arr = byLabel.get(lbl);
      if (!arr) {
        arr = [];
        byLabel.set(lbl, arr);
        groups.push({ label: lbl, items: arr });
      }
      arr.push(act);
    }
    return groups;
  }, [activities]);

  const orbStatus: "idle" | "working" | "attention" | "suspended" =
    pendingApprovals.length > 0 || isTakeover
      ? "attention"
      : isWorkerActive
        ? "working"
        : isSuspended
          ? "suspended"
          : isRunning
            ? "idle"
            : "idle";

  const driverBadge = (poolStats?.driver ?? "").toLowerCase().includes("firecracker")
    ? "AWS Firecracker"
    : "Apple VZ (Local) · Firecracker Ready";

  return (
    <aside className="hatch-status-panel" data-testid="hatch-status-panel">
      <button
        type="button"
        className="status-panel-close-btn"
        data-testid="hatch-status-panel-close"
        onClick={onClose}
        title="关闭状态面板"
      >
        <IconClose size={15} />
      </button>

      {/* Top centered Agent Avatar + Name + Dynamic Live Status (156px) */}
      <div className="status-panel-hero">
        <AgentOrbAvatar size={58} status={orbStatus} />
        <div className="status-hero-name">Enterprise PA</div>
        <div
          className={`status-hero-sub ${isWorkerActive ? "is-working" : ""}`}
          data-testid="status-hero-live-status"
        >
          {pendingApprovals.length > 0 ? (
            `${pendingApprovals.length} 项出网审批待处理`
          ) : isTakeover ? (
            "浏览器等待你接管"
          ) : isWorkerActive ? (
            <span className="status-hero-live-pill">
              <IconSearch size={12} />
              <span>{avatarStatus?.subtitle || runningActivity?.subtitle || avatarStatus?.label || "后台子智能体运行中"}</span>
            </span>
          ) : isRunning ? (
            "● 已连接 · 专属安全云电脑运行中"
          ) : isSuspended ? (
            "● 已连接 · 云电脑挂起 (0 RAM)"
          ) : (
            "● 已连接 · 专属云电脑就绪"
          )}
        </div>
      </div>

      {/* Segmented Tab Bar: Activity | Approvals | Computer */}
      <div className="segmented-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "activity"}
          className={`segmented-tab-btn ${activeTab === "activity" ? "active" : ""}`}
          data-testid="status-tab-activity"
          onClick={() => onTabChange("activity")}
        >
          活动
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "approvals"}
          className={`segmented-tab-btn ${activeTab === "approvals" ? "active" : ""}`}
          data-testid="status-tab-approvals"
          onClick={() => onTabChange("approvals")}
        >
          <span>审批</span>
          {pendingApprovals.length > 0 && <span className="tab-count-pill">{pendingApprovals.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "computer"}
          className={`segmented-tab-btn ${activeTab === "computer" ? "active" : ""}`}
          data-testid="status-tab-computer"
          onClick={() => onTabChange("computer")}
        >
          云电脑
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "identity"}
          className={`segmented-tab-btn ${activeTab === "identity" ? "active" : ""}`}
          data-testid="status-tab-identity"
          onClick={() => onTabChange("identity")}
        >
          身份与记忆
        </button>
      </div>

      {/* Scrollable Tab Content */}
      <div className="status-panel-scroll">
        {activeTab === "activity" && (
          <>
            <div>
              <div className="panel-section-head">
                <span>即将执行 · Scheduled tasks</span>
                <button
                  type="button"
                  className="panel-link-btn"
                  data-testid="status-see-all-schedules"
                  onClick={onOpenAllGoals}
                >
                  查看全部定时任务
                </button>
              </div>
              {schedules.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  暂无定时自动化任务，前往「目标与定时」可创建 7×24 后台自动唤醒任务。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {schedules.slice(0, 4).map((sc) => (
                    <div className="muse-card" key={sc.id} data-testid={`status-schedule-${sc.id}`}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <strong style={{ fontSize: 13 }}>{sc.name}</strong>
                        <span className={`status-pill ${sc.enabled ? "working" : "neutral"}`}>
                          {sc.enabled ? "运行中" : "已暂停"}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        {sc.prompt.slice(0, 68)}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                          已执行 {sc.runs.length} 次
                        </span>
                        <div style={{ display: "inline-flex", gap: 6 }}>
                          <button
                            type="button"
                            className="muse-btn sm subtle"
                            onClick={() => void onToggleSchedulePause(sc.id, sc.enabled)}
                          >
                            {sc.enabled ? <IconPause size={11} /> : <IconPlay size={11} />}
                            {sc.enabled ? "暂停" : "恢复"}
                          </button>
                          <button
                            type="button"
                            className="muse-btn sm"
                            onClick={() => void onTriggerSchedule(sc.id)}
                          >
                            立即运行
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="panel-section-head">
                <span>活动记录 · Activity</span>
                {activities.length > 0 && (
                  <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                    点击查看子智能体详情
                  </span>
                )}
              </div>

              {groupedActivities.length > 0 && (
                <div className="activity-day-list" data-testid="status-activities-list">
                  {groupedActivities.map((grp) => {
                    const isCollapsed = Boolean(collapsedDays[grp.label]);
                    return (
                      <div key={grp.label} className="activity-day-group" data-testid={`activity-day-group-${grp.label}`}>
                        <button
                          type="button"
                          className="activity-day-header"
                          onClick={() =>
                            setCollapsedDays((prev) => ({ ...prev, [grp.label]: !prev[grp.label] }))
                          }
                        >
                          {isCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                          <span>{grp.label}</span>
                          <span className="activity-day-count">{grp.items.length}</span>
                        </button>
                        {!isCollapsed && (
                          <div className="activity-day-rows">
                            {grp.items.map((act) => {
                              const runningWorker = act.subagents.find((w) => w.status === "running");
                              return (
                                <div
                                  key={act.id}
                                  className={`activity-run-row status-${act.status}`}
                                  data-testid={`activity-row-${act.id}`}
                                  data-activity-status={act.status}
                                  role="button"
                                  tabIndex={0}
                                  onClick={() => onOpenActivityModal(act.id)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      onOpenActivityModal(act.id);
                                    }
                                  }}
                                >
                                  <span className={`activity-row-icon ${act.status}`}>
                                    {act.status === "running" ? (
                                      <span className="activity-spinner-dot" />
                                    ) : act.status === "completed" ? (
                                      <IconCheck size={12} />
                                    ) : act.status === "stopped" ? (
                                      <IconStop size={10} />
                                    ) : (
                                      <IconShieldAlert size={12} />
                                    )}
                                  </span>
                                  <div className="activity-row-main">
                                    <div className="activity-row-top">
                                      <span className="activity-row-title">{act.title}</span>
                                      <span className="activity-row-time">{formatClock(act.updated_at)}</span>
                                    </div>
                                    <div className="activity-row-sub">
                                      {act.status === "running"
                                        ? `进行中 · ${act.subtitle}`
                                        : act.status === "completed"
                                          ? act.subtitle || "已完成"
                                          : act.status === "stopped"
                                            ? "已停止"
                                            : act.subtitle || "执行失败"}
                                    </div>
                                  </div>
                                  {act.status === "running" && runningWorker && (
                                    <button
                                      type="button"
                                      className="activity-row-stop-btn"
                                      aria-label="停止任务"
                                      title="停止任务"
                                      data-testid={`activity-stop-btn-${act.id}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void onStopWorker(runningWorker.id);
                                      }}
                                    >
                                      <IconStop size={11} />
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {groupedActivities.length === 0 && activityFeed.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  对话执行、后台子智能体调研、定时巡检与浏览器任务记录将实时汇总在此。
                </div>
              ) : activityFeed.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: groupedActivities.length > 0 ? 10 : 0 }}>
                  {activityFeed.slice(0, 8).map((item) => {
                    const isExp = expandedActivityId === item.id;
                    return (
                      <div
                        key={item.id}
                        className="muse-card"
                        style={{ padding: "9px 11px", cursor: "pointer" }}
                        onClick={() => setExpandedActivityId(isExp ? null : item.id)}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>{item.title}</span>
                          <span className={`status-pill ${item.status === "SUCCEEDED" || item.status === "OK" ? "success" : item.status === "FAILED" ? "error" : "working"}`}>
                            {item.source}
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-tertiary)" }}>{item.time}</div>
                        {isExp && item.detail && (
                          <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 4, whiteSpace: "pre-wrap" }}>
                            {item.detail}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </>
        )}

        {activeTab === "approvals" && (
          <>
            <div>
              <div className="panel-section-head">
                <span>待你审核 · Needs review ({pendingApprovals.length})</span>
              </div>
              {pendingApprovals.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  当前无待审批出网请求。所有凭证均由 Sentinel 代理零明文代换。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {pendingApprovals.map((apr) => (
                    <div className="muse-card" key={apr.id} data-testid={`status-pending-approval-${apr.id}`}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <div className="approval-icon-badge" style={{ width: 28, height: 28 }}>
                          <IconShieldAlert size={14} />
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 600 }}>
                            {apr.method} {apr.host}
                          </div>
                          <div style={{ fontSize: 11, color: "var(--text-secondary)", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {apr.url}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", position: "relative" }}>
                        <button
                          type="button"
                          className="muse-btn sm danger-ghost"
                          onClick={() => void onDecideApproval(apr.id, "deny")}
                        >
                          拒绝
                        </button>
                        <button
                          type="button"
                          className="muse-btn sm"
                          onClick={() => void onDecideApproval(apr.id, "allow_once")}
                        >
                          仅允许本次
                        </button>
                        <button
                          type="button"
                          className="muse-btn sm primary"
                          onClick={() => setAlwaysMenuId((cur) => (cur === apr.id ? null : apr.id))}
                        >
                          始终允许 <IconChevronDown size={11} />
                        </button>
                        {alwaysMenuId === apr.id && (
                          <div className="always-allow-dropdown" style={{ bottom: "calc(100% + 4px)", right: 0 }}>
                            <button
                              type="button"
                              className="popover-item"
                              onClick={() => {
                                setAlwaysMenuId(null);
                                void onDecideApproval(apr.id, "allow_always", "destination_domain");
                              }}
                            >
                              <span className="popover-item-left">
                                <IconCheck size={13} /> 始终允许此域名
                              </span>
                            </button>
                            <button
                              type="button"
                              className="popover-item"
                              onClick={() => {
                                setAlwaysMenuId(null);
                                void onDecideApproval(apr.id, "allow_always", "connector");
                              }}
                            >
                              <span className="popover-item-left">
                                <IconCheck size={13} /> 始终允许此连接器
                              </span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="panel-section-head">
                <span>审批历史 · Approvals history ({approvalHistory.length})</span>
              </div>
              {approvalHistory.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  尚无历史审批记录。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }} data-testid="status-approvals-history">
                  {approvalHistory.map((apr) => {
                    const open = expandedApprovalId === apr.id;
                    const outcomeLabel =
                      apr.status === "APPROVED"
                        ? apr.decision_mode === "allow_always"
                          ? "始终允许"
                          : "已允许"
                        : "已拒绝";
                    return (
                      <div
                        key={apr.id}
                        className="muse-card"
                        style={{ padding: "9px 11px", cursor: "pointer" }}
                        data-testid={`status-history-approval-${apr.id}`}
                        onClick={() => setExpandedApprovalId(open ? null : apr.id)}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>
                            {apr.method} {apr.host}
                          </span>
                          <span className={`status-pill ${apr.status === "APPROVED" ? "success" : "error"}`}>
                            {outcomeLabel} · {timeAgo(apr.decided_at || apr.created_at)}
                          </span>
                        </div>
                        {open && (
                          <div className="approval-payload-box" style={{ marginTop: 6 }}>
                            <span>
                              {apr.url} · token={apr.token_id}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === "computer" && (
          <>
            {/* Visual Cloud Computer Desktop Preview Card */}
            <div className="computer-desktop-card" data-testid="computer-desktop-card">
              <div className={`computer-preview-stage ${isSuspended ? "suspended" : ""}`}>
                <div className="desktop-preview-top">
                  <span
                    className={`status-pill ${isRunning ? "success" : isSuspended ? "neutral" : "working"}`}
                    style={{ background: "rgba(0,0,0,0.42)", color: "#ffffff" }}
                    data-testid="computer-vm-state-badge"
                  >
                    {isRunning ? "Running · 运行中" : isSuspended ? "Suspended · 0 RAM" : vmState}
                  </span>
                  <span style={{ fontSize: 11, opacity: 0.85 }}>{driverBadge}</span>
                </div>

                <div className="desktop-mini-window">
                  <div className="desktop-mini-dots">
                    <span />
                    <span />
                    <span />
                  </div>
                  <div className="desktop-mini-term">
                    {isSuspended
                      ? "$ vm suspended — state saved to snapshot (0 host RAM)"
                      : "$ agent@enterprise-vm:~/workspace# sandbox ready"}
                  </div>
                </div>

                {/* Muse iconic floating translucent pill 'Open browser' at bottom-right */}
                <button
                  type="button"
                  className="open-browser-floating-pill"
                  data-testid="computer-open-browser-pill"
                  onClick={onOpenBrowserPanel}
                >
                  <IconGlobe size={13} />
                  <span>打开浏览器</span>
                </button>
              </div>

              <div className="computer-card-body">
                <div className="metric-chips-grid">
                  <div className="metric-chip">
                    <span className="metric-chip-k">宿主机内存 RSS</span>
                    <span className="metric-chip-v" data-testid="computer-vm-rss">
                      {isSuspended ? "0 MB" : formatBytesMiB(vmInfo?.host_rss_bytes)}
                    </span>
                  </div>
                  <div className="metric-chip">
                    <span className="metric-chip-k">微虚拟机 PID</span>
                    <span className="metric-chip-v">{vmInfo?.host_pid || "—"}</span>
                  </div>
                  <div className="metric-chip">
                    <span className="metric-chip-k">毫秒唤醒耗时</span>
                    <span className="metric-chip-v">
                      {vmInfo?.resume_duration_ms ? `${vmInfo.resume_duration_ms}ms` : `${vmInfo?.boot_duration_ms ?? 0}ms`}
                    </span>
                  </div>
                  <div className="metric-chip">
                    <span className="metric-chip-k">算力规格</span>
                    <span className="metric-chip-v">
                      {vmInfo?.vcpus ?? 2} vCPU · {vmInfo?.memory_mib ?? 1024} MiB
                    </span>
                  </div>
                </div>

                <div style={{ display: "flex", gap: 6 }}>
                  {isRunning ? (
                    <button
                      type="button"
                      className="muse-btn subtle"
                      style={{ flex: 1 }}
                      disabled={vmBusy}
                      data-testid="computer-vm-suspend-btn"
                      onClick={() => void onVmAction("suspend")}
                    >
                      挂起回收 (0 RAM)
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="muse-btn primary"
                      style={{ flex: 1 }}
                      disabled={vmBusy}
                      data-testid="computer-vm-wake-btn"
                      onClick={() => void onVmAction(isSuspended ? "resume" : "start")}
                    >
                      {isSuspended ? "毫秒唤醒" : "启动云电脑"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="muse-btn"
                    disabled={vmBusy}
                    title="重启/刷新云电脑"
                    onClick={() => void onVmAction(isSuspended ? "resume" : "start")}
                  >
                    <IconRefresh size={14} />
                  </button>
                </div>
              </div>
            </div>

            {/* Browser Tasks List */}
            <div>
              <div className="panel-section-head">
                <span>{browserTasks.length} 个浏览器任务</span>
                <button
                  type="button"
                  className="panel-link-btn"
                  data-testid="computer-new-browser-btn"
                  onClick={() => void onStartNewBrowser()}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <IconPlus size={12} /> 新建浏览器
                  </span>
                </button>
              </div>
              {browserTasks.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  点击上方「打开浏览器」或「新建浏览器」即可启动专属隔离 Chromium。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {browserTasks.map((bt) => (
                    <div
                      key={bt.id}
                      className="muse-card"
                      style={{ cursor: "pointer", flexDirection: "row", alignItems: "center", gap: 10 }}
                      onClick={onOpenBrowserPanel}
                    >
                      <div className={`banner-thumb-box ${bt.status === "needs_you" ? "needs_you" : ""}`} style={{ width: 48, height: 34 }}>
                        {bt.thumbnail_b64 ? (
                          <img src={`data:image/png;base64,${bt.thumbnail_b64}`} alt="" />
                        ) : (
                          <IconGlobe size={16} />
                        )}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {bt.title}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                          {bt.domain || "cloud-browser"} · {bt.status === "needs_you" ? "等待你接管" : bt.status === "working" ? "运行中" : "已完成"}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === "identity" && (
          <>
            {/* Muse HatchStatusIdentityTab: Agent Identity Card */}
            <div className="identity-agent-card" data-testid="identity-agent-card">
              <div className="identity-agent-left">
                <div className="identity-emoji-badge" aria-hidden="true">
                  🧠
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>Enterprise PA</div>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    专属隔离云电脑 · 多层记忆与离线做梦整理
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="muse-btn sm subtle"
                onClick={() => onOpenFile("/home/agent/SOUL.md", "SOUL.md")}
              >
                <IconEdit size={12} /> 编辑
              </button>
            </div>

            {/* Iconic Muse Crimson SOUL & Cobalt-Indigo MEMORY Mesh-Gradient Cards */}
            <div className="memory-mesh-grid">
              <button
                type="button"
                className="memory-mesh-card soul"
                data-testid="status-soul-card"
                onClick={() => onOpenFile("/home/agent/SOUL.md", "SOUL.md")}
              >
                <div className="memory-mesh-top">
                  <span className="memory-mesh-title">SOUL</span>
                  <span className="memory-mesh-caution">ACCESS WITH CARE</span>
                </div>
                <div className="memory-mesh-foot">
                  <span>{formatMuseDate(memoryOverview?.soul.modified_at)}</span>
                  <span className="memory-mesh-path">SOUL.md</span>
                </div>
              </button>

              <button
                type="button"
                className="memory-mesh-card memory"
                data-testid="status-memory-card"
                onClick={() => onOpenFile("/home/agent/MEMORY.md", "MEMORY.md")}
              >
                <div className="memory-mesh-top">
                  <span className="memory-mesh-title">MEMORY</span>
                  <span className="memory-mesh-caution">ACCESS WITH CARE</span>
                </div>
                <div className="memory-mesh-foot">
                  <span>{formatMuseDate(memoryOverview?.memory_md.modified_at)}</span>
                  <span className="memory-mesh-path">
                    {memoryOverview?.memory_md.lines ?? 0}/200 行
                  </span>
                </div>
              </button>
            </div>

            {/* Memory Hierarchy & Dreaming Status Card */}
            <div className="muse-card" data-testid="identity-dreaming-card">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>多层记忆预算 & 离线做梦整理</strong>
                {(memoryOverview?.counts.broken_links ?? 0) > 0 ? (
                  <span className="status-pill attention">
                    {memoryOverview?.counts.broken_links} 条断链待修复
                  </span>
                ) : (
                  <span className="status-pill success">图谱健康</span>
                )}
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, color: "var(--text-secondary)" }}>
                  <span>MEMORY.md 顶层索引预算</span>
                  <span style={{ fontFamily: "monospace" }}>
                    {memoryOverview?.memory_md.lines ?? 0} / {memoryOverview?.memory_md.max_lines ?? 200} 行 ·{" "}
                    {((memoryOverview?.memory_md.size ?? 0) / 1024).toFixed(1)} / 25 KB
                  </span>
                </div>
                <div className="memory-budget-bar">
                  <div
                    className={`memory-budget-fill ${(memoryOverview?.memory_md.lines ?? 0) > 160 ? "warn" : ""}`}
                    style={{
                      width: `${Math.min(100, Math.round(((memoryOverview?.memory_md.lines ?? 0) / (memoryOverview?.memory_md.max_lines ?? 200)) * 100))}%`,
                    }}
                  />
                </div>
              </div>

              <div className="metric-chips-grid">
                <div className="metric-chip">
                  <span className="metric-chip-k">知识 Wiki 页面</span>
                  <span className="metric-chip-v" data-testid="memory-wiki-count">
                    {memoryOverview?.counts.wiki_pages ?? 0} 页
                  </span>
                </div>
                <div className="metric-chip">
                  <span className="metric-chip-k">语义笔记 · Notes</span>
                  <span className="metric-chip-v">{memoryOverview?.counts.notes ?? 0} 篇</span>
                </div>
                <div className="metric-chip">
                  <span className="metric-chip-k">待整理片段</span>
                  <span className="metric-chip-v">{memoryOverview?.counts.pending_episodes ?? 0} 条</span>
                </div>
                <div className="metric-chip">
                  <span className="metric-chip-k">历史片段总数</span>
                  <span className="metric-chip-v">{memoryOverview?.counts.episodes ?? 0} 条</span>
                </div>
              </div>

              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="muse-btn primary"
                  style={{ flex: 1 }}
                  disabled={dreamBusy || memoryOverview?.dream_in_progress}
                  data-testid="dream-now-button"
                  onClick={() => void onTriggerDream()}
                >
                  <IconSparkles size={14} />
                  <span>{dreamBusy || memoryOverview?.dream_in_progress ? "正在做梦整理…" : "立即做梦整理"}</span>
                </button>
                <button
                  type="button"
                  className="muse-btn subtle"
                  data-testid="open-wiki-index-btn"
                  title="打开知识 Wiki 索引"
                  onClick={() => onOpenFile("/home/agent/memory/wiki/index.md", "index.md")}
                >
                  <IconFile size={14} /> Wiki
                </button>
              </div>
            </div>

            {/* Dream Diary Viewer */}
            <div>
              <div className="panel-section-head">
                <span>做梦整理日志 · Dream Diary ({dreams.length})</span>
                {dreams[0] && <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>{timeAgo(dreams[0].finished_at)}</span>}
              </div>
              {dreams.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                  尚未执行离线 Dreaming 整理。点击上方「立即做梦整理」可回放片段、修正事实偏差、修复 Wiki 断链并保持顶层记忆精炼。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }} data-testid="dream-diary-list">
                  {dreams.slice(0, 6).map((d) => {
                    const isExp = expandedDreamId === d.dream_id;
                    return (
                      <div
                        className="dream-diary-item"
                        key={d.dream_id}
                        data-testid={`dream-diary-entry-${d.dream_id}`}
                      >
                        <div
                          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, cursor: "pointer" }}
                          onClick={() => setExpandedDreamId(isExp ? null : d.dream_id)}
                        >
                          <strong style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
                            {d.rolled_back ? "已回滚 · " : ""}
                            {d.trigger === "manual" ? "手动整理" : "自动整理"} · {timeAgo(d.finished_at)}
                          </strong>
                          <span className={`status-pill ${d.rolled_back ? "neutral" : "success"}`}>
                            修正 {d.mistakes_corrected.length} · 链接 {d.links_repaired.length}
                          </span>
                        </div>
                        <div style={{ color: "var(--text-secondary)", lineHeight: "17px" }}>{d.summary}</div>
                        {isExp && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 4, paddingTop: 4, borderTop: "1px solid var(--fill-divider)" }}>
                            <div style={{ fontSize: 11, color: "var(--text-tertiary)", fontFamily: "monospace" }}>
                              ID: {d.dream_id} · 唤醒自 {d.woke_from_state} · 提升 {d.entries_promoted} / 下沉 {d.entries_demoted}
                            </div>
                            {d.mistakes_corrected.map((mc, idx) => (
                              <div key={idx} style={{ fontSize: 11.5, color: "var(--text-primary)" }}>
                                ✓ 纠偏：{mc.before} → <strong>{mc.after}</strong>
                              </div>
                            ))}
                            {!d.rolled_back && (
                              <div style={{ marginTop: 4 }}>
                                <button
                                  type="button"
                                  className="muse-btn sm subtle"
                                  data-testid={`dream-rollback-${d.dream_id}`}
                                  onClick={() => void onRollbackDream(d.dream_id)}
                                >
                                  <IconRollback size={12} /> 回滚此轮整理
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
