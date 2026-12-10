import React, { useState } from "react";
import { BrowserCanvas } from "./BrowserCanvas";
import { MarkdownView } from "./MarkdownView";
import {
  apiClient,
  type ApprovalRecord,
  type BrowserState,
  type ConnectorBinding,
  type DirEntry,
  type SandboxInfo,
} from "./apiClient";

export type DrawerTab = "artifacts" | "browser" | "vm" | "security";

export interface ActiveArtifactView {
  path: string;
  name: string;
  content: string;
}

interface WorkbenchDrawerProps {
  open: boolean;
  tab: DrawerTab;
  onTabChange: (tab: DrawerTab) => void;
  onClose: () => void;
  userId: string;
  currentVM: SandboxInfo | undefined;
  browserMode: string;
  browserState: BrowserState | null;
  browserActive: boolean;
  vncWsUrl: string | null;
  rfbConnectKey: number;
  spaces: string[];
  activeSpace: string | null;
  onSelectSpace: (name: string) => void;
  activeArtifact: ActiveArtifactView | null;
  onOpenFile: (fullPath: string, name: string) => void;
  files: DirEntry[];
  onRefreshFiles: () => void;
  termCmd: string;
  onTermCmdChange: (v: string) => void;
  termOut: string;
  onRunTerminal: () => void;
  onVmAction: (action: "start" | "suspend" | "resume") => void;
  onBrowserAction: (action: "start" | "restart" | "takeover" | "handback") => void;
  browserBusy: boolean;
  approvals: ApprovalRecord[];
  onDecideApproval: (id: string, decision: "approve" | "deny") => void;
  connectors: ConnectorBinding[];
}

export const WorkbenchDrawer: React.FC<WorkbenchDrawerProps> = ({
  open,
  tab,
  onTabChange,
  onClose,
  userId,
  currentVM,
  browserMode,
  browserState,
  browserActive,
  vncWsUrl,
  rfbConnectKey,
  spaces,
  activeSpace,
  onSelectSpace,
  activeArtifact,
  onOpenFile,
  files,
  onRefreshFiles,
  termCmd,
  onTermCmdChange,
  termOut,
  onRunTerminal,
  onVmAction,
  onBrowserAction,
  browserBusy,
  approvals,
  onDecideApproval,
  connectors,
}) => {
  const [artifactMode, setArtifactMode] = useState<"rendered" | "source">("rendered");

  if (!open) return null;

  const pendingCount = approvals.filter((a) => a.status === "PENDING").length;
  const isMarkdown = activeArtifact ? /\.(md|markdown)$/i.test(activeArtifact.name) : false;

  const downloadArtifact = () => {
    if (!activeArtifact) return;
    const blob = new Blob([activeArtifact.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = activeArtifact.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <aside className="workbench-drawer" data-testid="workbench-drawer">
      <div className="drawer-header">
        <div className="drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            data-testid="drawer-tab-artifacts"
            className={tab === "artifacts" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => onTabChange("artifacts")}
          >
            构件与空间
          </button>
          <button
            type="button"
            role="tab"
            data-testid="drawer-tab-browser"
            className={tab === "browser" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => onTabChange("browser")}
          >
            云端浏览器
            {browserMode === "HUMAN_TAKEOVER" && <span className="tab-dot alert" />}
          </button>
          <button
            type="button"
            role="tab"
            data-testid="drawer-tab-vm"
            className={tab === "vm" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => onTabChange("vm")}
          >
            云电脑
          </button>
          <button
            type="button"
            role="tab"
            data-testid="drawer-tab-security"
            className={tab === "security" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => onTabChange("security")}
          >
            审批与安全
            {pendingCount > 0 && <span className="tab-badge">{pendingCount}</span>}
          </button>
        </div>
        <button type="button" className="icon-btn" title="收起工作台" onClick={onClose} data-testid="drawer-close-btn">
          ✕
        </button>
      </div>

      <div className="drawer-body">
        {/* TAB 1: Artifacts & Spaces */}
        {tab === "artifacts" && (
          <div className="drawer-pane" data-testid="drawer-pane-artifacts">
            {activeSpace ? (
              <div className="space-viewer">
                <div className="viewer-bar">
                  <div className="viewer-title">
                    <span className="chip-icon">🌐</span>
                    <strong data-testid="active-space-name">{activeSpace}</strong>
                    <span className="muted-tag">沙箱 HTML 空间</span>
                  </div>
                  <a
                    className="btn-ghost sm"
                    href={apiClient.spacePreviewUrl(userId, activeSpace)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    新窗口打开 ↗
                  </a>
                </div>
                <iframe
                  key={`${userId}:${activeSpace}`}
                  title={`Space Preview: ${activeSpace}`}
                  sandbox="allow-scripts"
                  className="space-iframe"
                  data-testid="space-preview-iframe"
                  src={apiClient.spacePreviewUrl(userId, activeSpace)}
                />
              </div>
            ) : activeArtifact ? (
              <div className="artifact-viewer">
                <div className="viewer-bar">
                  <div className="viewer-title">
                    <span className="chip-icon">📄</span>
                    <strong data-testid="active-artifact-name">{activeArtifact.name}</strong>
                    <span className="muted-tag">{activeArtifact.path}</span>
                  </div>
                  <div className="viewer-actions">
                    {isMarkdown && (
                      <div className="seg-control">
                        <button
                          type="button"
                          className={artifactMode === "rendered" ? "seg active" : "seg"}
                          onClick={() => setArtifactMode("rendered")}
                        >
                          渲染
                        </button>
                        <button
                          type="button"
                          className={artifactMode === "source" ? "seg active" : "seg"}
                          onClick={() => setArtifactMode("source")}
                        >
                          源码
                        </button>
                      </div>
                    )}
                    <button type="button" className="btn-ghost sm" onClick={downloadArtifact}>
                      下载
                    </button>
                  </div>
                </div>
                <div className="artifact-scroll" data-testid="artifact-content">
                  {isMarkdown && artifactMode === "rendered" ? (
                    <MarkdownView text={activeArtifact.content} />
                  ) : (
                    <pre className="source-code">{activeArtifact.content}</pre>
                  )}
                </div>
              </div>
            ) : (
              <div className="drawer-empty" data-testid="artifacts-empty-state">
                <div className="drawer-empty-icon">✦</div>
                <h3>暂无打开的构件或空间</h3>
                <p>在对话中点击生成的报告、代码或交互式空间卡片，即可在此实时预览。</p>
                {spaces.length > 0 && (
                  <div className="quick-chip-group">
                    {spaces.map((s) => (
                      <button key={s} type="button" className="quick-chip" onClick={() => onSelectSpace(s)}>
                        🌐 {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Live Browser Cell */}
        {tab === "browser" && (
          <div className="drawer-pane" data-testid="drawer-pane-browser">
            <div className={`browser-status-card mode-${browserMode}`} data-testid="browser-mode-banner">
              <div className="browser-status-top">
                <span className="status-pill-strong" data-testid="browser-mode-label">
                  {browserMode === "HUMAN_TAKEOVER" ? "HUMAN_TAKEOVER · 人工接管中" : `${browserMode} · Agent 托管中`}
                </span>
                <span className="muted-tag">独立隔离 Chromium 136</span>
              </div>
              {browserState && (
                <div className="security-counters">
                  <span>拦截 CDP 写入: <strong>{browserState.blocked_writes}</strong></span>
                  <span>清洗 Cookie 事件: <strong>{browserState.scrubbed_events}</strong></span>
                  <span>拦截 RFB 越权输入: <strong>{browserState.dropped_rfb_inputs}</strong></span>
                </div>
              )}
            </div>

            <div className="action-row">
              <button
                type="button"
                className="btn-secondary"
                disabled={browserBusy}
                onClick={() => onBrowserAction("start")}
                data-testid="browser-start-btn"
              >
                启动浏览器
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={browserBusy || browserMode === "HUMAN_TAKEOVER"}
                onClick={() => onBrowserAction("takeover")}
                data-testid="browser-takeover-btn"
              >
                接管控制
              </button>
              <button
                type="button"
                className="btn-success"
                disabled={browserBusy || browserMode !== "HUMAN_TAKEOVER"}
                onClick={() => onBrowserAction("handback")}
                data-testid="browser-handback-btn"
              >
                交还给 Agent
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={browserBusy}
                onClick={() => onBrowserAction("restart")}
                data-testid="browser-restart-btn"
              >
                重启浏览器
              </button>
            </div>

            <BrowserCanvas
              vncWsUrl={browserActive ? vncWsUrl : null}
              interactive={browserMode === "HUMAN_TAKEOVER"}
              connectKey={rfbConnectKey}
            />
          </div>
        )}

        {/* TAB 3: Cloud Computer & Terminal */}
        {tab === "vm" && (
          <div className="drawer-pane" data-testid="drawer-pane-vm">
            <div className="vm-summary-card">
              <div className="vm-summary-head">
                <div>
                  <div className="vm-title">专属安全微虚拟机 ({userId})</div>
                  <div className="vm-sub">Apple VZ / Firecracker 硬件气隙隔离 · virtio-vsock</div>
                </div>
                <span className={`state-badge state-${currentVM?.state ?? "COLD"}`} data-testid="drawer-vm-state">
                  {currentVM?.state === "RUNNING"
                    ? "运行中"
                    : currentVM?.state === "SUSPENDED_WARM"
                      ? "已休眠"
                      : currentVM?.state ?? "未启动"}
                </span>
              </div>

              <div className="vm-metrics-grid">
                <div className="metric-box">
                  <span className="metric-k">Host RSS</span>
                  <strong className="metric-v" data-testid="drawer-vm-rss">
                    {currentVM ? `${(currentVM.host_rss_bytes / 1048576).toFixed(1)} MiB` : "0.0 MiB"}
                  </strong>
                </div>
                <div className="metric-box">
                  <span className="metric-k">Boot</span>
                  <strong className="metric-v">{currentVM?.boot_duration_ms ?? 0} ms</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-k">Resume</span>
                  <strong className="metric-v" data-testid="drawer-vm-resume">
                    {currentVM?.resume_duration_ms ?? 0} ms
                  </strong>
                </div>
                <div className="metric-box">
                  <span className="metric-k">Host PID</span>
                  <strong className="metric-v" data-testid="drawer-vm-pid">
                    {currentVM?.host_pid ?? 0}
                  </strong>
                </div>
              </div>

              <div className="action-row">
                <button type="button" className="btn-primary" onClick={() => onVmAction("start")} data-testid="drawer-vm-start">
                  启动
                </button>
                <button type="button" className="btn-secondary" onClick={() => onVmAction("suspend")} data-testid="drawer-vm-suspend">
                  休眠 (0 RAM)
                </button>
                <button type="button" className="btn-success" onClick={() => onVmAction("resume")} data-testid="drawer-vm-resume-btn">
                  唤醒
                </button>
              </div>
            </div>

            <div className="drawer-section">
              <div className="section-head">
                <h4>微虚拟机终端</h4>
              </div>
              <div className="term-input-row">
                <input
                  className="text-input mono"
                  value={termCmd}
                  onChange={(e) => onTermCmdChange(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && onRunTerminal()}
                  placeholder="输入 Shell 命令…"
                  data-testid="vm-terminal-input"
                />
                <button type="button" className="btn-secondary" onClick={onRunTerminal} data-testid="vm-terminal-run">
                  运行
                </button>
              </div>
              <pre className="vm-terminal" data-testid="vm-terminal-output">
                {termOut || "$ ready (hardware air-gapped Linux microVM over virtio-vsock)"}
              </pre>
            </div>

            <div className="drawer-section">
              <div className="section-head">
                <h4>工作区文件 (/home/agent/workspace)</h4>
                <button type="button" className="btn-ghost sm" onClick={onRefreshFiles}>
                  刷新
                </button>
              </div>
              <div className="explorer-list" data-testid="vm-file-list">
                {files.length === 0 ? (
                  <div className="empty-inline">当前工作区为空</div>
                ) : (
                  files.map((f) => (
                    <button
                      key={f.name}
                      type="button"
                      className="explorer-item"
                      disabled={f.is_dir}
                      onClick={() => onOpenFile(`/home/agent/workspace/${f.name}`, f.name)}
                    >
                      <span className="exp-name">
                        {f.is_dir ? "📁" : "📄"} {f.name}
                      </span>
                      <span className="exp-size">{f.is_dir ? "dir" : `${f.size} B`}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: Sentinel Approvals & Connectors */}
        {tab === "security" && (
          <div className="drawer-pane" data-testid="drawer-pane-security">
            <div className="drawer-section">
              <div className="section-head">
                <h4>Sentinel 外发审批队列</h4>
                <span className="muted-tag">ESCALATE 高危写操作拦截</span>
              </div>
              {approvals.length === 0 ? (
                <div className="empty-inline">暂无待审批或历史拦截记录</div>
              ) : (
                <div className="security-list">
                  {approvals.map((a) => (
                    <div key={a.id} className={`sec-card status-${a.status}`}>
                      <div className="sec-card-top">
                        <span className="method-tag">{a.method}</span>
                        <span className="sec-url">{a.url}</span>
                      </div>
                      <div className="sec-meta">
                        <span>Sandbox: {a.sandbox_id}</span>
                        <span>状态: <strong>{a.status}</strong></span>
                      </div>
                      {a.status === "PENDING" && (
                        <div className="action-row sm">
                          <button
                            type="button"
                            className="btn-success sm"
                            onClick={() => onDecideApproval(a.id, "approve")}
                          >
                            批准 (Approve)
                          </button>
                          <button
                            type="button"
                            className="btn-danger sm"
                            onClick={() => onDecideApproval(a.id, "deny")}
                          >
                            拒绝 (Deny)
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="drawer-section">
              <div className="section-head">
                <h4>连接器与代持凭据策略 (Zero-Plaintext)</h4>
                <span className="muted-tag">仅展示策略元数据，绝不暴露密钥</span>
              </div>
              {connectors.length === 0 ? (
                <div className="empty-inline">当前用户尚未绑定外部 Surrogate Token 连接器</div>
              ) : (
                <div className="security-list" data-testid="connectors-list">
                  {connectors.map((c) => (
                    <div key={c.token_id} className="sec-card">
                      <div className="sec-card-top">
                        <span className="method-tag safe">SURROGATE</span>
                        <strong className="sec-url">{c.allowed_hosts.join(", ")}</strong>
                      </div>
                      <div className="sec-meta">
                        <span>Token ID: {c.token_id}</span>
                        <span>允许: {(c.allowed_methods ?? []).join("/") || "ALL"}</span>
                        {c.require_approval_methods && c.require_approval_methods.length > 0 && (
                          <span>需审批: <strong>{c.require_approval_methods.join("/")}</strong></span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
