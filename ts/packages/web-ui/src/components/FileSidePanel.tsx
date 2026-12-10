import React, { useEffect, useState } from "react";
import {
  IconCheck,
  IconClose,
  IconCopy,
  IconDownload,
  IconFile,
  IconMaximize,
  IconMinimize,
  IconTrash,
} from "../icons";
import { MarkdownView } from "../MarkdownView";

interface FileSidePanelProps {
  filePath: string;
  fileName: string;
  content: string;
  loading: boolean;
  maximized: boolean;
  previewUrl?: string;
  onToggleMaximize: () => void;
  onSave: (path: string, nextContent: string) => Promise<void>;
  onDelete: (path: string) => Promise<void>;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const FileSidePanel: React.FC<FileSidePanelProps> = ({
  filePath,
  fileName,
  content,
  loading,
  maximized,
  previewUrl,
  onToggleMaximize,
  onSave,
  onDelete,
  onClose,
  onToast,
}) => {
  const isHtml = /\.html?$/i.test(fileName);
  const isMd = /\.(md|markdown)$/i.test(fileName);
  const isJson = /\.json$/i.test(fileName);

  const [mode, setMode] = useState<"preview" | "source">(isHtml || isMd ? "preview" : "source");
  const [draft, setDraft] = useState(content);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(content);
    setMode(isHtml || isMd ? "preview" : "source");
  }, [filePath, content, isHtml, isMd]);

  const dirty = draft !== content;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(draft);
      onToast("已复制文件内容");
    } catch {
      onToast("已复制");
    }
  };

  const handleDownload = () => {
    const blob = new Blob([draft], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(filePath, draft);
      onToast(`已保存 ${fileName} 到云电脑`);
    } finally {
      setSaving(false);
    }
  };

  const prettyJson = (() => {
    if (!isJson) return draft;
    try {
      return JSON.stringify(JSON.parse(draft), null, 2);
    } catch {
      return draft;
    }
  })();

  return (
    <section className="browser-session-panel" data-testid="hatch-file-panel">
      <header className="split-panel-header">
        <div className="split-header-title-wrap">
          <div className="file-card-badge" style={{ width: 34, height: 34, borderRadius: 10 }}>
            <IconFile size={16} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="split-header-title" data-testid="hatch-file-panel-name">
              {fileName}
            </div>
            <div className="split-header-sub">{filePath}</div>
          </div>
        </div>

        <div className="split-header-actions">
          <div
            className="segmented-tabs"
            style={{ margin: 0, gridTemplateColumns: "1fr 1fr", width: 128 }}
          >
            <button
              type="button"
              className={`segmented-tab-btn ${mode === "preview" ? "active" : ""}`}
              data-testid="file-mode-preview"
              style={{ padding: "4px 6px", fontSize: 12 }}
              onClick={() => setMode("preview")}
            >
              预览
            </button>
            <button
              type="button"
              className={`segmented-tab-btn ${mode === "source" ? "active" : ""}`}
              data-testid="file-mode-source"
              style={{ padding: "4px 6px", fontSize: 12 }}
              onClick={() => setMode("source")}
            >
              源码
            </button>
          </div>

          {mode === "source" && dirty && (
            <button
              type="button"
              className="muse-btn sm primary"
              data-testid="file-save-btn"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <IconCheck size={13} />
              <span>{saving ? "保存中…" : "保存"}</span>
            </button>
          )}

          <button type="button" className="icon-btn-sm" title="复制内容" onClick={() => void handleCopy()}>
            <IconCopy size={15} />
          </button>
          <button type="button" className="icon-btn-sm" title="下载文件" onClick={handleDownload}>
            <IconDownload size={15} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="hatch-panel-maximize"
            title={maximized ? "恢复分屏" : "全屏展开"}
            onClick={onToggleMaximize}
          >
            {maximized ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="删除文件"
            onClick={() => void onDelete(filePath)}
          >
            <IconTrash size={15} />
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="hatch-file-panel-close"
            title="关闭文件面板"
            onClick={onClose}
          >
            <IconClose size={15} />
          </button>
        </div>
      </header>

      <div className="split-panel-body">
        {loading ? (
          <div style={{ color: "var(--text-secondary)", fontSize: 14 }}>正在从安全微虚拟机读取文件内容…</div>
        ) : mode === "preview" ? (
          isHtml ? (
            previewUrl ? (
              <iframe
                src={previewUrl}
                title={fileName}
                className="space-preview-iframe"
                sandbox="allow-same-origin allow-scripts"
              />
            ) : (
              <iframe
                srcDoc={draft}
                title={fileName}
                className="space-preview-iframe"
                sandbox="allow-same-origin"
              />
            )
          ) : isMd ? (
            <div className="muse-card" style={{ padding: 20 }}>
              <MarkdownView text={draft} />
            </div>
          ) : (
            <div className="md-code-block">
              <div className="md-code-head">
                <span>{fileName}</span>
                <button type="button" className="md-copy-btn" onClick={() => void handleCopy()}>
                  复制
                </button>
              </div>
              <pre className="md-pre">
                <code>{prettyJson}</code>
              </pre>
            </div>
          )
        ) : (
          <textarea
            className="file-source-editor"
            data-testid="file-source-editor"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
          />
        )}
      </div>
    </section>
  );
};
