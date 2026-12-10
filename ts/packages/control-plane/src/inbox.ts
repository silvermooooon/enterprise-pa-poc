import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type InboxEventSource = "chat" | "schedule" | "follow_up" | "tracking" | "dream" | "webhook" | "proactive_reply";

export interface InboxEventRecord {
  id: string;
  user_id: string;
  source: InboxEventSource;
  dedup_key?: string;
  title: string;
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "done" | "failed" | "deduplicated";
  batch_size: number;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  result_summary?: string;
  error?: string;
}

interface QueuedWork {
  record: InboxEventRecord;
  handler: () => Promise<unknown>;
  resolve: (val: unknown) => void;
  reject: (err: unknown) => void;
}

/**
 * Durable per-user Event Inbox modeled on Anthropic's "Building always-on agents":
 * - Persistent event queue (data/inbox.json)
 * - Event deduplication via dedup_key
 * - Single-active-worker lock per user (prevents concurrent memory corruption)
 * - Pending event batch telemetry & crash-safe transitions
 */
export class EventInbox {
  private events: InboxEventRecord[] = [];
  private queuesByUser = new Map<string, QueuedWork[]>();
  private activeUsers = new Set<string>();
  private seenDedupKeys = new Map<string, string>(); // `${userId}:${dedupKey}` -> eventId
  private activeContext = new AsyncLocalStorage<{ userId: string; active: boolean }>();

  constructor(private readonly storePath?: string) {
    this.load();
  }

  /**
   * Run a detached async kickoff (e.g. background SubAgentWorker) completely outside
   * any active EventInbox AsyncLocalStorage context so it never inherits a turn lock token.
   */
  runDetached<T>(fn: () => T): T {
    return this.activeContext.exit(fn);
  }

  list(userId?: string, limit = 50): InboxEventRecord[] {
    const filtered = userId ? this.events.filter((e) => e.user_id === userId) : this.events;
    return filtered.slice(-limit).reverse();
  }

  getStats(userId: string): {
    total: number;
    pending: number;
    processing: number;
    done: number;
    failed: number;
    deduplicated: number;
    active_worker: boolean;
  } {
    const userEvents = this.events.filter((e) => e.user_id === userId);
    return {
      total: userEvents.length,
      pending: userEvents.filter((e) => e.status === "pending").length,
      processing: userEvents.filter((e) => e.status === "processing").length,
      done: userEvents.filter((e) => e.status === "done").length,
      failed: userEvents.filter((e) => e.status === "failed").length,
      deduplicated: userEvents.filter((e) => e.status === "deduplicated").length,
      active_worker: this.activeUsers.has(userId),
    };
  }

  async enqueueAndWait<T>(
    input: {
      user_id: string;
      source: InboxEventSource;
      title: string;
      dedup_key?: string;
      payload?: Record<string, unknown>;
    },
    handler: () => Promise<T>,
  ): Promise<{ event: InboxEventRecord; deduplicated: boolean; result?: T }> {
    const now = new Date().toISOString();
    if (input.dedup_key) {
      const compositeKey = `${input.user_id}:${input.dedup_key}`;
      const existingId = this.seenDedupKeys.get(compositeKey);
      if (existingId) {
        const dupRecord: InboxEventRecord = {
          id: `evt_${crypto.randomBytes(5).toString("hex")}`,
          user_id: input.user_id,
          source: input.source,
          dedup_key: input.dedup_key,
          title: input.title,
          payload: input.payload ?? {},
          status: "deduplicated",
          batch_size: 0,
          created_at: now,
          finished_at: now,
          result_summary: `Deduplicated against ${existingId}`,
        };
        this.events.push(dupRecord);
        this.trimHistory();
        this.persist();
        return { event: dupRecord, deduplicated: true };
      }
      this.seenDedupKeys.set(compositeKey, "pending");
    }

    const record: InboxEventRecord = {
      id: `evt_${crypto.randomBytes(5).toString("hex")}`,
      user_id: input.user_id,
      source: input.source,
      dedup_key: input.dedup_key,
      title: input.title,
      payload: input.payload ?? {},
      status: "pending",
      batch_size: 1,
      created_at: now,
    };
    if (input.dedup_key) {
      this.seenDedupKeys.set(`${input.user_id}:${input.dedup_key}`, record.id);
    }
    this.events.push(record);
    this.trimHistory();
    this.persist();

    // Blocker #4 + MAJOR-R2-1 fix: Re-entrant execution within the same user's currently active
    // EventInbox turn runs inline instead of deadlocking (e.g., tracker_check_now inside chat/cron),
    // while detached background callbacks (proactive_reply or any post-turn token) MUST queue cleanly.
    const activeStore = this.activeContext.getStore();
    if (activeStore?.active === true && activeStore.userId === input.user_id && input.source !== "proactive_reply") {
      record.status = "processing";
      record.started_at = new Date().toISOString();
      this.persist();
      try {
        const out = await handler();
        record.status = "done";
        record.finished_at = new Date().toISOString();
        record.result_summary =
          typeof out === "string"
            ? out.slice(0, 180)
            : out && typeof out === "object"
              ? JSON.stringify(out).slice(0, 180)
              : "ok";
        this.persist();
        return { event: record, deduplicated: false, result: out };
      } catch (err) {
        record.status = "failed";
        record.finished_at = new Date().toISOString();
        record.error = err instanceof Error ? err.message : String(err);
        this.persist();
        throw err;
      }
    }

    const result = await new Promise<T>((resolve, reject) => {
      let q = this.queuesByUser.get(input.user_id);
      if (!q) {
        q = [];
        this.queuesByUser.set(input.user_id, q);
      }
      q.push({
        record,
        handler: handler as () => Promise<unknown>,
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      void this.drainUser(input.user_id);
    });

    return { event: record, deduplicated: false, result };
  }

  private async drainUser(userId: string): Promise<void> {
    if (this.activeUsers.has(userId)) return;
    this.activeUsers.add(userId);
    try {
      while (true) {
        const q = this.queuesByUser.get(userId);
        if (!q || q.length === 0) break;
        const batchDepth = q.length;
        const item = q.shift()!;
        item.record.status = "processing";
        item.record.batch_size = batchDepth;
        item.record.started_at = new Date().toISOString();
        this.persist();
        try {
          const token = { userId, active: true };
          const out = await this.activeContext.run(token, async () => {
            try {
              return await item.handler();
            } finally {
              token.active = false;
            }
          });
          item.record.status = "done";
          item.record.finished_at = new Date().toISOString();
          item.record.result_summary =
            typeof out === "string"
              ? out.slice(0, 180)
              : out && typeof out === "object"
                ? JSON.stringify(out).slice(0, 180)
                : "ok";
          this.persist();
          item.resolve(out);
        } catch (err) {
          item.record.status = "failed";
          item.record.finished_at = new Date().toISOString();
          item.record.error = err instanceof Error ? err.message : String(err);
          this.persist();
          item.reject(err);
        }
      }
    } finally {
      this.activeUsers.delete(userId);
    }
  }

  private trimHistory(): void {
    if (this.events.length > 400) {
      this.events.splice(0, this.events.length - 400);
    }
  }

  private load(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as InboxEventRecord[];
      if (Array.isArray(raw)) {
        this.events = raw.map((e) =>
          // Crash-safe recovery: any in-flight event from before restart becomes failed/interrupted
          e.status === "processing"
            ? { ...e, status: "failed", error: "interrupted_before_restart" }
            : e,
        );
        for (const e of this.events) {
          if (e.dedup_key && e.status !== "deduplicated") {
            this.seenDedupKeys.set(`${e.user_id}:${e.dedup_key}`, e.id);
          }
        }
      }
    } catch {}
  }

  private persist(): void {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.events, null, 2));
    fs.renameSync(tmp, this.storePath);
  }
}
