import React, { useRef, useState } from "react";
import type {
  AllowRule,
  AuditEventRecord,
  ConnectorBinding,
  DirEntry,
  ScheduleRecord,
  SpaceRecord,
} from "../apiClient";
import {
  IconArrowLeft,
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
  IconPause,
  IconPlay,
  IconPlus,
  IconSearch,
  IconSpace,
  IconTrash,
  IconUpload,
} from "../icons";
import { MarkdownView } from "../MarkdownView";

/* ==========================================================================
   Mode D-1: Goals & 7x24 Scheduled Tasks Split Route
   ========================================================================== */
interface GoalsRouteProps {
  schedules: ScheduleRecord[];
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  onCreateSchedule: (payload: { name: string; prompt: string; delay_ms: number; interval_ms?: number }) => Promise<void>;
  onTogglePause: (id: string, paused: boolean) => Promise<void>;
  onTriggerNow: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onDiscussInChat: (prompt: string) => void;
}

const DEFAULT_GOALS = [
  {
    id: "goal_sales",
    title: "季度营收自动化分析与空间看板维护",
    desc: "每周自动聚合销售数据、更新 Markdown 报告并发布交互式 Space 看板。",
    prompt: "帮我检查并更新本季度的销售数据报告与空间看板进度",
  },
  {
    id: "goal_security",
    title: "企业零明文凭证与出网安全巡检",
    desc: "定期核验 Sentinel 代理策略、连接器审计日志与未处理的审批请求。",
    prompt: "帮我检查当前云电脑环境状态和工作区文件列表",
  },
];

export const GoalsRoute: React.FC<GoalsRouteProps> = ({
  schedules,
  maximized,
  onToggleMaximize,
  onClose,
  onCreateSchedule,
  onTogglePause,
  onTriggerNow,
  onDelete,
  onDiscussInChat,
}) => {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("每日安全巡检");
  const [prompt, setPrompt] = useState("执行定时后台心跳巡检并写入 cron_runs.log");
  const [delaySec, setDelaySec] = useState("2");
  const [intervalSec, setIntervalSec] = useState("0");
  const [busy, setBusy] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    setBusy(true);
    try {
      const delayMs = Math.max(500, Math.round(Number(delaySec || 2) * 1000));
      const intervalMs = Number(intervalSec || 0) > 0 ? Math.round(Number(intervalSec) * 1000) : undefined;
      await onCreateSchedule({ name: name.trim(), prompt: prompt.trim(), delay_ms: delayMs, interval_ms: intervalMs });
      setCreating(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="browser-session-panel" data-testid="route-goals">
      <header className="split-panel-header">
        <div className="split-header-title-wrap">
          <IconGoals size={20} />
          <div>
            <div className="split-header-title">目标与定时任务</div>
            <div className="split-header-sub">宿主机 7×24 外部调度器 · 云电脑挂起零内存时自动唤醒执行</div>
          </div>
        </div>
        <div className="split-header-actions">
          <button
            type="button"
            className="muse-btn sm primary"
            data-testid="goals-new-cron-btn"
            onClick={() => setCreating((v) => !v)}
          >
            <IconPlus size={13} />
            <span>新建定时任务</span>
          </button>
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
        {creating && (
          <form className="muse-card" data-testid="goals-create-cron-form" onSubmit={(e) => void handleCreate(e)}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>创建 7×24 定时自动化任务</div>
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
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={intervalSec}
                  onChange={(e) => setIntervalSec(e.target.value)}
                />
              </label>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="muse-btn sm subtle" onClick={() => setCreating(false)}>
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

        {/* Section 1: 7x24 Scheduled Tasks */}
        <div>
          <div className="panel-section-head">
            <span>7×24 定时自动化 · Scheduled tasks ({schedules.length})</span>
          </div>
          {schedules.length === 0 ? (
            <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              尚未配置定时任务。点击右上角「+ 新建定时任务」即可注册独立于微虚拟机之外的 7×24 定时触发器。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {schedules.map((sc) => {
                const lastRun = sc.runs[sc.runs.length - 1];
                return (
                  <div className="muse-card" key={sc.id} data-testid={`goals-schedule-card-${sc.id}`}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <IconClock size={16} />
                        <strong style={{ fontSize: 14 }}>{sc.name}</strong>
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

        {/* Section 2: Active Goals */}
        <div>
          <div className="panel-section-head">
            <span>活跃目标 · Active goals</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {DEFAULT_GOALS.map((g) => (
              <div className="muse-card" key={g.id}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>{g.title}</div>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>{g.desc}</div>
                  </div>
                  <button
                    type="button"
                    className="muse-btn sm"
                    onClick={() => onDiscussInChat(g.prompt)}
                  >
                    在对话中讨论
                  </button>
                </div>
              </div>
            ))}
          </div>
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
