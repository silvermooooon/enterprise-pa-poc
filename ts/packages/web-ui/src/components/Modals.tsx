import React, { useEffect, useMemo, useState } from "react";
import type {
  DreamDiaryEntry,
  MemoryOverviewResponse,
  PoolStats,
  RuntimeSettings,
  SandboxInfo,
  UnifiedSearchResult,
} from "../apiClient";
import {
  IconBrain,
  IconChat,
  IconClock,
  IconClose,
  IconComputer,
  IconConnections,
  IconCopy,
  IconFile,
  IconGoals,
  IconLibrary,
  IconRollback,
  IconSearch,
  IconSettings,
  IconSpace,
  IconSparkles,
  IconTrash,
} from "../icons";

export type ThemePreference = "light" | "dark" | "system";

/* ==========================================================================
   Layer 5-A: ⌘K Quick Search Modal (HatchQuickSearch)
   ========================================================================== */
interface QuickSearchModalProps {
  open: boolean;
  results: UnifiedSearchResult | null;
  query: string;
  onQueryChange: (q: string) => void;
  onClose: () => void;
  onSelectNav: (nav: "chat" | "goals" | "library" | "connections" | "settings") => void;
  onSelectThread: (threadId: string) => void;
  onSelectSpace: (spaceName: string) => void;
  onSelectFile: (filePath: string, fileName: string) => void;
}

interface SearchHit {
  key: string;
  category: string;
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  run: () => void;
}

export const QuickSearchModal: React.FC<QuickSearchModalProps> = ({
  open,
  results,
  query,
  onQueryChange,
  onClose,
  onSelectNav,
  onSelectThread,
  onSelectSpace,
  onSelectFile,
}) => {
  const [activeIdx, setActiveIdx] = useState(0);

  const hits = useMemo<SearchHit[]>(() => {
    const q = query.trim().toLowerCase();
    const list: SearchHit[] = [];

    const navRoutes: Array<{ id: "chat" | "goals" | "library" | "connections" | "settings"; label: string; sub: string; icon: React.ReactNode }> = [
      { id: "chat", label: "主对话 · Main chat", sub: "返回主对话视图", icon: <IconChat size={16} /> },
      { id: "goals", label: "目标与定时任务 · Goals", sub: "查看与创建 7×24 自动唤醒任务", icon: <IconGoals size={16} /> },
      { id: "library", label: "资料库 · Library", sub: "浏览 Space 空间与云电脑文件", icon: <IconLibrary size={16} /> },
      { id: "connections", label: "连接器 · Connections", sub: "管理零明文凭证与出网策略", icon: <IconConnections size={16} /> },
      { id: "settings", label: "设置 · Settings", sub: "主题外观、模型与云电脑配置", icon: <IconSettings size={16} /> },
    ];
    for (const r of navRoutes) {
      if (!q || r.label.toLowerCase().includes(q) || r.sub.toLowerCase().includes(q)) {
        list.push({
          key: `nav-${r.id}`,
          category: "导航",
          title: r.label,
          subtitle: r.sub,
          icon: r.icon,
          run: () => {
            onSelectNav(r.id);
            onClose();
          },
        });
      }
    }

    if (results) {
      for (const t of results.threads) {
        list.push({
          key: `thread-${t.id}`,
          category: "对话",
          title: t.title,
          subtitle: `${t.message_count} 轮消息${t.archived ? " · 已归档" : ""}`,
          icon: <IconChat size={16} />,
          run: () => {
            onSelectThread(t.id);
            onClose();
          },
        });
      }
      for (const sp of results.spaces) {
        list.push({
          key: `space-${sp.id}`,
          category: "空间",
          title: sp.name,
          subtitle: sp.path,
          icon: <IconSpace size={16} />,
          run: () => {
            onSelectSpace(sp.name);
            onClose();
          },
        });
      }
      for (const sc of results.schedules) {
        list.push({
          key: `sched-${sc.id}`,
          category: "定时任务",
          title: sc.name,
          subtitle: sc.prompt.slice(0, 60),
          icon: <IconClock size={16} />,
          run: () => {
            onSelectNav("goals");
            onClose();
          },
        });
      }
      for (const f of results.files) {
        list.push({
          key: `file-${f.path}`,
          category: "文件",
          title: f.name,
          subtitle: f.path,
          icon: <IconFile size={16} />,
          run: () => {
            onSelectFile(f.path, f.name);
            onClose();
          },
        });
      }
    }
    return list;
  }, [query, results, onSelectNav, onSelectThread, onSelectSpace, onSelectFile, onClose]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, open]);

  if (!open) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="quick-search-modal"
        data-testid="hatch-quick-search"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="quick-search-head">
          <IconSearch size={18} />
          <input
            autoFocus
            className="quick-search-input"
            data-testid="hatch-quick-search-input"
            placeholder="搜索对话、Space 空间、定时任务、沙箱文件或页面…"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => (hits.length ? (i + 1) % hits.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => (hits.length ? (i - 1 + hits.length) % hits.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                hits[activeIdx]?.run();
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
          <span className="kbd-pill">ESC</span>
        </div>

        <div className="quick-search-results" data-testid="hatch-quick-search-results">
          {hits.length === 0 ? (
            <div style={{ padding: 24, textAlign: "center", fontSize: 13, color: "var(--text-tertiary)" }}>
              未找到匹配「{query}」的结果
            </div>
          ) : (
            hits.map((h, idx) => (
              <button
                key={h.key}
                type="button"
                className={`quick-search-row ${idx === activeIdx ? "active" : ""}`}
                data-testid={`quick-search-hit-${h.key}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={h.run}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  <span style={{ color: "var(--text-secondary)", display: "inline-flex" }}>{h.icon}</span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>{h.title}</div>
                    <div style={{ fontSize: 12, color: "var(--text-tertiary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {h.subtitle}
                    </div>
                  </div>
                </div>
                <span className="kbd-pill">{h.category}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

/* ==========================================================================
   Layer 5-B: ⌘, Settings Dialog Modal (HatchSettingsDialogContent)
   ========================================================================== */
interface SettingsModalProps {
  open: boolean;
  themePref: ThemePreference;
  settings: RuntimeSettings | null;
  vmInfo: SandboxInfo | undefined;
  poolStats: PoolStats | null;
  memoryOverview: MemoryOverviewResponse | null;
  dreams: DreamDiaryEntry[];
  dreamBusy: boolean;
  onThemeChange: (pref: ThemePreference) => void;
  onSaveSettings: (patch: {
    provider?: string;
    model?: string;
    base_url?: string;
    api_key?: string;
    auto_suspend_seconds?: number;
  }) => Promise<void>;
  onVmAction: (action: "start" | "suspend" | "resume") => Promise<void>;
  onOpenConnections: () => void;
  onImportMemory: (text: string) => Promise<void>;
  onResetMemory: () => Promise<void>;
  onTriggerDream: () => Promise<void>;
  onRollbackDream: (dreamId: string) => Promise<void>;
  onUpdateDreamConfig: (patch: { auto_dream_enabled?: boolean }) => Promise<void>;
  onToast: (msg: string) => void;
  onClose: () => void;
}

const PORTABLE_MIGRATION_PROMPT = `Export everything you know about my durable preferences, projects, recurring workflows, technical conventions, and key decisions as concise Markdown bullet points. Exclude temporary chat banter, one-off greetings, and any API keys, tokens, or passwords.`;

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  themePref,
  settings,
  vmInfo,
  poolStats,
  memoryOverview,
  dreams,
  dreamBusy,
  onThemeChange,
  onSaveSettings,
  onVmAction,
  onOpenConnections,
  onImportMemory,
  onResetMemory,
  onTriggerDream,
  onRollbackDream,
  onUpdateDreamConfig,
  onToast,
  onClose,
}) => {
  const [tab, setTab] = useState<"general" | "model" | "computer" | "connectors" | "memory">("general");
  const [provider, setProvider] = useState(settings?.provider ?? "mock");
  const [model, setModel] = useState(settings?.model ?? "mock-react-v1");
  const [baseUrl, setBaseUrl] = useState(settings?.base_url ?? "https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [autoSuspendSec, setAutoSuspendSec] = useState(String(settings?.auto_suspend_seconds ?? 60));
  const [saving, setSaving] = useState(false);
  const [importDraft, setImportDraft] = useState("");
  const [importing, setImporting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    if (settings) {
      setProvider(settings.provider);
      setModel(settings.model);
      setBaseUrl(settings.base_url);
      setAutoSuspendSec(String(settings.auto_suspend_seconds));
    }
  }, [settings, open]);

  if (!open) return null;

  const isRunning = (vmInfo?.state ?? "").toUpperCase() === "RUNNING";
  const isSuspended = (vmInfo?.state ?? "").toUpperCase() === "SUSPENDED_WARM";

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="settings-modal"
        data-testid="hatch-settings-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-sidebar">
          <div style={{ padding: "4px 10px 12px", fontSize: 15, fontWeight: 700 }}>设置</div>
          <button
            type="button"
            className={`settings-nav-btn ${tab === "general" ? "active" : ""}`}
            onClick={() => setTab("general")}
          >
            <IconSettings size={15} /> 通用 · General
          </button>
          <button
            type="button"
            className={`settings-nav-btn ${tab === "model" ? "active" : ""}`}
            onClick={() => setTab("model")}
          >
            <IconChat size={15} /> 模型与接口
          </button>
          <button
            type="button"
            className={`settings-nav-btn ${tab === "computer" ? "active" : ""}`}
            onClick={() => setTab("computer")}
          >
            <IconComputer size={15} /> 云电脑
          </button>
          <button
            type="button"
            className={`settings-nav-btn ${tab === "connectors" ? "active" : ""}`}
            onClick={() => setTab("connectors")}
          >
            <IconConnections size={15} /> 连接器
          </button>
          <button
            type="button"
            className={`settings-nav-btn ${tab === "memory" ? "active" : ""}`}
            data-testid="settings-tab-memory"
            onClick={() => setTab("memory")}
          >
            <IconBrain size={15} /> 记忆与数据
          </button>
        </div>

        <div className="settings-content" style={{ overflowY: "auto" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <strong style={{ fontSize: 17 }}>
              {tab === "general"
                ? "通用与外观"
                : tab === "model"
                  ? "模型与接口配置"
                  : tab === "computer"
                    ? "专属云电脑配置"
                    : tab === "memory"
                      ? "记忆与数据 · Memory & Data"
                      : "连接器与零明文保险库"}
            </strong>
            <button type="button" className="icon-btn-sm" data-testid="settings-close-btn" onClick={onClose}>
              <IconClose size={16} />
            </button>
          </div>

          {tab === "general" && (
            <>
              <div>
                <div className="panel-section-head">外观主题 · Appearance</div>
                <div className="theme-choice-grid">
                  <button
                    type="button"
                    className={`theme-choice-card ${themePref === "light" ? "active" : ""}`}
                    data-testid="settings-theme-light"
                    onClick={() => onThemeChange("light")}
                  >
                    <div className="theme-swatch" style={{ background: "#fcfcfc" }} />
                    <span>浅色 Light</span>
                  </button>
                  <button
                    type="button"
                    className={`theme-choice-card ${themePref === "dark" ? "active" : ""}`}
                    data-testid="settings-theme-dark"
                    onClick={() => onThemeChange("dark")}
                  >
                    <div className="theme-swatch" style={{ background: "#181819" }} />
                    <span>深色 Dark</span>
                  </button>
                  <button
                    type="button"
                    className={`theme-choice-card ${themePref === "system" ? "active" : ""}`}
                    data-testid="settings-theme-system"
                    onClick={() => onThemeChange("system")}
                  >
                    <div
                      className="theme-swatch"
                      style={{ background: "linear-gradient(135deg, #fcfcfc 50%, #181819 50%)" }}
                    />
                    <span>跟随系统</span>
                  </button>
                </div>
              </div>
              <div className="muse-card" style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                Enterprise PA 严格采用前后端解耦 `/api/v1` 架构，同一套后端无缝服务 Web 浏览器、桌面端与移动端客户端。
              </div>
            </>
          )}

          {tab === "model" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ fontSize: 13 }}>
                推理引擎
                <select
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                >
                  <option value="mock">MockLLM（本地离线确定性演示）</option>
                  <option value="openai">OpenAI 兼容接口（Responses / Chat API）</option>
                </select>
              </label>
              <label style={{ fontSize: 13 }}>
                Base URL
                <input
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </label>
              <label style={{ fontSize: 13 }}>
                Model 名称
                <input
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </label>
              <label style={{ fontSize: 13 }}>
                API Key（仅写入后端内存，永不明文回显）
                <input
                  type="password"
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  placeholder={settings?.has_api_key ? "••••••••（已配置，留空保持不变）" : "输入 sk-..."}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </label>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="muse-btn primary"
                  disabled={saving}
                  onClick={async () => {
                    setSaving(true);
                    try {
                      await onSaveSettings({
                        provider,
                        model,
                        base_url: baseUrl,
                        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
                      });
                      setApiKey("");
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  {saving ? "保存中…" : "保存模型设置"}
                </button>
              </div>
            </div>
          )}

          {tab === "computer" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="muse-card">
                <div style={{ fontSize: 13, fontWeight: 600 }}>虚拟化驱动</div>
                <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  当前宿主机：{poolStats?.driver || "apple-vz"}（支持 AWS Firecracker / Apple VZ 双驱动一致契约）
                </div>
                <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  当前微虚拟机状态：{vmInfo?.state || "COLD"}
                </div>
              </div>
              <label style={{ fontSize: 13 }}>
                空闲自动挂起时间（秒）
                <input
                  type="number"
                  min={1}
                  className="muse-input"
                  style={{ marginTop: 4 }}
                  value={autoSuspendSec}
                  onChange={(e) => setAutoSuspendSec(e.target.value)}
                />
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="muse-btn primary"
                  onClick={() => void onSaveSettings({ auto_suspend_seconds: Number(autoSuspendSec || 60) })}
                >
                  保存休眠策略
                </button>
                {isRunning ? (
                  <button type="button" className="muse-btn subtle" onClick={() => void onVmAction("suspend")}>
                    立即挂起 (0 RAM)
                  </button>
                ) : (
                  <button
                    type="button"
                    className="muse-btn subtle"
                    onClick={() => void onVmAction(isSuspended ? "resume" : "start")}
                  >
                    {isSuspended ? "毫秒唤醒" : "启动云电脑"}
                  </button>
                )}
              </div>
            </div>
          )}

          {tab === "connectors" && (
            <div className="muse-card" style={{ gap: 12 }}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>零明文替代凭证与出网防火墙</div>
              <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                所有外部 API 密钥均通过 Sentinel 宿主机代理在出口处安全注入，支持逐连接器配置 ALLOW / ESCALATE / DENY 策略。
              </div>
              <div>
                <button
                  type="button"
                  className="muse-btn primary"
                  onClick={() => {
                    onClose();
                    onOpenConnections();
                  }}
                >
                  前往连接器与保险库面板
                </button>
              </div>
            </div>
          )}

          {tab === "memory" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }} data-testid="settings-memory-panel">
              {/* Import Memory (SettingsImportMemoryView) */}
              <div className="muse-card">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <strong style={{ fontSize: 13.5 }}>导入记忆 · Import Memory</strong>
                  <button
                    type="button"
                    className="muse-btn sm subtle"
                    data-testid="memory-copy-migration-prompt"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(PORTABLE_MIGRATION_PROMPT);
                      } catch {}
                      onToast("已复制跨平台记忆迁移提示词");
                    }}
                  >
                    <IconCopy size={12} /> 复制迁移提示词
                  </button>
                </div>
                <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  粘贴外部 AI 导出的记忆快照，系统将自动提取长期事实、过滤临时寒暄与敏感密钥并重建索引。
                </div>
                <textarea
                  className="muse-textarea"
                  placeholder="- 生产环境默认部署区域为 us-east-1&#10;- 汇报风格偏好简洁要点与量化表格..."
                  value={importDraft}
                  onChange={(e) => setImportDraft(e.target.value)}
                  data-testid="memory-import-textarea"
                />
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="muse-btn sm primary"
                    disabled={importing || !importDraft.trim()}
                    data-testid="memory-import-submit"
                    onClick={async () => {
                      setImporting(true);
                      try {
                        await onImportMemory(importDraft);
                        setImportDraft("");
                      } finally {
                        setImporting(false);
                      }
                    }}
                  >
                    {importing ? "导入并索引中…" : "导入并索引"}
                  </button>
                </div>
              </div>

              {/* Dreaming Config & Working Context Compaction */}
              <div className="muse-card">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <strong style={{ fontSize: 13.5 }}>离线做梦整理 · Dreaming & Context</strong>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      自动压缩阈值：{memoryOverview?.working_context.compact_threshold_tokens ?? 16000} tokens · 待整理片段：
                      {memoryOverview?.counts.pending_episodes ?? 0} 条
                    </div>
                  </div>
                  <div style={{ display: "inline-flex", gap: 6 }}>
                    <button
                      type="button"
                      className={`muse-btn sm ${memoryOverview?.dream_config.auto_dream_enabled ? "primary" : "subtle"}`}
                      onClick={() =>
                        void onUpdateDreamConfig({
                          auto_dream_enabled: !(memoryOverview?.dream_config.auto_dream_enabled ?? true),
                        })
                      }
                    >
                      自动整理：{memoryOverview?.dream_config.auto_dream_enabled !== false ? "开启" : "关闭"}
                    </button>
                    <button
                      type="button"
                      className="muse-btn sm primary"
                      disabled={dreamBusy}
                      onClick={() => void onTriggerDream()}
                    >
                      <IconSparkles size={12} /> {dreamBusy ? "整理中…" : "立即做梦整理"}
                    </button>
                  </div>
                </div>
                {dreams.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                    {dreams.slice(0, 3).map((d) => (
                      <div key={d.dream_id} className="dream-diary-item">
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <span>{d.summary}</span>
                          {!d.rolled_back && (
                            <button
                              type="button"
                              className="muse-btn sm subtle"
                              onClick={() => void onRollbackDream(d.dream_id)}
                            >
                              <IconRollback size={11} /> 回滚
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Muse-parity Safe Reset Memory Row (HatchSettingsMemoryResetRow) */}
              <div className="muse-card" style={{ borderColor: "rgba(239, 68, 68, 0.35)" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                  <div>
                    <strong style={{ fontSize: 13.5, color: "var(--status-error)" }}>重置记忆 · Reset Memory</strong>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      安全清空 MEMORY.md 与 memory/* 并重建索引；完整保留 SOUL.md、工作区文件、历史对话与目标。
                    </div>
                  </div>
                  {!confirmReset ? (
                    <button
                      type="button"
                      className="muse-btn sm danger-ghost"
                      data-testid="memory-reset-trigger"
                      onClick={() => setConfirmReset(true)}
                    >
                      <IconTrash size={12} /> 重置记忆
                    </button>
                  ) : (
                    <div style={{ display: "inline-flex", gap: 6 }}>
                      <button
                        type="button"
                        className="muse-btn sm subtle"
                        onClick={() => setConfirmReset(false)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="muse-btn sm danger-ghost"
                        disabled={resetting}
                        data-testid="memory-reset-confirm"
                        onClick={async () => {
                          setResetting(true);
                          try {
                            await onResetMemory();
                            setConfirmReset(false);
                          } finally {
                            setResetting(false);
                          }
                        }}
                      >
                        {resetting ? "清空中…" : "确认清空记忆"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/* ==========================================================================
   Layer 5-C: ⌘/ Keyboard Shortcuts Modal
   ========================================================================== */
export const KeyboardShortcutsModal: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  if (!open) return null;
  const rows = [
    ["⌘K", "打开全局快速搜索（对话、文件、空间、定时任务）"],
    ["⌘J", "返回对话或切换左侧子对话面板"],
    ["⌘,", "打开设置对话框（外观主题、模型、云电脑）"],
    ["⌘/", "查看键盘快捷键"],
    ["/", "在输入框起始处调出斜杠指令菜单"],
    ["Esc", "关闭弹窗、未固定抽屉或右侧状态面板"],
  ];
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="quick-search-modal"
        style={{ maxWidth: 460 }}
        data-testid="hatch-shortcuts-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="quick-search-head" style={{ justifyContent: "space-between" }}>
          <strong style={{ fontSize: 15, color: "var(--text-primary)" }}>键盘快捷键</strong>
          <button type="button" className="icon-btn-sm" onClick={onClose}>
            <IconClose size={15} />
          </button>
        </div>
        <div className="quick-search-results" style={{ padding: 12 }}>
          {rows.map(([k, desc]) => (
            <div
              key={k}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "8px 6px",
                borderBottom: "1px solid var(--fill-divider)",
                fontSize: 13,
              }}
            >
              <span>{desc}</span>
              <span className="kbd-pill">{k}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
