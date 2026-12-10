import React, { useEffect, useRef, useState } from "react";
import type { ThreadSummary } from "../apiClient";
import {
  IconArchive,
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconEdit,
  IconIncognito,
  IconMore,
  IconPin,
  IconPlus,
  IconSearch,
  IconTrash,
} from "../icons";
import { ResizeDivider } from "./ResizeDivider";

interface SideChatsDrawerProps {
  open: boolean;
  pinned: boolean;
  width: number;
  threads: ThreadSummary[];
  activeThreadId: string;
  onOpen: () => void;
  onClose: () => void;
  onTogglePinned: () => void;
  onResize: (nextWidth: number) => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (incognito?: boolean) => Promise<void>;
  onRenameThread: (threadId: string, title: string) => Promise<void>;
  onPinThread: (threadId: string, nextPinned: boolean) => Promise<void>;
  onArchiveThread: (threadId: string, archived: boolean) => Promise<void>;
  onDeleteThread: (threadId: string) => Promise<void>;
}

function formatRelTime(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export const SideChatsDrawer: React.FC<SideChatsDrawerProps> = ({
  open,
  pinned,
  width,
  threads,
  activeThreadId,
  onOpen,
  onClose,
  onTogglePinned,
  onResize,
  onSelectThread,
  onCreateThread,
  onRenameThread,
  onPinThread,
  onArchiveThread,
  onDeleteThread,
}) => {
  const [search, setSearch] = useState("");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [sideExpanded, setSideExpanded] = useState(true);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const optionsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!optionsOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (optionsRef.current && !optionsRef.current.contains(e.target as Node)) {
        setOptionsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [optionsOpen]);

  useEffect(() => {
    if (!open || pinned) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, pinned, onClose]);

  const query = search.trim().toLowerCase();
  const mainThread = threads.find((t) => t.is_main);
  const activeSides = threads.filter(
    (t) => !t.is_main && !t.archived && (!query || t.title.toLowerCase().includes(query)),
  );
  const archivedSides = threads.filter(
    (t) => !t.is_main && t.archived && (!query || t.title.toLowerCase().includes(query)),
  );

  const commitRename = async (id: string) => {
    const val = renameDraft.trim();
    setRenamingId(null);
    if (val) {
      await onRenameThread(id, val);
    }
  };

  if (!open && !pinned) {
    return (
      <button
        type="button"
        className="side-chats-edge-handle"
        data-testid="hatch-side-chats-open-drag-handle"
        onClick={onOpen}
        title="展开对话列表"
        aria-label="展开对话列表"
      >
        <span className="side-chats-edge-pill" />
      </button>
    );
  }

  return (
    <>
      {!pinned && <div className="side-chats-backdrop" onClick={onClose} />}
      <div
        className="hatch-side-chats-panel-shell"
        data-testid="hatch-side-chats-panel-shell"
        data-hatch-side-chats-panel-pinned={pinned ? "true" : "false"}
        style={{ width }}
      >
        {/* Top search + ... options */}
        <div className="side-chats-header" ref={optionsRef}>
          <div className="side-chats-search-box">
            <IconSearch size={14} />
            <input
              type="text"
              className="side-chats-search-input"
              placeholder="搜索对话与消息..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="hatch-side-chats-search-input"
            />
          </div>
          <button
            type="button"
            className="icon-btn-sm"
            data-testid="hatch-side-chats-options"
            onClick={() => setOptionsOpen((v) => !v)}
            title="对话面板选项"
          >
            <IconMore size={16} />
          </button>

          {optionsOpen && (
            <div className="side-chats-options-menu" data-testid="hatch-side-chats-options-menu">
              <button
                type="button"
                className="popover-item"
                data-testid="hatch-keep-chat-panel-visible"
                onClick={() => {
                  onTogglePinned();
                  setOptionsOpen(false);
                }}
              >
                <span>保持对话面板常驻</span>
                {pinned && <IconCheck size={14} />}
              </button>
              <button
                type="button"
                className="popover-item"
                data-testid="hatch-show-archived-chats"
                onClick={() => {
                  setShowArchived((v) => !v);
                  setOptionsOpen(false);
                }}
              >
                <span>{showArchived ? "返回活跃对话" : "查看已归档对话"}</span>
                {archivedSides.length > 0 && (
                  <span className="kbd-pill">{archivedSides.length}</span>
                )}
              </button>
            </div>
          )}
        </div>

        {/* Body */}
        <div className="side-chats-body">
          {showArchived ? (
            <>
              <div className="archived-header-bar">
                <button
                  type="button"
                  className="icon-btn-sm"
                  data-testid="hatch-archived-back"
                  onClick={() => setShowArchived(false)}
                  title="返回对话列表"
                >
                  <IconArrowLeft size={15} />
                </button>
                <span>已归档对话 ({archivedSides.length})</span>
              </div>
              {archivedSides.length === 0 ? (
                <div style={{ padding: "18px 10px", fontSize: 13, color: "var(--text-tertiary)", textAlign: "center" }}>
                  暂无已归档对话
                </div>
              ) : (
                archivedSides.map((t) => (
                  <div
                    key={t.id}
                    className={`hatch-nav-row ${activeThreadId === t.id ? "active" : ""}`}
                    data-testid={`archived-thread-row-${t.id}`}
                    onClick={() => onSelectThread(t.id)}
                  >
                    <span className="nav-row-title">{t.title}</span>
                    <button
                      type="button"
                      className="muse-btn sm subtle"
                      data-testid={`unarchive-thread-${t.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onArchiveThread(t.id, false);
                      }}
                    >
                      取消归档
                    </button>
                  </div>
                ))
              )}
            </>
          ) : (
            <>
              {/* Pinned Main Chat */}
              {mainThread && (!query || mainThread.title.toLowerCase().includes(query) || "main chat".includes(query)) && (
                <div
                  className={`hatch-nav-row ${activeThreadId === mainThread.id ? "active" : ""}`}
                  data-testid="hatch-thread-main"
                  onClick={() => {
                    onSelectThread(mainThread.id);
                    if (!pinned) onClose();
                  }}
                >
                  {mainThread.unread_count > 0 && <span className="nav-row-dot" />}
                  <span className="nav-row-title">{mainThread.title || "主对话"}</span>
                  <span className="nav-row-time">{formatRelTime(mainThread.updated_at)}</span>
                </div>
              )}

              {/* Collapsible Side Chats Section Header with inline + button */}
              <div className="side-chats-section-head">
                <button
                  type="button"
                  className="side-chats-section-toggle"
                  onClick={() => setSideExpanded((v) => !v)}
                >
                  {sideExpanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                  <span>子对话 · Side chats</span>
                </button>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    data-testid="new-incognito-chat"
                    title="新建无痕对话（不写入记忆）"
                    aria-label="新建无痕对话"
                    onClick={() => {
                      void onCreateThread(true);
                      if (!pinned) onClose();
                    }}
                  >
                    <IconIncognito size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    data-testid="hatch-chat-compose"
                    title="新建子对话"
                    aria-label="新建子对话"
                    onClick={() => {
                      void onCreateThread(false);
                      if (!pinned) onClose();
                    }}
                  >
                    <IconPlus size={15} />
                  </button>
                </div>
              </div>

              {sideExpanded &&
                (activeSides.length === 0 ? (
                  <div style={{ padding: "10px 10px", fontSize: 12, color: "var(--text-tertiary)" }}>
                    点击右上角 + 创建子对话，共享同一台云电脑工作区。
                  </div>
                ) : (
                  activeSides.map((t) => (
                    <div
                      key={t.id}
                      className={`hatch-nav-row ${activeThreadId === t.id ? "active" : ""}`}
                      data-testid={`hatch-thread-${t.id}`}
                      onClick={() => {
                        if (renamingId === t.id) return;
                        onSelectThread(t.id);
                        if (!pinned) onClose();
                      }}
                    >
                      {t.pinned && <IconPin size={12} />}
                      {t.incognito && <IconIncognito size={12} />}
                      {renamingId === t.id ? (
                        <input
                          autoFocus
                          className="nav-row-rename-input"
                          data-testid={`rename-input-${t.id}`}
                          value={renameDraft}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => void commitRename(t.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void commitRename(t.id);
                            } else if (e.key === "Escape") {
                              setRenamingId(null);
                            }
                          }}
                        />
                      ) : (
                        <>
                          <span className="nav-row-title">{t.title}</span>
                          <span className="nav-row-time">{formatRelTime(t.updated_at)}</span>
                          <div className="nav-row-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className="nav-row-action-btn"
                              title="重命名"
                              data-testid={`rename-thread-${t.id}`}
                              onClick={() => {
                                setRenamingId(t.id);
                                setRenameDraft(t.title);
                              }}
                            >
                              <IconEdit size={13} />
                            </button>
                            <button
                              type="button"
                              className="nav-row-action-btn"
                              title={t.pinned ? "取消置顶" : "置顶"}
                              data-testid={`pin-thread-${t.id}`}
                              onClick={() => void onPinThread(t.id, !t.pinned)}
                            >
                              <IconPin size={13} />
                            </button>
                            <button
                              type="button"
                              className="nav-row-action-btn"
                              title="归档"
                              data-testid={`archive-thread-${t.id}`}
                              onClick={() => void onArchiveThread(t.id, true)}
                            >
                              <IconArchive size={13} />
                            </button>
                            <button
                              type="button"
                              className="nav-row-action-btn danger"
                              title="删除"
                              data-testid={`delete-thread-${t.id}`}
                              onClick={() => void onDeleteThread(t.id)}
                            >
                              <IconTrash size={13} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ))
                ))}
            </>
          )}
        </div>
      </div>
      {pinned && (
        <ResizeDivider
          ariaLabel="调整子对话面板宽度"
          onDelta={(dx) => onResize(Math.max(240, Math.min(420, width + dx)))}
        />
      )}
    </>
  );
};
