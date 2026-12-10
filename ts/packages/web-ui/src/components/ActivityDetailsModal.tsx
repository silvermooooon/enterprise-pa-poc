import React, { useEffect, useMemo, useState } from "react";
import type { ActivityRunWithSubagents, ActivityStep, SubAgentWorker, WorkerStep } from "../apiClient";
import {
  IconCheck,
  IconClose,
  IconFile,
  IconGlobe,
  IconSearch,
  IconSparkles,
  IconStop,
  IconTerminal,
} from "../icons";
import { MarkdownView } from "../MarkdownView";

type SelectedItem =
  | { kind: "summary" }
  | { kind: "main_step"; step: ActivityStep }
  | { kind: "worker_step"; worker: SubAgentWorker; step: WorkerStep };

interface ActivityDetailsModalProps {
  activity: ActivityRunWithSubagents | null;
  onClose: () => void;
  onStopWorker: (workerId: string) => Promise<void>;
}

function statusBadgeMeta(status: ActivityRunWithSubagents["status"]): { cls: string; label: string } {
  switch (status) {
    case "running":
      return { cls: "working", label: "进行中" };
    case "completed":
      return { cls: "success", label: "已完成" };
    case "stopped":
      return { cls: "neutral", label: "已停止" };
    case "failed":
      return { cls: "error", label: "失败" };
  }
}

function formatTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function renderStepIcon(step: WorkerStep): React.ReactNode {
  if (step.status === "running") {
    return <span className="activity-spinner-dot" aria-hidden="true" />;
  }
  switch (step.kind) {
    case "web_search":
      return <IconSearch size={13} />;
    case "web_fetch":
      return <IconFile size={13} />;
    case "browser":
      return <IconGlobe size={13} />;
    case "steered":
      return <IconSparkles size={13} />;
    case "stopped":
      return <IconStop size={12} />;
    default:
      return <IconTerminal size={13} />;
  }
}

export const ActivityDetailsModal: React.FC<ActivityDetailsModalProps> = ({
  activity,
  onClose,
  onStopWorker,
}) => {
  const [selectionKey, setSelectionKey] = useState<string>("summary");

  // Auto-select sensible default when opening a different activity
  useEffect(() => {
    if (!activity) return;
    if (activity.status === "completed") {
      setSelectionKey("summary");
    } else {
      const firstWorker = activity.subagents[0];
      const latestStep = firstWorker?.steps[firstWorker.steps.length - 1];
      if (latestStep) {
        setSelectionKey(`wstep:${latestStep.id}`);
      } else {
        setSelectionKey("summary");
      }
    }
  }, [activity?.id]);

  // Escape closes modal
  useEffect(() => {
    if (!activity) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activity, onClose]);

  const selected: SelectedItem = useMemo(() => {
    if (!activity || selectionKey === "summary") {
      return { kind: "summary" };
    }
    if (selectionKey.startsWith("mstep:")) {
      const id = selectionKey.slice(6);
      const found = activity.main_steps.find((s) => s.id === id);
      if (found) {
        if (found.kind === "completed") return { kind: "summary" };
        return { kind: "main_step", step: found };
      }
    }
    if (selectionKey.startsWith("wstep:")) {
      const id = selectionKey.slice(6);
      for (const w of activity.subagents) {
        const found = w.steps.find((s) => s.id === id);
        if (found) return { kind: "worker_step", worker: w, step: found };
      }
    }
    return { kind: "summary" };
  }, [activity, selectionKey]);

  if (!activity) return null;

  const badge = statusBadgeMeta(activity.status);
  const runningWorkers = activity.subagents.filter((w) => w.status === "running");
  const allSources = activity.sources ?? [];

  return (
    <div
      className="modal-backdrop activity-modal-backdrop"
      data-testid="activity-details-modal"
      onClick={onClose}
    >
      <div className="activity-modal-card" onClick={(e) => e.stopPropagation()}>
        {/* Modal Header */}
        <header className="activity-modal-header">
          <div className="activity-modal-header-left">
            <span className={`status-pill ${badge.cls}`} data-testid="activity-modal-status">
              {activity.status === "running" && <span className="pulse-dot-inline" />}
              {badge.label}
            </span>
            <h2 className="activity-modal-title" data-testid="activity-modal-title">
              {activity.title}
            </h2>
          </div>
          <div className="activity-modal-header-actions">
            {runningWorkers.length > 0 && (
              <button
                type="button"
                className="muse-btn sm danger-ghost"
                data-testid="activity-modal-stop-btn"
                onClick={async () => {
                  for (const rw of runningWorkers) {
                    await onStopWorker(rw.id);
                  }
                }}
              >
                <IconStop size={12} /> 停止任务
              </button>
            )}
            <button
              type="button"
              className="icon-btn-sm"
              data-testid="activity-modal-close"
              onClick={onClose}
              aria-label="关闭活动详情"
            >
              <IconClose size={16} />
            </button>
          </div>
        </header>

        {/* 2-Column Frosted Body */}
        <div className="activity-modal-body">
          {/* Left Timeline Column */}
          <nav className="activity-timeline-col" aria-label="执行时间线">
            {/* MAIN Lane */}
            <div className="activity-lane-group" data-testid="activity-modal-main-section">
              <div className="activity-lane-heading">主代理 · MAIN</div>
              <div className="activity-lane-rail">
                {activity.main_steps.map((ms) => {
                  const key = ms.kind === "completed" ? "summary" : `mstep:${ms.id}`;
                  const active = selectionKey === key;
                  return (
                    <button
                      key={ms.id}
                      type="button"
                      className={`activity-step-row ${active ? "active" : ""}`}
                      data-testid={ms.kind === "completed" ? "activity-modal-summary-tab" : `activity-modal-mstep-${ms.id}`}
                      onClick={() => setSelectionKey(key)}
                    >
                      <span className={`activity-step-icon ${ms.status}`}>
                        {ms.kind === "completed" ? (
                          <IconCheck size={12} />
                        ) : ms.kind === "stopped" ? (
                          <IconStop size={10} />
                        ) : (
                          <span className="activity-step-dot" />
                        )}
                      </span>
                      <span className="activity-step-text">
                        <span className="activity-step-title">
                          {ms.kind === "completed" ? "已完成 · 摘要" : ms.title}
                        </span>
                        <span className="activity-step-time">{formatTime(ms.timestamp)}</span>
                      </span>
                    </button>
                  );
                })}
                {activity.status === "running" && (
                  <div className="activity-step-shimmer">
                    <span className="activity-spinner-dot" />
                    <span>正在协调子智能体生成结论…</span>
                  </div>
                )}
              </div>
            </div>

            {/* SUBAGENT 01, 02, ... Lanes */}
            {activity.subagents.map((w) => (
              <div
                key={w.id}
                className="activity-lane-group"
                data-testid={`activity-modal-subagent-${w.subagent_index}`}
              >
                <div className="activity-lane-heading">
                  <span>{w.subagent_label}</span>
                  <span className={`activity-lane-badge ${w.status}`}>
                    {w.status === "running"
                      ? "运行中"
                      : w.status === "completed"
                        ? "已完成"
                        : w.status === "stopped"
                          ? "已停止"
                          : "失败"}
                  </span>
                </div>
                <div className="activity-lane-rail">
                  {w.steps.length === 0 ? (
                    <div className="activity-step-shimmer">
                      <span className="activity-spinner-dot" />
                      <span>正在准备执行步骤…</span>
                    </div>
                  ) : (
                    w.steps.map((st) => {
                      const key = `wstep:${st.id}`;
                      const active = selectionKey === key;
                      return (
                        <button
                          key={st.id}
                          type="button"
                          className={`activity-step-row ${active ? "active" : ""}`}
                          data-testid={`activity-modal-step-${st.id}`}
                          data-step-kind={st.kind}
                          onClick={() => setSelectionKey(key)}
                        >
                          <span className={`activity-step-icon ${st.status}`}>{renderStepIcon(st)}</span>
                          <span className="activity-step-text">
                            <span className="activity-step-title">{st.title}</span>
                            <span className="activity-step-time">
                              {st.kind}
                              {typeof st.latency_ms === "number" ? ` · ${st.latency_ms}ms` : ""}
                            </span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ))}
          </nav>

          {/* Right Rich Detail Column */}
          <section className="activity-detail-col" data-testid="activity-modal-detail">
            {selected.kind === "summary" && (
              <div className="activity-detail-inner" data-testid="activity-modal-summary-view">
                <div className="activity-detail-head">
                  <h3>摘要</h3>
                  <span className="activity-detail-meta">
                    {activity.subagents.length} 个子智能体 · {allSources.length} 个来源
                  </span>
                </div>
                {activity.summary ? (
                  <div className="activity-summary-prose">
                    <MarkdownView text={activity.summary} />
                  </div>
                ) : (
                  <div className="activity-empty-hint">
                    {activity.status === "running"
                      ? `子智能体正在执行中（${activity.subtitle}），完成后将在此生成结构化摘要。`
                      : `当前状态：${activity.subtitle}`}
                  </div>
                )}

                {allSources.length > 0 && (
                  <div className="activity-sources-block">
                    <div className="activity-subhead">参考来源 ({allSources.length})</div>
                    <div className="websearch-source-list">
                      {allSources.map((src, idx) => (
                        <a
                          key={`${src.url}-${idx}`}
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="websearch-source-card"
                        >
                          <div className="websearch-source-top">
                            <span className="websearch-domain-pill">
                              <IconGlobe size={11} />
                              {src.domain}
                            </span>
                            {src.published_at && (
                              <span className="websearch-pub-date">{src.published_at}</span>
                            )}
                          </div>
                          <div className="websearch-source-title">{src.title}</div>
                          {src.snippet && <div className="websearch-source-snippet">{src.snippet}</div>}
                        </a>
                      ))}
                    </div>
                  </div>
                )}

                {activity.created_files && activity.created_files.length > 0 && (
                  <div className="activity-sources-block">
                    <div className="activity-subhead">生成文件</div>
                    <div className="activity-files-chips">
                      {activity.created_files.map((fp) => (
                        <span key={fp} className="activity-file-chip">
                          <IconFile size={12} /> {fp}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {selected.kind === "main_step" && (
              <div className="activity-detail-inner">
                <div className="activity-detail-head">
                  <h3>{selected.step.title}</h3>
                  <span className="activity-detail-meta">{formatTime(selected.step.timestamp)}</span>
                </div>
                {selected.step.subtitle && (
                  <p className="activity-detail-sub">{selected.step.subtitle}</p>
                )}
                {selected.step.detail && (
                  <pre className="activity-detail-pre">{selected.step.detail}</pre>
                )}
              </div>
            )}

            {selected.kind === "worker_step" && selected.step.kind === "web_search" && (
              <div className="activity-detail-inner" data-testid="activity-modal-websearch-view">
                <div className="hatch-websearch-card">
                  <div className="hatch-websearch-header">
                    <div className="hatch-websearch-query">
                      <IconSearch size={15} />
                      <span>
                        已搜索 “{selected.step.query || selected.step.title}” ·{" "}
                        {selected.step.sources?.length ?? 0} 个来源
                      </span>
                    </div>
                    {typeof selected.step.latency_ms === "number" && (
                      <span className="activity-detail-meta">{selected.step.latency_ms}ms</span>
                    )}
                  </div>

                  {selected.step.sources && selected.step.sources.length > 0 && (
                    <div className="websearch-domain-strip">
                      {[...new Set(selected.step.sources.map((s) => s.domain))].map((dom) => (
                        <span key={dom} className="websearch-domain-pill">
                          <IconGlobe size={11} />
                          {dom}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="websearch-source-list">
                    {(selected.step.sources ?? []).map((src, idx) => (
                      <a
                        key={`${src.url}-${idx}`}
                        href={src.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="websearch-source-card"
                      >
                        <div className="websearch-source-top">
                          <span className="websearch-domain-pill">
                            <IconGlobe size={11} />
                            {src.domain}
                          </span>
                          {src.published_at && (
                            <span className="websearch-pub-date">{src.published_at}</span>
                          )}
                        </div>
                        <div className="websearch-source-title">{src.title}</div>
                        {src.snippet && <div className="websearch-source-snippet">{src.snippet}</div>}
                      </a>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {selected.kind === "worker_step" && selected.step.kind === "web_fetch" && (
              <div className="activity-detail-inner" data-testid="activity-modal-webfetch-view">
                <div className="hatch-webfetch-card">
                  <div className="activity-detail-head">
                    <h3>已抓取页面</h3>
                    {typeof selected.step.latency_ms === "number" && (
                      <span className="activity-detail-meta">{selected.step.latency_ms}ms</span>
                    )}
                  </div>
                  <div className="webfetch-meta-grid">
                    <div className="webfetch-meta-row">
                      <span className="webfetch-k">标题</span>
                      <span className="webfetch-v">
                        {selected.step.fetched_page?.title || selected.step.title}
                      </span>
                    </div>
                    <div className="webfetch-meta-row">
                      <span className="webfetch-k">来源域名</span>
                      <span className="webfetch-v">
                        {selected.step.fetched_page?.domain || "—"}
                      </span>
                    </div>
                    <div className="webfetch-meta-row">
                      <span className="webfetch-k">URL</span>
                      <a
                        href={selected.step.fetched_page?.final_url || selected.step.url || "#"}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="webfetch-url-link"
                      >
                        {selected.step.fetched_page?.final_url || selected.step.url}
                      </a>
                    </div>
                    <div className="webfetch-meta-row">
                      <span className="webfetch-k">抓取时间 / 总行数</span>
                      <span className="webfetch-v">
                        {formatTime(selected.step.fetched_page?.fetched_at || selected.step.completed_at)} ·{" "}
                        {selected.step.fetched_page?.total_lines ?? 0} 行
                      </span>
                    </div>
                  </div>
                  <div className="activity-subhead" style={{ marginTop: 14 }}>
                    正文摘录
                  </div>
                  <div className="webfetch-excerpt-box">
                    <MarkdownView
                      text={selected.step.detail || selected.step.fetched_page?.excerpt || selected.step.subtitle || ""}
                    />
                  </div>
                </div>
              </div>
            )}

            {selected.kind === "worker_step" &&
              selected.step.kind !== "web_search" &&
              selected.step.kind !== "web_fetch" && (
                <div className="activity-detail-inner">
                  <div className="activity-detail-head">
                    <h3>{selected.step.title}</h3>
                    <span className="activity-detail-meta">
                      {selected.worker.subagent_label} · {selected.step.kind}
                      {typeof selected.step.latency_ms === "number" ? ` · ${selected.step.latency_ms}ms` : ""}
                    </span>
                  </div>
                  {selected.step.subtitle && (
                    <p className="activity-detail-sub">{selected.step.subtitle}</p>
                  )}
                  {selected.step.detail && (
                    <pre className="activity-detail-pre">{selected.step.detail}</pre>
                  )}
                </div>
              )}
          </section>
        </div>
      </div>
    </div>
  );
};
