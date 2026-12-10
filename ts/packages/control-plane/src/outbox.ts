import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MemoryManager } from "./memory.ts";

export type OutboxDisposition = "dispatched" | "suppressed_no_change" | "suppressed_duplicate";

export interface OutboxRecord {
  id: string;
  user_id: string;
  source: "tracking" | "schedule" | "follow_up" | "dream" | "system";
  source_id: string;
  title: string;
  message: string;
  fingerprint: string;
  disposition: OutboxDisposition;
  created_at: string;
}

export type OutboxDispatchCallback = (record: OutboxRecord) => void;

/**
 * Quiet-by-Default Outbox modeled on Anthropic's "Building always-on agents":
 * - Evaluates materiality (`has_material_change || needs_user_input`)
 * - Checks `/home/agent/memory/reported.md` + fingerprint dedup set
 * - Stays quiet on no-change or duplicate alerts
 * - Dispatches concise updates and records into `reported.md` on material changes
 */
export class QuietOutbox {
  private records: OutboxRecord[] = [];
  private reportedFingerprints = new Map<string, Set<string>>();

  constructor(
    private readonly memory: MemoryManager,
    private readonly storePath?: string,
    private readonly onDispatched?: OutboxDispatchCallback,
  ) {
    this.load();
  }

  list(userId?: string, limit = 50): OutboxRecord[] {
    const filtered = userId ? this.records.filter((r) => r.user_id === userId) : this.records;
    return filtered.slice(-limit).reverse();
  }

  getStats(userId: string): {
    total: number;
    dispatched: number;
    suppressed_no_change: number;
    suppressed_duplicate: number;
  } {
    const list = this.records.filter((r) => r.user_id === userId);
    return {
      total: list.length,
      dispatched: list.filter((r) => r.disposition === "dispatched").length,
      suppressed_no_change: list.filter((r) => r.disposition === "suppressed_no_change").length,
      suppressed_duplicate: list.filter((r) => r.disposition === "suppressed_duplicate").length,
    };
  }

  async evaluateAndDispatch(input: {
    user_id: string;
    source: OutboxRecord["source"];
    source_id: string;
    title: string;
    message: string;
    fingerprint: string;
    has_material_change: boolean;
    needs_user_input?: boolean;
    notify_on?: "change_only" | "always" | "threshold";
  }): Promise<OutboxRecord> {
    const now = new Date().toISOString();
    const notifyOn = input.notify_on ?? "change_only";
    const shortFp = input.fingerprint.slice(0, 16);

    // 1. Quiet-by-default materiality filter
    if (notifyOn === "change_only" && !input.has_material_change && !input.needs_user_input) {
      const rec: OutboxRecord = {
        id: `out_${crypto.randomBytes(5).toString("hex")}`,
        user_id: input.user_id,
        source: input.source,
        source_id: input.source_id,
        title: input.title,
        message: input.message,
        fingerprint: input.fingerprint,
        disposition: "suppressed_no_change",
        created_at: now,
      };
      this.records.push(rec);
      this.trim();
      this.persist();
      return rec;
    }

    // 2. Deduplication against in-memory set AND /home/agent/memory/reported.md
    let fpSet = this.reportedFingerprints.get(input.user_id);
    if (!fpSet) {
      fpSet = new Set<string>();
      this.reportedFingerprints.set(input.user_id, fpSet);
    }
    const ledger = await this.memory.readReportedLedger(input.user_id);
    const alreadyInLedger = ledger.includes(`fp:${shortFp}`);
    if (notifyOn !== "always" && (fpSet.has(input.fingerprint) || alreadyInLedger)) {
      const rec: OutboxRecord = {
        id: `out_${crypto.randomBytes(5).toString("hex")}`,
        user_id: input.user_id,
        source: input.source,
        source_id: input.source_id,
        title: input.title,
        message: input.message,
        fingerprint: input.fingerprint,
        disposition: "suppressed_duplicate",
        created_at: now,
      };
      this.records.push(rec);
      this.trim();
      this.persist();
      return rec;
    }

    // 3. Dispatch & persist to /home/agent/memory/reported.md
    fpSet.add(input.fingerprint);
    const ledgerLine = `- [${now.slice(0, 16).replace("T", " ")}] [${input.source}:${input.source_id}] ${input.title}: ${input.message.replace(/\s+/g, " ").slice(0, 180)} (fp:${shortFp})`;
    await this.memory.appendReportedLedger(input.user_id, ledgerLine);

    const rec: OutboxRecord = {
      id: `out_${crypto.randomBytes(5).toString("hex")}`,
      user_id: input.user_id,
      source: input.source,
      source_id: input.source_id,
      title: input.title,
      message: input.message,
      fingerprint: input.fingerprint,
      disposition: "dispatched",
      created_at: now,
    };
    this.records.push(rec);
    this.trim();
    this.persist();
    this.onDispatched?.(rec);
    return rec;
  }

  clearUserFingerprints(userId: string): void {
    this.reportedFingerprints.delete(userId);
  }

  private trim(): void {
    if (this.records.length > 400) {
      this.records.splice(0, this.records.length - 400);
    }
  }

  private load(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as OutboxRecord[];
      if (Array.isArray(raw)) {
        this.records = raw;
        for (const r of raw) {
          if (r.disposition === "dispatched") {
            let s = this.reportedFingerprints.get(r.user_id);
            if (!s) {
              s = new Set();
              this.reportedFingerprints.set(r.user_id, s);
            }
            s.add(r.fingerprint);
          }
        }
      }
    } catch {}
  }

  private persist(): void {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2));
    fs.renameSync(tmp, this.storePath);
  }
}
