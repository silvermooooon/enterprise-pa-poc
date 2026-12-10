import React, { useEffect, useState } from "react";
import type { BrowserState, BrowserTaskInfo } from "../apiClient";
import { BrowserCanvas } from "../BrowserCanvas";
import {
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconClipboard,
  IconClose,
  IconCopy,
  IconGlobe,
  IconRefresh,
  IconStop,
} from "../icons";

interface BrowserSessionPanelProps {
  browserState: BrowserState | null;
  activeTask: BrowserTaskInfo | null;
  vncWsUrl: string | null;
  connectKey: number;
  busy: boolean;
  onTakeControl: () => Promise<void>;
  onDoneControl: () => Promise<void>;
  onStopSession: () => Promise<void>;
  onStartBrowser: () => Promise<void>;
  onNavigate: (action: "goto" | "back" | "forward" | "reload", url?: string) => Promise<void>;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const BrowserSessionPanel: React.FC<BrowserSessionPanelProps> = ({
  browserState,
  activeTask,
  vncWsUrl,
  connectKey,
  busy,
  onTakeControl,
  onDoneControl,
  onStopSession,
  onStartBrowser,
  onNavigate,
  onClose,
  onToast,
}) => {
  const [urlDraft, setUrlDraft] = useState(activeTask?.url || "");
  const isHumanControl = browserState?.mode === "HUMAN_TAKEOVER";

  useEffect(() => {
    if (activeTask?.url) {
      setUrlDraft(activeTask.url);
    }
  }, [activeTask?.url]);

  const domain = activeTask?.domain || (urlDraft ? (() => { try { return new URL(urlDraft).host; } catch { return "cloud-browser"; } })() : "cloud-browser");
  const statusLabel = isHumanControl
    ? "人工已接管 · 实时输入已解锁"
    : browserState?.mode === "SYNCING_STATE"
      ? "正在同步页面状态..."
      : "Agent 自动运行中 · 只读保护";

  const handleCopyUrl = async () => {
    const u = activeTask?.url || urlDraft;
    if (!u) return;
    try {
      await navigator.clipboard.writeText(u);
      onToast("已复制当前浏览器链接");
    } catch {
      onToast("已复制链接");
    }
  };

  const handleClipboardSync = async () => {
    try {
      const txt = await navigator.clipboard.readText();
      onToast(txt ? `设备剪贴板就绪（${txt.length} 字符）` : "设备剪贴板为空");
    } catch {
      onToast("已检查设备剪贴板");
    }
  };

  return (
    <section className="browser-session-panel" data-testid="browser-session-side-panel">
      {/* Exact Meta Muse BrowserSessionHeader */}
      <header className={`browser-session-header ${isHumanControl ? "in-control" : ""}`}>
        <div className="browser-header-left">
          <div className="browser-header-title" data-testid="browser-session-header-title">
            <IconGlobe size={16} />
            <span>{isHumanControl ? "你正在接管控制" : "浏览器会话"}</span>
          </div>
          <div className="browser-header-sub" data-testid="browser-session-header-subtitle">
            <span>
              {statusLabel} · {domain}
            </span>
            <button
              type="button"
              className="icon-btn-sm"
              style={{ width: 22, height: 22 }}
              title="复制链接"
              onClick={() => void handleCopyUrl()}
            >
              <IconCopy size={12} />
            </button>
          </div>
        </div>

        <div className="browser-header-actions">
          <button
            type="button"
            className="muse-btn sm subtle"
            title="设备剪贴板"
            onClick={() => void handleClipboardSync()}
          >
            <IconClipboard size={13} />
            <span>剪贴板</span>
          </button>

          <button
            type="button"
            className="muse-btn sm danger-ghost"
            data-testid="browser-stop-btn"
            disabled={busy}
            onClick={() => void onStopSession()}
          >
            <IconStop size={11} />
            <span>停止</span>
          </button>

          {isHumanControl ? (
            <button
              type="button"
              className="muse-btn sm success"
              data-testid="browser-done-control-btn"
              disabled={busy}
              onClick={() => void onDoneControl()}
            >
              <IconCheck size={13} />
              <span>完成并交还</span>
            </button>
          ) : (
            <button
              type="button"
              className="muse-btn sm primary"
              data-testid="browser-take-control-btn"
              disabled={busy}
              onClick={() => void onTakeControl()}
            >
              <span>接管浏览器</span>
            </button>
          )}

          <button
            type="button"
            className="icon-btn-sm"
            data-testid="browser-session-close-btn"
            title="关闭浏览器面板"
            onClick={onClose}
          >
            <IconClose size={15} />
          </button>
        </div>
      </header>

      {/* Browser Window Tabs & Navigation Bar */}
      <div className="browser-toolbar">
        <div className="browser-window-tab">
          <IconGlobe size={12} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            Browser window: {activeTask?.title || "Enterprise Cloud Chromium"}
          </span>
        </div>

        <div className="browser-nav-row">
          <button
            type="button"
            className="icon-btn-sm"
            title="后退"
            onClick={() => void onNavigate("back")}
          >
            <IconArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="前进"
            onClick={() => void onNavigate("forward")}
          >
            <IconArrowRight size={14} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="刷新"
            onClick={() => void onNavigate("reload")}
          >
            <IconRefresh size={14} />
          </button>
          <form
            className="browser-url-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (urlDraft.trim()) {
                void onNavigate("goto", urlDraft.trim());
              }
            }}
          >
            <input
              type="text"
              className="browser-url-input"
              placeholder="输入网址或搜索地址…"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
              data-testid="browser-url-input"
            />
          </form>
          {!vncWsUrl && (
            <button
              type="button"
              className="muse-btn sm primary"
              disabled={busy}
              onClick={() => void onStartBrowser()}
            >
              启动浏览器
            </button>
          )}
        </div>
      </div>

      {/* Live Interactive RFB/VNC Canvas */}
      <div className="browser-canvas-container">
        <BrowserCanvas vncWsUrl={vncWsUrl} interactive={isHumanControl} connectKey={connectKey} />
      </div>
    </section>
  );
};
