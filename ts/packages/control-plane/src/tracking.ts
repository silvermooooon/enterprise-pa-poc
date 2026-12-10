import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { EventInbox } from "./inbox.ts";
import type { SandboxdClient } from "./index.ts";
import { HttpError, TRACKING_DIR, TRACKING_INDEX_PATH, type MemoryManager } from "./memory.ts";
import type { OutboxDisposition, OutboxRecord, QuietOutbox } from "./outbox.ts";

/**
 * Major #5 SSRF Defense: Validate tracker URL targets before execution.
 * Rejects non-HTTP(S) schemes, loopback, link-local / cloud IMDS (169.254.0.0/16),
 * RFC1918 private ranges, IPv6 ULA/loopback, and localhost/*.local hostnames.
 */
export function validateSafeTrackerUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HttpError(400, `Invalid tracker URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, `SSRF blocked: unsupported URL scheme ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1"
  ) {
    throw new HttpError(400, `SSRF blocked: forbidden host ${host}`);
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map(Number);
    const [a, b] = parts;
    const isPrivateOrReserved =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
    if (isPrivateOrReserved) {
      throw new HttpError(400, `SSRF blocked: private/reserved IPv4 ${host}`);
    }
  } else if (ipVersion === 6) {
    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:127.") ||
      host.startsWith("::ffff:10.") ||
      host.startsWith("::ffff:169.254.") ||
      host.startsWith("::ffff:192.168.")
    ) {
      throw new HttpError(400, `SSRF blocked: private/reserved IPv6 ${host}`);
    }
  }
  return parsed;
}

export type TrackingKind = "tracking" | "goal";
export type TrackingStatus = "active" | "needs_attention" | "paused" | "completed";
export type GoalCategory = "productivity" | "career" | "finance" | "health" | "interests" | "custom";
export type TrackerCheckType = "file" | "command" | "url" | "prompt";
export type NotifyPolicy = "change_only" | "always" | "threshold";

export interface TrackingTimelineEntry {
  id: string;
  ts: string;
  kind: "created" | "check" | "change" | "suppressed" | "error" | "status_change" | "note";
  summary: string;
  value?: string;
  diff?: string;
  disposition?: OutboxDisposition;
}

export interface TrackingItem {
  id: string;
  user_id: string;
  kind: TrackingKind;
  title: string;
  description?: string;
  criteria?: string;
  status: TrackingStatus;
  category?: GoalCategory;
  parent_id?: string;
  check_type?: TrackerCheckType;
  check_target?: string;
  cadence_ms?: number;
  notify_on: NotifyPolicy;
  last_value?: string;
  previous_value?: string;
  last_state_hash?: string;
  momentum?: string;
  diff_summary?: string;
  last_checked_at?: string;
  last_disposition?: OutboxDisposition;
  alerted_fingerprints: string[];
  consecutive_errors: number;
  linked_cron_ids: string[];
  linked_memory_paths: string[];
  linked_space_slugs: string[];
  timeline: TrackingTimelineEntry[];
  created_at: string;
  updated_at: string;
}

export interface TrackerCheckResult {
  tracker: TrackingItem;
  woke_vm: boolean;
  woke_from_state: string;
  observed_value: string;
  state_hash: string;
  has_material_change: boolean;
  diff_summary: string;
  outbox: OutboxRecord;
}

export type TrackingEventCallback = (event: {
  kind: "created" | "updated" | "deleted" | "checked";
  user_id: string;
  item: TrackingItem;
  outbox?: OutboxRecord;
}) => void;

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val, "utf8").digest("hex");
}

export class TrackingManager {
  private items = new Map<string, TrackingItem>();
  private seededUsers = new Set<string>();

  constructor(
    private readonly sandboxd: SandboxdClient,
    private readonly memory: MemoryManager,
    private readonly inbox: EventInbox,
    private readonly outbox: QuietOutbox,
    private readonly storePath?: string,
    private readonly onEvent?: TrackingEventCallback,
    private readonly defaultIdleSuspendMs = 1500,
  ) {
    this.load();
  }

  private ensureDefaultItems(userId: string): void {
    if (this.seededUsers.has(userId)) return;
    this.seededUsers.add(userId);
    const existing = [...this.items.values()].filter((i) => i.user_id === userId);
    if (existing.length > 0) return;

    const now = new Date().toISOString();
    const defaults: TrackingItem[] = [
      {
        id: `trk_sales_${userId}`,
        user_id: userId,
        kind: "tracking",
        title: "季度营收与销售报表变化监测",
        description: "持续监控工作区销售汇总指标，仅在核心数据变化时通过 Outbox 汇报。",
        criteria: "监测 /home/agent/workspace/sales.json 变更并汇总差异",
        status: "active",
        check_type: "command",
        check_target:
          "test -f /home/agent/workspace/sales.json && node -e \"const r=JSON.parse(require('fs').readFileSync('/home/agent/workspace/sales.json','utf8'));console.log('records='+r.length+',total='+r.reduce((s,x)=>s+Number(x.revenue||0),0))\" || echo 'waiting_for_sales_dataset'",
        cadence_ms: 300_000,
        notify_on: "change_only",
        momentum: "待首次巡检 · 变更时提醒",
        alerted_fingerprints: [],
        consecutive_errors: 0,
        linked_cron_ids: [],
        linked_memory_paths: ["/home/agent/MEMORY.md"],
        linked_space_slugs: ["sales-dashboard.html"],
        timeline: [
          {
            id: `tl_${crypto.randomBytes(4).toString("hex")}`,
            ts: now,
            kind: "created",
            summary: "已创建持续追踪项（Quiet-by-Default 仅变化通知）",
          },
        ],
        created_at: now,
        updated_at: now,
      },
      {
        id: `goal_okr_${userId}`,
        user_id: userId,
        kind: "goal",
        title: "季度营收自动化分析与空间看板维护",
        description: "每周自动聚合销售数据、更新 Markdown 报告并发布交互式 Space 看板。",
        status: "active",
        category: "productivity",
        notify_on: "change_only",
        momentum: "进行中 · 已关联知识记忆",
        alerted_fingerprints: [],
        consecutive_errors: 0,
        linked_cron_ids: [],
        linked_memory_paths: ["/home/agent/MEMORY.md"],
        linked_space_slugs: [],
        timeline: [
          {
            id: `tl_${crypto.randomBytes(4).toString("hex")}`,
            ts: now,
            kind: "created",
            summary: "目标已初始化",
          },
        ],
        created_at: now,
        updated_at: now,
      },
      {
        id: `goal_sec_${userId}`,
        user_id: userId,
        kind: "goal",
        title: "企业零明文凭证与出网安全巡检",
        description: "定期核验 Sentinel 代理策略、连接器审计日志与未处理的审批请求。",
        status: "active",
        category: "career",
        notify_on: "change_only",
        momentum: "运行正常 · 零明文策略生效",
        alerted_fingerprints: [],
        consecutive_errors: 0,
        linked_cron_ids: [],
        linked_memory_paths: ["/home/agent/SOUL.md"],
        linked_space_slugs: [],
        timeline: [
          {
            id: `tl_${crypto.randomBytes(4).toString("hex")}`,
            ts: now,
            kind: "created",
            summary: "安全目标已初始化",
          },
        ],
        created_at: now,
        updated_at: now,
      },
    ];
    for (const d of defaults) {
      this.items.set(d.id, d);
    }
    this.persist();
  }

  listGrouped(userId: string): {
    tracking: TrackingItem[];
    goals: TrackingItem[];
    completed: TrackingItem[];
    all: TrackingItem[];
  } {
    this.ensureDefaultItems(userId);
    const all = [...this.items.values()]
      .filter((i) => i.user_id === userId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const tracking = all.filter((i) => i.kind === "tracking" && i.status !== "completed");
    const goals = all.filter((i) => i.kind === "goal" && i.status !== "completed");
    const completed = all.filter((i) => i.status === "completed");
    return { tracking, goals, completed, all };
  }

  get(id: string): TrackingItem | undefined {
    return this.items.get(id);
  }

  async create(input: {
    user_id: string;
    kind: TrackingKind;
    title: string;
    description?: string;
    criteria?: string;
    category?: GoalCategory;
    parent_id?: string;
    check_type?: TrackerCheckType;
    check_target?: string;
    cadence_ms?: number;
    notify_on?: NotifyPolicy;
    linked_cron_ids?: string[];
    linked_memory_paths?: string[];
    linked_space_slugs?: string[];
  }): Promise<TrackingItem> {
    if (input.kind === "tracking" && input.check_type === "url" && input.check_target) {
      validateSafeTrackerUrl(input.check_target);
    }
    this.ensureDefaultItems(input.user_id);
    const now = new Date().toISOString();
    const prefix = input.kind === "tracking" ? "trk" : "goal";
    const id = `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
    const item: TrackingItem = {
      id,
      user_id: input.user_id,
      kind: input.kind,
      title: input.title.trim(),
      description: input.description?.trim(),
      criteria: input.criteria?.trim(),
      status: "active",
      category: input.kind === "goal" ? (input.category ?? "productivity") : undefined,
      parent_id: input.parent_id,
      check_type: input.kind === "tracking" ? (input.check_type ?? "file") : undefined,
      check_target: input.check_target?.trim(),
      cadence_ms: input.cadence_ms,
      notify_on: input.notify_on ?? "change_only",
      momentum: input.kind === "tracking" ? "监控中 · 等待首次检查" : "进行中",
      alerted_fingerprints: [],
      consecutive_errors: 0,
      linked_cron_ids: input.linked_cron_ids ?? [],
      linked_memory_paths: input.linked_memory_paths ?? [],
      linked_space_slugs: input.linked_space_slugs ?? [],
      timeline: [
        {
          id: `tl_${crypto.randomBytes(4).toString("hex")}`,
          ts: now,
          kind: "created",
          summary: input.kind === "tracking" ? "已创建持续追踪项" : "已创建目标",
        },
      ],
      created_at: now,
      updated_at: now,
    };
    this.items.set(id, item);
    this.persist();
    await this.syncToVmSafe(input.user_id, item);
    this.onEvent?.({ kind: "created", user_id: input.user_id, item });
    return item;
  }

  async update(
    userId: string,
    id: string,
    patch: Partial<{
      title: string;
      description: string;
      criteria: string;
      status: TrackingStatus;
      category: GoalCategory;
      momentum: string;
      check_type: TrackerCheckType;
      check_target: string;
      cadence_ms: number;
      notify_on: NotifyPolicy;
      linked_cron_ids: string[];
      linked_memory_paths: string[];
      linked_space_slugs: string[];
    }>,
  ): Promise<TrackingItem | undefined> {
    const item = this.items.get(id);
    if (!item) return undefined;
    if (item.user_id !== userId) {
      throw new HttpError(403, `Cross-tenant tracking update forbidden for ${id}`);
    }
    const nextCheckType = patch.check_type ?? item.check_type;
    const nextCheckTarget = typeof patch.check_target === "string" ? patch.check_target : item.check_target;
    if (item.kind === "tracking" && nextCheckType === "url" && nextCheckTarget) {
      validateSafeTrackerUrl(nextCheckTarget);
    }
    const prevStatus = item.status;

    if (typeof patch.title === "string" && patch.title.trim()) item.title = patch.title.trim();
    if (typeof patch.description === "string") item.description = patch.description.trim();
    if (typeof patch.criteria === "string") item.criteria = patch.criteria.trim();
    if (patch.status) item.status = patch.status;
    if (patch.category) item.category = patch.category;
    if (typeof patch.momentum === "string") item.momentum = patch.momentum;
    if (patch.check_type) item.check_type = patch.check_type;
    if (typeof patch.check_target === "string") item.check_target = patch.check_target;
    if (typeof patch.cadence_ms === "number") item.cadence_ms = patch.cadence_ms;
    if (patch.notify_on) item.notify_on = patch.notify_on;
    if (Array.isArray(patch.linked_cron_ids)) item.linked_cron_ids = patch.linked_cron_ids;
    if (Array.isArray(patch.linked_memory_paths)) item.linked_memory_paths = patch.linked_memory_paths;
    if (Array.isArray(patch.linked_space_slugs)) item.linked_space_slugs = patch.linked_space_slugs;

    const now = new Date().toISOString();
    if (patch.status && patch.status !== prevStatus) {
      item.timeline.unshift({
        id: `tl_${crypto.randomBytes(4).toString("hex")}`,
        ts: now,
        kind: "status_change",
        summary: `状态变更为 ${patch.status}`,
      });
    }
    item.updated_at = now;
    this.persist();
    await this.syncToVmSafe(item.user_id, item);
    this.onEvent?.({ kind: "updated", user_id: item.user_id, item });
    return item;
  }

  async delete(userId: string, id: string): Promise<boolean> {
    const existing = this.items.get(id);
    if (!existing) return false;
    if (existing.user_id !== userId) {
      throw new HttpError(403, `Cross-tenant tracking delete forbidden for ${id}`);
    }
    this.items.delete(id);
    this.persist();
    try {
      const info = await this.sandboxd.getSandbox(existing.user_id);
      if (info.state === "RUNNING") {
        await this.sandboxd.exec(existing.user_id, {
          shell: true,
          cmd: `rm -f '${TRACKING_DIR}/${id.replace(/[^a-zA-Z0-9_-]/g, "")}.md'`,
        });
        await this.syncIndexToVm(existing.user_id);
      }
    } catch {}
    this.onEvent?.({ kind: "deleted", user_id: existing.user_id, item: existing });
    return true;
  }

  /**
   * Run an immediate Tracking evaluation serialized through the Event Inbox:
   * - Auto-wakes suspended MicroVM if needed (0 host RAM -> RUNNING)
   * - Performs deterministic pre-diffing via SHA-256 state hash
   * - Evaluates Quiet Outbox materiality & reported.md deduplication
   * - Persists /home/agent/memory/tracking/<id>.md & index.md inside VM
   */
  async checkNow(
    userId: string,
    trackerId: string,
    opts?: { dedup_key?: string; promptExecutor?: (prompt: string) => Promise<string> },
  ): Promise<{ deduplicated: boolean; result?: TrackerCheckResult }> {
    const item = this.items.get(trackerId);
    if (!item) {
      throw new HttpError(404, `Tracker ${trackerId} not found`);
    }
    if (item.user_id !== userId) {
      throw new HttpError(403, `Cross-tenant tracker check forbidden for ${trackerId}`);
    }

    const queued = await this.inbox.enqueueAndWait<TrackerCheckResult>(
      {
        user_id: userId,
        source: "tracking",
        title: `Tracking Check: ${item.title}`,
        dedup_key: opts?.dedup_key,
        payload: { tracker_id: trackerId },
      },
      async () => this.executeTrackerCheck(userId, item, opts?.promptExecutor),
    );

    return { deduplicated: queued.deduplicated, result: queued.result };
  }

  private async executeTrackerCheck(
    userId: string,
    item: TrackingItem,
    promptExecutor?: (prompt: string) => Promise<string>,
  ): Promise<TrackerCheckResult> {
    let beforeState = "UNKNOWN";
    let wokeVm = false;
    let leaseId: string | undefined;

    try {
      try {
        const info = await this.sandboxd.getSandbox(userId);
        beforeState = info.state;
      } catch {
        beforeState = "COLD";
      }

      if (beforeState === "COLD") {
        await this.sandboxd.createSandbox({ sandbox_id: userId, user_id: userId, vcpus: 2, memory_mib: 1024 });
        wokeVm = true;
      } else if (beforeState !== "RUNNING") {
        await this.sandboxd.resumeSandbox(userId);
        wokeVm = true;
      }

      const lease = await this.sandboxd.acquireLease(userId, `tracker:${item.id}`, 90);
      leaseId = lease.lease_id;
      await this.memory.ensureMemoryLayout(userId);

      // Observe state deterministically inside isolated VM
      let observedValue = "";
      try {
        const checkType = item.check_type ?? "file";
        const target = item.check_target ?? "";
        if (checkType === "file" && target) {
          observedValue = (await this.sandboxd.readFile(userId, target)).trim();
        } else if (checkType === "command" && target) {
          const execRes = await this.sandboxd.exec(userId, { shell: true, cmd: target, cwd: "/home/agent/workspace" });
          if (execRes.exit_code !== 0) {
            throw new Error(execRes.stderr.trim() || `exit_code=${execRes.exit_code}`);
          }
          observedValue = execRes.stdout.trim();
        } else if (checkType === "url" && target) {
          // Major #5 fix: NEVER execute host-side fetch() (SSRF).
          // Validate URL against SSRF rules AND execute strictly inside the user's air-gapped MicroVM
          // (routing through Sentinel egress proxy when configured, preserving hardware air-gap!).
          const safeUrl = validateSafeTrackerUrl(target);
          const vmFetchScript = `
const url = ${JSON.stringify(safeUrl.toString())};
fetch(url, { signal: AbortSignal.timeout(8000) })
  .then(async (r) => {
    const body = (await r.text()).slice(0, 300).trim();
    console.log("HTTP " + r.status + ": " + body);
  })
  .catch((e) => {
    console.error(String(e && e.message ? e.message : e));
    process.exit(1);
  });
`;
          const execRes = await this.sandboxd.exec(userId, {
            cmd: "node",
            args: ["-e", vmFetchScript],
            cwd: "/home/agent/workspace",
          });
          if (execRes.exit_code !== 0) {
            throw new Error(execRes.stderr.trim() || `url check failed in sandbox (exit=${execRes.exit_code})`);
          }
          observedValue = execRes.stdout.trim();
        } else if (checkType === "prompt" && promptExecutor) {
          observedValue = (await promptExecutor(target || item.criteria || item.title)).trim();
        } else {
          // Default workspace check
          const listed = await this.sandboxd.listDir(userId, "/home/agent/workspace").catch(() => ({ entries: [] }));
          observedValue = `workspace_files=${listed.entries.length}`;
        }
        item.consecutive_errors = 0;
      } catch (err) {
        item.consecutive_errors += 1;
        const errMsg = err instanceof Error ? err.message : String(err);
        const now = new Date().toISOString();
        if (item.consecutive_errors >= 2) {
          item.status = "needs_attention";
          item.momentum = `监测降级 · 连续失败 ${item.consecutive_errors} 次`;
        } else {
          item.momentum = `检查异常：${errMsg.slice(0, 60)}`;
        }
        item.timeline.unshift({
          id: `tl_${crypto.randomBytes(4).toString("hex")}`,
          ts: now,
          kind: "error",
          summary: `检查失败 (${item.consecutive_errors}): ${errMsg}`,
        });
        item.updated_at = now;
        this.persist();
        await this.syncToVm(userId, item);
        throw err;
      }

      const now = new Date().toISOString();
      const stateHash = sha256(observedValue);
      const isBaseline = !item.last_state_hash;
      const hasMaterialChange = isBaseline || stateHash !== item.last_state_hash;

      let diffSummary = "";
      if (isBaseline) {
        diffSummary = `基线已采集：${observedValue.slice(0, 140)}`;
        item.momentum = `基线正常 · ${observedValue.slice(0, 48)}`;
      } else if (!hasMaterialChange) {
        diffSummary = `无变化（保持：${observedValue.slice(0, 120)}）`;
        item.momentum = `状态稳定 · 无变化`;
        if (item.status === "needs_attention") item.status = "active";
      } else {
        diffSummary = `检测到变化：「${(item.last_value ?? "").slice(0, 60)}」→「${observedValue.slice(0, 80)}」`;
        item.momentum = `检测到新变化 · ${observedValue.slice(0, 48)}`;
        item.status = "needs_attention";
      }

      const fingerprint = sha256(`${item.id}:${stateHash}`);
      const outboxRec = await this.outbox.evaluateAndDispatch({
        user_id: userId,
        source: "tracking",
        source_id: item.id,
        title: item.title,
        message: diffSummary,
        fingerprint,
        has_material_change: hasMaterialChange,
        notify_on: item.notify_on,
      });

      if (hasMaterialChange) {
        item.previous_value = item.last_value;
        item.last_value = observedValue;
        item.last_state_hash = stateHash;
      }
      if (outboxRec.disposition === "dispatched" && !item.alerted_fingerprints.includes(fingerprint)) {
        item.alerted_fingerprints.push(fingerprint);
        if (item.alerted_fingerprints.length > 50) {
          item.alerted_fingerprints.splice(0, item.alerted_fingerprints.length - 50);
        }
      }
      item.diff_summary = diffSummary;
      item.last_checked_at = now;
      item.last_disposition = outboxRec.disposition;
      item.updated_at = now;

      item.timeline.unshift({
        id: `tl_${crypto.randomBytes(4).toString("hex")}`,
        ts: now,
        kind: hasMaterialChange ? "change" : "suppressed",
        summary:
          outboxRec.disposition === "dispatched"
            ? `${diffSummary} · 已推送通知`
            : outboxRec.disposition === "suppressed_no_change"
              ? `${diffSummary} · 已静默（无变化）`
              : `${diffSummary} · 已去重静默`,
        value: observedValue.slice(0, 200),
        diff: diffSummary,
        disposition: outboxRec.disposition,
      });
      if (item.timeline.length > 50) item.timeline.length = 50;

      this.persist();
      await this.syncToVm(userId, item);

      // Log material change as episodic trace for Dreaming
      if (hasMaterialChange) {
        await this.memory.appendEpisode(userId, {
          thread_id: "tracking",
          kind: "tracking",
          salience: 0.72,
          trust_tier: "verified_system",
          tags: ["tracking", item.id],
          summary: `${item.title}: ${diffSummary}`,
          raw_excerpt: observedValue.slice(0, 400),
          tool_evidence: `sha256:${stateHash.slice(0, 12)}`,
          verified: true,
        });
      }

      this.onEvent?.({ kind: "checked", user_id: userId, item, outbox: outboxRec });

      return {
        tracker: item,
        woke_vm: wokeVm,
        woke_from_state: beforeState,
        observed_value: observedValue,
        state_hash: stateHash,
        has_material_change: hasMaterialChange,
        diff_summary: diffSummary,
        outbox: outboxRec,
      };
    } finally {
      if (leaseId) {
        await this.sandboxd.releaseLease(userId, leaseId).catch(() => {});
      }
      if (wokeVm && beforeState === "SUSPENDED_WARM" && this.defaultIdleSuspendMs > 0) {
        const t = setTimeout(() => {
          void this.sandboxd.suspendSandbox(userId).catch(() => {});
        }, this.defaultIdleSuspendMs);
        t.unref();
      }
    }
  }

  private async syncToVmSafe(userId: string, item: TrackingItem): Promise<void> {
    try {
      const info = await this.sandboxd.getSandbox(userId);
      if (info.state !== "RUNNING") return;
      await this.syncToVm(userId, item);
    } catch {
      // VM may still be COLD; will sync on next wake/check
    }
  }

  async syncToVm(userId: string, item: TrackingItem): Promise<void> {
    await this.memory.ensureMemoryLayout(userId);
    const safeId = item.id.replace(/[^a-zA-Z0-9_-]/g, "");
    const itemPath = `${TRACKING_DIR}/${safeId}.md`;
    const body = [
      `# ${item.title}`,
      "",
      `- **ID**: ${item.id}`,
      `- **Kind**: ${item.kind}`,
      `- **Status**: ${item.status}`,
      `- **Notify Policy**: ${item.notify_on}`,
      ...(item.criteria ? [`- **Criteria**: ${item.criteria}`] : []),
      ...(item.check_type ? [`- **Check**: ${item.check_type} -> \`${item.check_target ?? ""}\``] : []),
      ...(item.momentum ? [`- **Momentum**: ${item.momentum}`] : []),
      ...(item.last_value ? [`- **Last Observed Value**: ${item.last_value}`] : []),
      ...(item.diff_summary ? [`- **Last Diff**: ${item.diff_summary}`] : []),
      ...(item.last_disposition ? [`- **Last Outbox Disposition**: ${item.last_disposition}`] : []),
      `- **Updated**: ${item.updated_at}`,
      "",
      "## Activity Timeline",
      ...item.timeline.slice(0, 20).map((t) => `- [${t.ts}] (${t.kind}) ${t.summary}`),
      "",
    ].join("\n");
    await this.sandboxd.writeFile(userId, itemPath, body);
    await this.syncIndexToVm(userId);
  }

  async syncIndexToVm(userId: string): Promise<void> {
    const grouped = this.listGrouped(userId);
    const lines = [
      "# Active Trackers & Goals",
      "",
      "## Tracking",
      ...(grouped.tracking.length > 0
        ? grouped.tracking.map(
            (t) =>
              `- [${t.status}] **${t.title}** (\`${t.id}\`) — ${t.momentum ?? "监控中"} -> \`memory/tracking/${t.id}.md\``,
          )
        : ["- None"]),
      "",
      "## Goals",
      ...(grouped.goals.length > 0
        ? grouped.goals.map((g) => `- [${g.category ?? "general"}] **${g.title}** (\`${g.id}\`) — ${g.momentum ?? g.status}`)
        : ["- None"]),
      "",
    ];
    await this.sandboxd.writeFile(userId, TRACKING_INDEX_PATH, lines.join("\n"));
  }

  private load(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as TrackingItem[];
      if (Array.isArray(raw)) {
        for (const item of raw) {
          this.items.set(item.id, item);
          this.seededUsers.add(item.user_id);
        }
      }
    } catch {}
  }

  private persist(): void {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.items.values()], null, 2));
    fs.renameSync(tmp, this.storePath);
  }
}
