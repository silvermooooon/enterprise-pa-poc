import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EventInbox } from "./inbox.ts";
import type { SandboxdClient } from "./index.ts";
import { HttpError } from "./memory.ts";

export type TimerKind = "schedule" | "follow_up";

export interface ScheduleRecord {
  id: string;
  user_id: string;
  kind: TimerKind;
  name: string;
  prompt: string;
  tracker_id?: string;
  delay_ms?: number;
  interval_ms?: number;
  next_run_at: number;
  idle_suspend_ms: number;
  enabled: boolean;
  runs: ScheduleRunLog[];
  created_at: string;
}

export interface ScheduleRunLog {
  run_id: string;
  started_at: string;
  finished_at?: string;
  woke_from_state: string;
  lease_id?: string;
  status: "RUNNING" | "SUCCEEDED" | "FAILED";
  output?: string;
  error?: string;
  auto_suspended?: boolean;
}

export type ScheduledTaskExecutor = (userId: string, prompt: string, schedule: ScheduleRecord) => Promise<string>;

/**
 * External 7x24 Cron & Event Scheduler persisted strictly OUTSIDE user microVMs.
 * When a schedule fires for a SUSPENDED_WARM VM, it wakes the VM via sandboxd,
 * acquires a Lease, executes the background Agent task, persists results outside
 * the VM, releases the Lease, and auto-suspends the VM back to SUSPENDED_WARM
 * after idle_suspend_ms when no active leases remain.
 */
export type ScheduleEventCallback = (event: {
  kind: "run_started" | "run_finished" | "auto_suspended";
  user_id: string;
  schedule_id: string;
  schedule_name: string;
  run: ScheduleRunLog;
}) => void;

export class ExternalScheduler {
  private schedules = new Map<string, ScheduleRecord>();
  private tickTimer: NodeJS.Timeout | null = null;
  private idleTimers = new Map<string, NodeJS.Timeout>();
  private runningIds = new Set<string>();

  constructor(
    private readonly sandboxd: SandboxdClient,
    private readonly executor: ScheduledTaskExecutor,
    private readonly storePath?: string,
    private readonly defaultIdleSuspendMs = 1500,
    private readonly onEvent?: ScheduleEventCallback,
    private readonly inbox?: EventInbox,
  ) {
    this.load();
  }

  start(pollIntervalMs = 250): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.tickTimer.unref();
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const t of this.idleTimers.values()) {
      clearTimeout(t);
    }
    this.idleTimers.clear();
  }

  list(): ScheduleRecord[] {
    return [...this.schedules.values()];
  }

  get(id: string): ScheduleRecord | undefined {
    return this.schedules.get(id);
  }

  create(input: {
    user_id: string;
    kind?: TimerKind;
    name: string;
    prompt: string;
    tracker_id?: string;
    delay_ms?: number;
    interval_ms?: number;
    idle_suspend_ms?: number;
  }): ScheduleRecord {
    const kind: TimerKind = input.kind ?? (input.interval_ms && input.interval_ms > 0 ? "schedule" : "schedule");
    const prefix = kind === "follow_up" ? "fup" : "cron";
    const id = `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
    const delay = input.delay_ms ?? input.interval_ms ?? 5000;
    const rec: ScheduleRecord = {
      id,
      user_id: input.user_id,
      kind,
      name: input.name,
      prompt: input.prompt,
      ...(input.tracker_id ? { tracker_id: input.tracker_id } : {}),
      delay_ms: input.delay_ms,
      interval_ms: kind === "follow_up" ? undefined : input.interval_ms,
      next_run_at: Date.now() + delay,
      idle_suspend_ms: input.idle_suspend_ms ?? this.defaultIdleSuspendMs,
      enabled: true,
      runs: [],
      created_at: new Date().toISOString(),
    };
    this.schedules.set(id, rec);
    this.persist();
    return rec;
  }

  update(
    id: string,
    patch: {
      name?: string;
      prompt?: string;
      delay_ms?: number;
      interval_ms?: number;
      idle_suspend_ms?: number;
      enabled?: boolean;
      paused?: boolean;
    },
    ownerUserId?: string,
  ): ScheduleRecord | undefined {
    const rec = this.schedules.get(id);
    if (!rec) return undefined;
    if (ownerUserId && rec.user_id !== ownerUserId) {
      throw new HttpError(403, `Cross-tenant schedule update forbidden for ${id}`);
    }
    if (typeof patch.name === "string" && patch.name.trim()) rec.name = patch.name.trim();
    if (typeof patch.prompt === "string" && patch.prompt.trim()) rec.prompt = patch.prompt.trim();
    if (typeof patch.delay_ms === "number" && patch.delay_ms >= 0) rec.delay_ms = patch.delay_ms;
    if (typeof patch.interval_ms === "number" && patch.interval_ms >= 0) {
      rec.interval_ms = patch.interval_ms > 0 ? patch.interval_ms : undefined;
    }
    if (typeof patch.idle_suspend_ms === "number" && patch.idle_suspend_ms >= 0) {
      rec.idle_suspend_ms = patch.idle_suspend_ms;
    }
    const nextEnabled =
      typeof patch.paused === "boolean"
        ? !patch.paused
        : typeof patch.enabled === "boolean"
          ? patch.enabled
          : rec.enabled;
    rec.enabled = nextEnabled;
    if (rec.enabled && rec.next_run_at <= 0) {
      const delay = rec.interval_ms ?? rec.delay_ms ?? 60_000;
      rec.next_run_at = Date.now() + delay;
    }
    this.persist();
    return rec;
  }

  cancelIdleSuspend(userId: string): void {
    const pendingIdle = this.idleTimers.get(userId);
    if (pendingIdle) {
      clearTimeout(pendingIdle);
      this.idleTimers.delete(userId);
    }
  }

  delete(id: string, ownerUserId?: string): boolean {
    const rec = this.schedules.get(id);
    if (!rec) return false;
    if (ownerUserId && rec.user_id !== ownerUserId) {
      throw new HttpError(403, `Cross-tenant schedule delete forbidden for ${id}`);
    }
    const ok = this.schedules.delete(id);
    this.persist();
    return ok;
  }

  async triggerNow(id: string, ownerUserId?: string): Promise<ScheduleRunLog> {
    const rec = this.schedules.get(id);
    if (!rec) throw new HttpError(404, `Schedule ${id} not found`);
    if (ownerUserId && rec.user_id !== ownerUserId) {
      throw new HttpError(403, `Cross-tenant schedule trigger forbidden for ${id}`);
    }
    if (this.inbox) {
      const queued = await this.inbox.enqueueAndWait(
        {
          user_id: rec.user_id,
          source: rec.kind === "follow_up" ? "follow_up" : "schedule",
          title: `Timer (${rec.kind}): ${rec.name}`,
          payload: { schedule_id: rec.id, kind: rec.kind },
        },
        () => this.executeSchedule(rec),
      );
      return queued.result!;
    }
    return this.executeSchedule(rec);
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    for (const rec of this.schedules.values()) {
      if (!rec.enabled || this.runningIds.has(rec.id)) continue;
      if (rec.next_run_at > 0 && now >= rec.next_run_at) {
        if (rec.kind !== "follow_up" && rec.interval_ms && rec.interval_ms > 0) {
          rec.next_run_at = now + rec.interval_ms;
        } else {
          rec.enabled = false;
          rec.next_run_at = 0;
        }
        this.persist();
        if (this.inbox) {
          void this.inbox
            .enqueueAndWait(
              {
                user_id: rec.user_id,
                source: rec.kind === "follow_up" ? "follow_up" : "schedule",
                title: `Timer (${rec.kind}): ${rec.name}`,
                payload: { schedule_id: rec.id, kind: rec.kind },
              },
              () => this.executeSchedule(rec),
            )
            .catch(() => {});
        } else {
          void this.executeSchedule(rec);
        }
      }
    }
  }

  private async executeSchedule(rec: ScheduleRecord): Promise<ScheduleRunLog> {
    this.runningIds.add(rec.id);
    // Cancel any pending idle suspend for this user
    const pendingIdle = this.idleTimers.get(rec.user_id);
    if (pendingIdle) {
      clearTimeout(pendingIdle);
      this.idleTimers.delete(rec.user_id);
    }

    let beforeState = "UNKNOWN";
    try {
      const info = await this.sandboxd.getSandbox(rec.user_id);
      beforeState = info.state;
    } catch {
      beforeState = "COLD";
    }

    const runLog: ScheduleRunLog = {
      run_id: `run_${crypto.randomBytes(5).toString("hex")}`,
      started_at: new Date().toISOString(),
      woke_from_state: beforeState,
      status: "RUNNING",
    };
    rec.runs.push(runLog);
    this.persist();
    this.onEvent?.({
      kind: "run_started",
      user_id: rec.user_id,
      schedule_id: rec.id,
      schedule_name: rec.name,
      run: { ...runLog },
    });

    let leaseId: string | undefined;
    try {
      // 1. Auto-wake suspended VM (or boot if cold)
      if (beforeState === "COLD") {
        await this.sandboxd.createSandbox({ sandbox_id: rec.user_id, user_id: rec.user_id });
      } else if (beforeState !== "RUNNING") {
        await this.sandboxd.resumeSandbox(rec.user_id);
      }

      // 2. Acquire execution Lease
      const lease = await this.sandboxd.acquireLease(rec.user_id, `scheduler:${rec.id}`, 120);
      leaseId = lease.lease_id;
      runLog.lease_id = leaseId;
      this.persist();

      // 3. Execute Agent task inside woken VM
      const output = await this.executor(rec.user_id, rec.prompt, rec);
      runLog.status = "SUCCEEDED";
      runLog.output = output;
      runLog.finished_at = new Date().toISOString();
    } catch (err) {
      runLog.status = "FAILED";
      runLog.error = err instanceof Error ? err.message : String(err);
      runLog.finished_at = new Date().toISOString();
    } finally {
      // 4. Release execution Lease
      if (leaseId) {
        await this.sandboxd.releaseLease(rec.user_id, leaseId).catch(() => {});
      }
      this.runningIds.delete(rec.id);
      this.persist();
      this.onEvent?.({
        kind: "run_finished",
        user_id: rec.user_id,
        schedule_id: rec.id,
        schedule_name: rec.name,
        run: { ...runLog },
      });

      // 5. Schedule idle auto-suspend back to SUSPENDED_WARM
      if (rec.idle_suspend_ms > 0) {
        const timer = setTimeout(async () => {
          this.idleTimers.delete(rec.user_id);
          try {
            await this.sandboxd.suspendSandbox(rec.user_id);
            runLog.auto_suspended = true;
            this.persist();
            this.onEvent?.({
              kind: "auto_suspended",
              user_id: rec.user_id,
              schedule_id: rec.id,
              schedule_name: rec.name,
              run: { ...runLog },
            });
          } catch {
            // ignore if VM deleted or already suspended
          }
        }, rec.idle_suspend_ms);
        timer.unref();
        this.idleTimers.set(rec.user_id, timer);
      }
    }

    return runLog;
  }

  private load(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as ScheduleRecord[];
      for (const rec of raw) {
        this.schedules.set(rec.id, { ...rec, kind: rec.kind ?? "schedule" });
      }
    } catch {}
  }

  private persist(): void {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.schedules.values()], null, 2));
    fs.renameSync(tmp, this.storePath);
  }
}
