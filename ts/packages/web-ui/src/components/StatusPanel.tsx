import React, { useState } from "react";
import type {
  ApprovalRecord,
  BrowserState,
  BrowserTaskInfo,
  PoolStats,
  SandboxInfo,
  ScheduleRecord,
} from "../apiClient";
import {
  AgentOrbAvatar,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconGlobe,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconShieldAlert,
} from "../icons";

export type StatusPanelTab = "activity" | "approvals" | "computer";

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
  activityFeed: Array<{ id: string; source: string; title: string; status: string; time: string; detail?: string }>;
  onVmAction: (action: "start" | "suspend" | "resume") => Promise<void>;
  onOpenBrowserPanel: () => void;
  onStartNewBrowser: () => Promise<void>;
  onOpenAllGoals: () => void;
  onToggleSchedulePause: (id: string, paused: boolean) => Promise<void>;
  onTriggerSchedule: (id: string) => Promise<void>;
  onDecideApproval: (
    id: string,
    decision: "allow_once" | "allow_always" | "deny",
    scope?: "destination_domain" | "connector",
  ) => Promise<void>;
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
  activityFeed,
  onVmAction,
  onOpenBrowserPanel,
  onStartNewBrowser,
  onOpenAllGoals,
  onToggleSchedulePause,
  onTriggerSchedule,
  onDecideApproval,
}) => {
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(null);
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [alwaysMenuId, setAlwaysMenuId] = useState<string | null>(null);

  const vmState = (vmInfo?.state ?? "COLD").toUpperCase();
  const isRunning = vmState === "RUNNING";
  const isSuspended = vmState === "SUSPENDED_WARM";
  const isTakeover = browserState?.mode === "HUMAN_TAKEOVER";

  const orbStatus: "idle" | "working" | "attention" | "suspended" =
    pendingApprovals.length > 0 || isTakeover
      ? "attention"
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

      {/* Top centered Agent Avatar + Name + Live Status (156px) */}
      <div className="status-panel-hero">
        <AgentOrbAvatar size={58} status={orbStatus} />
        <div className="status-hero-name">Enterprise PA</div>
        <div className="status-hero-sub">
          {pendingApprovals.length > 0
            ? `${pendingApprovals.length} 项出网审批待处理`
            : isTakeover
              ? "浏览器等待你接管"
              : isRunning
                ? "专属安全云电脑运行中"
                : isSuspended
                  ? "云电脑已挂起 · 0 Host RAM"
                  : "专属云电脑就绪"}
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
              </div>
              {activityFeed.length === 0 ? (
                <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  对话执行、定时巡检与浏览器任务记录将实时汇总在此。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {activityFeed.slice(0, 12).map((item) => {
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
              )}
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
      </div>
    </aside>
  );
};
