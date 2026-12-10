import React, { useEffect, useRef, useState } from "react";
import type { RuntimeSettings, SpaceRecord } from "../apiClient";
import {
  AgentOrbAvatar,
  IconChat,
  IconConnections,
  IconGoals,
  IconKeyboard,
  IconLibrary,
  IconMore,
  IconSearch,
  IconSettings,
} from "../icons";

export type ActiveNavRoute = "chat" | "goals" | "library" | "connections" | "space";

interface DockRailProps {
  activeNav: ActiveNavRoute;
  activeSpaceId?: string | null;
  chatCollapsed: boolean;
  hasChatNotification: boolean;
  hasAttention: boolean;
  agentOrbStatus: "idle" | "working" | "attention" | "suspended";
  spaces: SpaceRecord[];
  vmDriver: string;
  settings: RuntimeSettings | null;
  onRestoreChat: () => void;
  onClickChat: () => void;
  onOpenSearch: () => void;
  onOpenRoute: (route: "goals" | "library" | "connections") => void;
  onOpenSpace: (space: SpaceRecord) => void;
  onSwitchProvider: (provider: "mock" | "openai") => void;
  onOpenShortcuts: () => void;
  onOpenSettings: () => void;
}

function spaceMonogram(name: string): string {
  const clean = name.replace(/\.(html|md)$/i, "").trim();
  const words = clean.split(/[-_\s]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase() || "SP";
}

export const DockRail: React.FC<DockRailProps> = ({
  activeNav,
  activeSpaceId,
  chatCollapsed,
  hasChatNotification,
  hasAttention,
  agentOrbStatus,
  spaces,
  vmDriver,
  settings,
  onRestoreChat,
  onClickChat,
  onOpenSearch,
  onOpenRoute,
  onOpenSpace,
  onSwitchProvider,
  onOpenShortcuts,
  onOpenSettings,
}) => {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onEsc);
    };
  }, [moreOpen]);

  const pinnedSpaces = spaces.slice(0, 3);
  const driverLabel = vmDriver.toLowerCase().includes("firecracker") ? "AWS Firecracker" : "Apple VZ";

  return (
    <aside className="hatch-dock-rail" data-testid="hatch-dock-rail" aria-label="主导航栏">
      {/* Top Slot (72px): Compact clickable Agent Avatar when Chat is collapsed */}
      <div className="dock-top-slot">
        {chatCollapsed ? (
          <button
            type="button"
            className="dock-restore-avatar-btn"
            onClick={onRestoreChat}
            title="恢复对话视图"
            data-testid="hatch-dock-restore-chat"
          >
            <AgentOrbAvatar size={30} status={agentOrbStatus} />
          </button>
        ) : (
          <div className="dock-brand-mark" title="Enterprise PA 云电脑助理">
            <AgentOrbAvatar size={26} status={agentOrbStatus} />
          </div>
        )}
      </div>

      {/* Centered Primary Navigation Stack */}
      <nav className="dock-nav-stack">
        <div className="dock-tile-wrap">
          <button
            type="button"
            className={`dock-tile ${activeNav === "chat" ? "active" : ""}`}
            data-testid="hatch-nav-chat"
            onClick={onClickChat}
            aria-label="对话"
          >
            <IconChat size={21} />
            {(hasChatNotification || hasAttention) && (
              <span
                className={`dock-badge-dot ${hasAttention ? "attention" : ""}`}
                data-testid="hatch-dock-chat-notification-badge"
              />
            )}
          </button>
          <span className="dock-tooltip">
            对话 / Chat <span className="kbd-pill">⌘J</span>
          </span>
        </div>

        <div className="dock-tile-wrap">
          <button
            type="button"
            className="dock-tile"
            data-testid="hatch-nav-search"
            onClick={onOpenSearch}
            aria-label="搜索"
          >
            <IconSearch size={21} />
          </button>
          <span className="dock-tooltip">
            快速搜索 <span className="kbd-pill">⌘K</span>
          </span>
        </div>

        <div className="dock-tile-wrap">
          <button
            type="button"
            className={`dock-tile ${activeNav === "goals" ? "active" : ""}`}
            data-testid="hatch-nav-goals"
            onClick={() => onOpenRoute("goals")}
            aria-label="目标与定时"
          >
            <IconGoals size={21} />
          </button>
          <span className="dock-tooltip">目标与定时 / Goals</span>
        </div>

        <div className="dock-tile-wrap">
          <button
            type="button"
            className={`dock-tile ${activeNav === "library" ? "active" : ""}`}
            data-testid="hatch-nav-library"
            onClick={() => onOpenRoute("library")}
            aria-label="资料库"
          >
            <IconLibrary size={21} />
          </button>
          <span className="dock-tooltip">资料库 / Library</span>
        </div>

        <div className="dock-tile-wrap">
          <button
            type="button"
            className={`dock-tile ${activeNav === "connections" ? "active" : ""}`}
            data-testid="hatch-nav-connections"
            onClick={() => onOpenRoute("connections")}
            aria-label="连接器"
          >
            <IconConnections size={21} />
          </button>
          <span className="dock-tooltip">连接器与保险库</span>
        </div>

        {pinnedSpaces.length > 0 && (
          <>
            <div className="dock-sep" />
            {pinnedSpaces.map((sp) => (
              <div className="dock-tile-wrap" key={sp.id}>
                <button
                  type="button"
                  className={`dock-space-monogram ${activeNav === "space" && activeSpaceId === sp.id ? "active" : ""}`}
                  onClick={() => onOpenSpace(sp)}
                  data-testid={`hatch-dock-space-${sp.name}`}
                  aria-label={sp.name}
                >
                  {spaceMonogram(sp.name)}
                </button>
                <span className="dock-tooltip">空间 · {sp.name}</span>
              </div>
            ))}
          </>
        )}
      </nav>

      {/* Bottom Utilities (min-height: 125px) */}
      <div className="dock-bottom" ref={moreRef}>
        <div className="dock-tile-wrap">
          <button
            type="button"
            className={`dock-tile ${moreOpen ? "active" : ""}`}
            data-testid="hatch-dock-more"
            onClick={() => setMoreOpen((v) => !v)}
            aria-label="更多与设置"
          >
            <IconMore size={20} />
          </button>
          {!moreOpen && <span className="dock-tooltip">更多与设置</span>}
        </div>

        {moreOpen && (
          <div className="dock-more-popover" data-testid="hatch-dock-more-popover">
            <div className="popover-section-label">算力与模型引擎</div>
            <div className="popover-vm-card">
              <div className="popover-vm-row">
                <span style={{ color: "var(--text-secondary)" }}>虚拟化后端</span>
                <span className="popover-vm-chip">{driverLabel}</span>
              </div>
              <div className="popover-vm-row">
                <span style={{ color: "var(--text-secondary)" }}>当前模型</span>
                <span style={{ fontWeight: 600 }}>{settings?.model ?? "mock-react-v1"}</span>
              </div>
              <div className="popover-inline-switch">
                <button
                  type="button"
                  className={`popover-switch-btn ${(settings?.provider ?? "mock") === "mock" ? "active" : ""}`}
                  onClick={() => onSwitchProvider("mock")}
                >
                  MockLLM
                </button>
                <button
                  type="button"
                  className={`popover-switch-btn ${settings?.provider === "openai" ? "active" : ""}`}
                  onClick={() => {
                    if (settings?.has_api_key) {
                      onSwitchProvider("openai");
                    } else {
                      setMoreOpen(false);
                      onOpenSettings();
                    }
                  }}
                >
                  OpenAI GPT-6
                </button>
              </div>
            </div>

            <button
              type="button"
              className="popover-item"
              onClick={() => {
                setMoreOpen(false);
                onOpenShortcuts();
              }}
            >
              <span className="popover-item-left">
                <IconKeyboard size={16} />
                <span>快捷键 / Shortcuts</span>
              </span>
              <span className="kbd-pill">⌘/</span>
            </button>

            <div className="popover-divider" />

            <button
              type="button"
              className="popover-item"
              data-testid="hatch-menu-open-settings"
              onClick={() => {
                setMoreOpen(false);
                onOpenSettings();
              }}
            >
              <span className="popover-item-left">
                <IconSettings size={16} />
                <span>设置 / Settings</span>
              </span>
              <span className="kbd-pill">⌘,</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
};
