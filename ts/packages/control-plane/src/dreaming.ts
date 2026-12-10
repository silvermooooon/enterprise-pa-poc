import crypto from "node:crypto";
import path from "node:path";
import type { EventInbox } from "./inbox.ts";
import type { SandboxdClient } from "./index.ts";
import {
  DREAM_DIARY_PATH,
  EPISODES_DIR,
  HttpError,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  MEMORY_MD_PATH,
  NOTES_DIR,
  SNAPSHOTS_DIR,
  WIKI_DIR,
  WIKI_INDEX_PATH,
  extractWikilinks,
  sanitizeMemoryContent,
  slugifyTopic,
  type EpisodeRecord,
  type MemoryManager,
} from "./memory.ts";

export interface MistakeCorrectionRecord {
  path: string;
  subject: string;
  before: string;
  after: string;
  evidence_episode_id: string;
  reason: string;
}

export interface RepairedLinkRecord {
  source_path: string;
  original_target: string;
  action: "repointed" | "created_page";
  resolved_path: string;
}

export interface DreamDiaryEntry {
  dream_id: string;
  user_id: string;
  started_at: string;
  finished_at: string;
  trigger: "manual" | "auto" | "scheduled";
  woke_vm: boolean;
  woke_from_state: string;
  episodes_reviewed: number;
  facts_added: number;
  mistakes_corrected: MistakeCorrectionRecord[];
  wiki_pages_updated: string[];
  links_repaired: RepairedLinkRecord[];
  entries_promoted: number;
  entries_demoted: number;
  secrets_scrubbed: number;
  injections_blocked: number;
  memory_md_lines_before: number;
  memory_md_lines_after: number;
  memory_md_bytes_after: number;
  abstraction_ratio: number;
  wiki_condensed_count: number;
  snapshot_dir: string;
  rolled_back?: boolean;
  rolled_back_at?: string;
  summary: string;
}

export interface DreamConfig {
  auto_dream_enabled: boolean;
  min_pending_episodes: number;
  idle_suspend_ms: number;
}

export type DreamEventCallback = (event: {
  kind: "dream_started" | "dream_completed" | "dream_rolled_back";
  user_id: string;
  dream?: DreamDiaryEntry;
}) => void;

interface ClaimAssertion {
  subjectKey: string;
  subjectLabel: string;
  value: string;
  rawLine: string;
  episodeId: string;
  evidence: string;
}

function normalizeRelativeDates(text: string, refDate: Date): string {
  const isoOf = (deltaDays: number) => {
    const d = new Date(refDate.getTime() + deltaDays * 86_400_000);
    return d.toISOString().slice(0, 10);
  };
  return text
    .replace(/\byesterday\b/gi, isoOf(-1))
    .replace(/昨天/g, isoOf(-1))
    .replace(/\btoday\b/gi, isoOf(0))
    .replace(/今天/g, isoOf(0))
    .replace(/\btomorrow\b/gi, isoOf(1))
    .replace(/明天/g, isoOf(1));
}

function extractAssertionsFromText(text: string, episodeId: string, evidence: string): ClaimAssertion[] {
  const results: ClaimAssertion[] = [];
  const clean = text.replace(/\r/g, "");
  // Match patterns like "Production region is us-east-1 (verified via config)" or "Database host: db-prod.internal"
  const lines = clean.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.replace(/^[-*•>\s]+/, "").trim();
    if (!line || line.length > 260) continue;

    // Pattern A: "<Subject> is <Value>"
    const isMatch = /^([A-Za-z][A-Za-z0-9 _/-]{2,45}?)\s+(?:is|was|are|=)\s+([A-Za-z0-9._:/-]{2,64})(?:\s*\(([^)]+)\)|\s|$|[.,;])/i.exec(
      line,
    );
    if (isMatch) {
      const subjectLabel = isMatch[1].trim();
      const subjectKey = subjectLabel.toLowerCase().replace(/\s+/g, " ");
      const value = isMatch[2].trim();
      if (!/^(a|an|the|not|in|on|at|to|of|for|with|and|or)$/i.test(value)) {
        results.push({
          subjectKey,
          subjectLabel,
          value,
          rawLine: line,
          episodeId,
          evidence: isMatch[3] || evidence || line,
        });
      }
      continue;
    }

    // Pattern B: "<Subject>: <Value>" (excluding markdown metadata labels like Updated/Category/Salience)
    const colonMatch = /^([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 _/-]{2,40}?)\s*[:：]\s*([A-Za-z0-9._:/\u4e00-\u9fa5-]{2,64})(?:\s*\(([^)]+)\)|\s|$|[.,;])/i.exec(
      line,
    );
    if (colonMatch) {
      const subjectLabel = colonMatch[1].replace(/\*\*/g, "").trim();
      const subjectKey = subjectLabel.toLowerCase().replace(/\s+/g, " ");
      if (
        ["updated", "category", "trust tier", "salience", "status", "source", "mode", "compacted_at"].includes(
          subjectKey,
        )
      ) {
        continue;
      }
      const value = colonMatch[2].trim();
      results.push({
        subjectKey,
        subjectLabel,
        value,
        rawLine: line,
        episodeId,
        evidence: colonMatch[3] || evidence || line,
      });
    }
  }
  return results;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class DreamingEngine {
  private activeDreams = new Set<string>();
  private lastDreamByUser = new Map<string, DreamDiaryEntry>();
  private configByUser = new Map<string, DreamConfig>();

  constructor(
    private readonly sandboxd: SandboxdClient,
    private readonly memory: MemoryManager,
    private readonly inbox: EventInbox,
    private readonly onEvent?: DreamEventCallback,
    private readonly defaultIdleSuspendMs = 1500,
  ) {}

  isDreaming(userId: string): boolean {
    return this.activeDreams.has(userId);
  }

  getConfig(userId: string): DreamConfig {
    return (
      this.configByUser.get(userId) ?? {
        auto_dream_enabled: true,
        min_pending_episodes: 3,
        idle_suspend_ms: this.defaultIdleSuspendMs,
      }
    );
  }

  updateConfig(userId: string, patch: Partial<DreamConfig>): DreamConfig {
    const next = { ...this.getConfig(userId), ...patch };
    this.configByUser.set(userId, next);
    return next;
  }

  getLastDream(userId: string): DreamDiaryEntry | null {
    return this.lastDreamByUser.get(userId) ?? null;
  }

  /**
   * Host-evaluated Dream Gate: skips waking a suspended MicroVM when
   * automatic idle Dreaming has zero pending episodes.
   */
  shouldAutoDream(userId: string): boolean {
    const cfg = this.getConfig(userId);
    if (!cfg.auto_dream_enabled) return false;
    if (this.activeDreams.has(userId)) return false;
    return this.memory.getPendingEpisodesCount(userId) >= cfg.min_pending_episodes;
  }

  async listDreamDiary(userId: string, limit = 30): Promise<DreamDiaryEntry[]> {
    try {
      const raw = await this.sandboxd.readFile(userId, DREAM_DIARY_PATH);
      const entries: DreamDiaryEntry[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line) as DreamDiaryEntry);
        } catch {}
      }
      if (entries.length > 0) {
        this.lastDreamByUser.set(userId, entries[entries.length - 1]);
      }
      return entries.slice(-limit).reverse();
    } catch {
      const cached = this.lastDreamByUser.get(userId);
      return cached ? [cached] : [];
    }
  }

  async runDream(
    userId: string,
    opts?: { trigger?: "manual" | "auto" | "scheduled"; force?: boolean; incognitoThreadIds?: Set<string> },
  ): Promise<DreamDiaryEntry> {
    const trigger = opts?.trigger ?? "manual";
    const force = opts?.force ?? trigger === "manual";

    // Host-evaluated gate for non-forced automatic runs
    if (!force && this.memory.getPendingEpisodesCount(userId) === 0) {
      const existing = this.lastDreamByUser.get(userId);
      if (existing) return existing;
    }

    // Serialize through per-user Event Inbox + single-flight Dream Lock
    const queued = await this.inbox.enqueueAndWait(
      {
        user_id: userId,
        source: "dream",
        title: `Offline Dreaming Consolidation (${trigger})`,
        payload: { trigger, force },
      },
      async () => this.executeDreamCycle(userId, trigger, opts?.incognitoThreadIds),
    );
    return queued.result!;
  }

  private async executeDreamCycle(
    userId: string,
    trigger: "manual" | "auto" | "scheduled",
    incognitoThreadIds?: Set<string>,
  ): Promise<DreamDiaryEntry> {
    if (this.activeDreams.has(userId)) {
      throw new Error(`Dreaming already in progress for ${userId}`);
    }
    this.activeDreams.add(userId);
    const dreamId = `dream_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const startedAt = new Date().toISOString();
    const snapshotDir = `${SNAPSHOTS_DIR}/${dreamId}`;

    let beforeState = "UNKNOWN";
    let wokeVm = false;
    let leaseId: string | undefined;

    this.onEvent?.({ kind: "dream_started", user_id: userId });

    try {
      // 0. Check VM state & auto-wake if SUSPENDED_WARM / COLD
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

      const lease = await this.sandboxd.acquireLease(userId, `dream:${dreamId}`, 120);
      leaseId = lease.lease_id;

      await this.memory.ensureMemoryLayout(userId);

      // Save lightweight pre-dream snapshot for 1-click surgical rollback
      const snapshotScript = `
const fs = require("fs");
const path = require("path");
const dst = ${JSON.stringify(snapshotDir)};
fs.mkdirSync(dst, { recursive: true });
function copySafe(src, rel) {
  if (!fs.existsSync(src)) return;
  const target = path.join(dst, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(src, target, { recursive: true });
}
copySafe("/home/agent/MEMORY.md", "MEMORY.md");
copySafe("/home/agent/memory/notes", "notes");
copySafe("/home/agent/memory/wiki", "wiki");
copySafe("/home/agent/memory/reported.md", "reported.md");
console.log("OK");
`;
      await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", snapshotScript] });

      // =====================================================================
      // PHASE 1: Orient & Gather
      // =====================================================================
      const gatherScript = `
const fs = require("fs");
const path = require("path");
function readDirFiles(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).sort()) {
    if (f.startsWith(".")) continue;
    const fp = path.join(dir, f);
    if (fs.statSync(fp).isFile()) {
      out[fp] = fs.readFileSync(fp, "utf8");
    }
  }
  return out;
}
console.log(JSON.stringify({
  memoryMd: fs.existsSync("/home/agent/MEMORY.md") ? fs.readFileSync("/home/agent/MEMORY.md", "utf8") : "",
  notes: readDirFiles("/home/agent/memory/notes"),
  wiki: readDirFiles("/home/agent/memory/wiki"),
  episodes: readDirFiles("/home/agent/memory/episodes"),
}));
`;
      const gatheredRes = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", gatherScript] });
      const gathered = JSON.parse(gatheredRes.stdout.trim()) as {
        memoryMd: string;
        notes: Record<string, string>;
        wiki: Record<string, string>;
        episodes: Record<string, string>;
      };

      let memoryMd = gathered.memoryMd || `# Long-Term Memory (${userId})\n\n## Core Facts & Rules\n`;
      const memoryMdLinesBefore = memoryMd ? memoryMd.split("\n").length : 0;
      const notesMap: Record<string, string> = { ...gathered.notes };
      const wikiMap: Record<string, string> = { ...gathered.wiki };
      const modifiedFiles = new Map<string, string>();
      const wikiPagesUpdated = new Set<string>();
      let secretsScrubbed = 0;
      let injectionsBlocked = 0;

      // Parse episodes, strictly skipping any incognito threads/records
      const allEpisodes: EpisodeRecord[] = [];
      const episodeFileRecords: Record<string, EpisodeRecord[]> = {};
      for (const [epPath, raw] of Object.entries(gathered.episodes)) {
        const list: EpisodeRecord[] = [];
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          try {
            const ep = JSON.parse(line) as EpisodeRecord;
            if (ep.incognito || (incognitoThreadIds && incognitoThreadIds.has(ep.thread_id))) {
              continue;
            }
            list.push(ep);
            allEpisodes.push(ep);
          } catch {}
        }
        episodeFileRecords[epPath] = list;
      }

      const unprocessedEpisodes = allEpisodes.filter((ep) => !ep.processed_by_dream_id);
      const episodesReviewed = unprocessedEpisodes.length;

      // =====================================================================
      // PHASE 2: Ground-Truth Mistake Correction ("Mt. Moon" Verification)
      // =====================================================================
      const groundTruthClaims = new Map<string, ClaimAssertion>();
      const verifiedEpisodes = allEpisodes
        .filter((ep) => ep.trust_tier !== "external_untrusted" && (ep.verified || ep.tool_evidence || ep.kind === "correction" || ep.kind === "tool_verified"))
        .sort((a, b) => a.ts.localeCompare(b.ts));

      for (const ep of verifiedEpisodes) {
        const combined = [ep.summary, ep.raw_excerpt, ep.tool_evidence ?? ""].join("\n");
        const clean = sanitizeMemoryContent(combined, ep.trust_tier);
        secretsScrubbed += clean.redactedSecrets.length;
        injectionsBlocked += clean.blockedInjections.length;
        const claims = extractAssertionsFromText(clean.sanitized, ep.id, ep.tool_evidence || ep.summary);
        for (const c of claims) {
          groundTruthClaims.set(c.subjectKey, c);
        }
      }

      const mistakesCorrected: MistakeCorrectionRecord[] = [];

      const applyCorrectionsToText = (filePath: string, originalText: string): string => {
        let updated = originalText;
        let fileChanged = false;
        const correctionsNoteLines: string[] = [];

        for (const claim of groundTruthClaims.values()) {
          // Look for lines mentioning the same subject with a DIFFERENT value
          const subjRegex = new RegExp(
            `(${escapeRegExp(claim.subjectLabel)}\\s*(?:is|was|are|=|:|：)\\s*)([A-Za-z0-9._:/\\u4e00-\\u9fa5-]{2,64})`,
            "gi",
          );
          let matchFound = false;
          let prevValue = "";
          updated = updated.replace(subjRegex, (full, prefix: string, existingVal: string) => {
            if (existingVal.toLowerCase() === claim.value.toLowerCase()) {
              return full;
            }
            matchFound = true;
            prevValue = existingVal;
            return `${prefix}${claim.value}`;
          });

          if (matchFound && prevValue) {
            fileChanged = true;
            const rec: MistakeCorrectionRecord = {
              path: filePath,
              subject: claim.subjectLabel,
              before: `${claim.subjectLabel} is ${prevValue}`,
              after: `${claim.subjectLabel} is ${claim.value}`,
              evidence_episode_id: claim.episodeId,
              reason: `Contradicted by verified ground-truth episode ${claim.episodeId} (${claim.evidence.slice(0, 120)})`,
            };
            mistakesCorrected.push(rec);
            correctionsNoteLines.push(
              `- [${startedAt.slice(0, 10)}] Corrected \`${claim.subjectLabel}\` from \`${prevValue}\` to \`${claim.value}\` (evidence: \`${claim.episodeId}\`; trap: do not assume \`${prevValue}\`).`,
            );
          }
        }

        if (fileChanged && correctionsNoteLines.length > 0 && filePath !== MEMORY_MD_PATH) {
          updated = `${updated.trimEnd()}\n\n## Ground-Truth Correction (${dreamId})\n${correctionsNoteLines.join("\n")}\n`;
        }
        return updated;
      };

      for (const [notePath, content] of Object.entries(notesMap)) {
        const next = applyCorrectionsToText(notePath, content);
        if (next !== content) {
          notesMap[notePath] = next;
          modifiedFiles.set(notePath, next);
        }
      }
      for (const [wikiPath, content] of Object.entries(wikiMap)) {
        if (wikiPath === WIKI_INDEX_PATH) continue;
        const next = applyCorrectionsToText(wikiPath, content);
        if (next !== content) {
          wikiMap[wikiPath] = next;
          modifiedFiles.set(wikiPath, next);
          wikiPagesUpdated.add(wikiPath);
        }
      }
      const nextMemoryAfterCorrections = applyCorrectionsToText(MEMORY_MD_PATH, memoryMd);
      if (nextMemoryAfterCorrections !== memoryMd) {
        memoryMd = nextMemoryAfterCorrections;
      }

      // =====================================================================
      // PHASE 3: Incremental Knowledge Wiki Build & Broken [[wikilink]] Repair
      // =====================================================================
      let factsAdded = 0;
      const nowDate = new Date(startedAt);
      const todayIso = startedAt.slice(0, 10);

      // Cluster unprocessed episodes into per-topic wiki pages (skipping untrusted imperatives & secrets)
      const topicBuckets = new Map<string, string[]>();
      for (const ep of unprocessedEpisodes) {
        const cleanSummary = sanitizeMemoryContent(ep.summary, ep.trust_tier);
        const cleanExcerpt = sanitizeMemoryContent(ep.raw_excerpt, ep.trust_tier);
        secretsScrubbed += cleanSummary.redactedSecrets.length + cleanExcerpt.redactedSecrets.length;
        injectionsBlocked += cleanSummary.blockedInjections.length + cleanExcerpt.blockedInjections.length;

        // If episode was external_untrusted and had injection or secret violation, drop entirely
        if (ep.trust_tier === "external_untrusted" && (cleanSummary.hasViolation || cleanExcerpt.hasViolation)) {
          continue;
        }
        if (cleanSummary.hasViolation && !cleanSummary.sanitized.replace(/\[(?:REDACTED|BLOCKED)[^\]]+\]/g, "").trim()) {
          continue;
        }

        const primaryTag = ep.tags.find((t) => t.trim()) || (ep.kind === "tracking" ? "tracking-insights" : "session-knowledge");
        const slug = slugifyTopic(primaryTag);
        const normalizedFact = normalizeRelativeDates(cleanSummary.sanitized, nowDate);
        if (!normalizedFact || normalizedFact.includes("[BLOCKED_UNTRUSTED_DIRECTIVE]")) continue;

        const bullet = `- [${ep.ts.slice(0, 10)}] ${normalizedFact}${ep.verified ? " *(verified)*" : ""} (ep:${ep.id})`;
        const list = topicBuckets.get(slug) ?? [];
        list.push(bullet);
        topicBuckets.set(slug, list);
        factsAdded += 1;
      }

      for (const [slug, bullets] of topicBuckets.entries()) {
        const wikiPath = `${WIKI_DIR}/${slug}.md`;
        const existing = wikiMap[wikiPath] ?? `# ${slug}\n\n- **Updated**: ${todayIso}\n- **Category**: wiki\n\n## Consolidated Knowledge\n`;
        const newBullets = bullets.filter((b) => !existing.includes(b.slice(0, 48)));
        if (newBullets.length > 0 || !wikiMap[wikiPath]) {
          const nextBody = `${existing.trimEnd()}\n${newBullets.join("\n")}\n`;
          wikiMap[wikiPath] = nextBody;
          modifiedFiles.set(wikiPath, nextBody);
          wikiPagesUpdated.add(wikiPath);
        }
      }

      // Collect known slugs from notes + wiki
      const knownSlugs = new Map<string, string>(); // lowerSlug -> canonicalSlug
      for (const p of [...Object.keys(notesMap), ...Object.keys(wikiMap)]) {
        const base = path.posix.basename(p, ".md");
        knownSlugs.set(base.toLowerCase(), base);
        knownSlugs.set(slugifyTopic(base), base);
      }

      // Detect and repair broken [[wikilinks]] across MEMORY.md, notes/, and wiki/
      const linksRepaired: RepairedLinkRecord[] = [];
      const brokenLinkBackrefs = new Map<string, Set<string>>(); // slug -> Set<sourcePath>

      const scanAndRepairLinks = (sourcePath: string, content: string): string => {
        const links = extractWikilinks(content);
        let updated = content;
        for (const rawTarget of links) {
          const lower = rawTarget.toLowerCase();
          const slug = slugifyTopic(rawTarget);
          if (knownSlugs.has(lower) || knownSlugs.has(slug)) continue;

          // Try fuzzy canonical match (e.g. singular/plural or prefix match)
          let canonicalMatch: string | undefined;
          for (const [k, canon] of knownSlugs.entries()) {
            if (k === `${slug}s` || `${k}s` === slug || (k.length > 4 && (k.includes(slug) || slug.includes(k)))) {
              canonicalMatch = canon;
              break;
            }
          }

          if (canonicalMatch) {
            const re = new RegExp(`\\[\\[${escapeRegExp(rawTarget)}\\]\\]`, "g");
            updated = updated.replace(re, `[[${canonicalMatch}]]`);
            linksRepaired.push({
              source_path: sourcePath,
              original_target: rawTarget,
              action: "repointed",
              resolved_path: `${WIKI_DIR}/${canonicalMatch}.md`,
            });
          } else {
            let refs = brokenLinkBackrefs.get(slug);
            if (!refs) {
              refs = new Set<string>();
              brokenLinkBackrefs.set(slug, refs);
            }
            refs.add(sourcePath);
          }
        }
        return updated;
      };

      const memAfterLinkScan = scanAndRepairLinks(MEMORY_MD_PATH, memoryMd);
      if (memAfterLinkScan !== memoryMd) memoryMd = memAfterLinkScan;
      for (const [p, c] of Object.entries(notesMap)) {
        const next = scanAndRepairLinks(p, c);
        if (next !== c) {
          notesMap[p] = next;
          modifiedFiles.set(p, next);
        }
      }
      for (const [p, c] of Object.entries(wikiMap)) {
        const next = scanAndRepairLinks(p, c);
        if (next !== c) {
          wikiMap[p] = next;
          modifiedFiles.set(p, next);
          wikiPagesUpdated.add(p);
        }
      }

      // Generate canonical wiki stub pages for unresolvable dangling [[wikilinks]]
      for (const [slug, sources] of brokenLinkBackrefs.entries()) {
        const resolvedPath = `${WIKI_DIR}/${slug}.md`;
        if (!wikiMap[resolvedPath]) {
          const stub = [
            `# ${slug}`,
            "",
            `- **Updated**: ${todayIso}`,
            `- **Category**: wiki`,
            `- **Origin**: Auto-repaired dangling wikilink during Dream \`${dreamId}\``,
            "",
            "## Referenced By",
            ...[...sources].map((s) => `- \`${s}\``),
            "",
            "## Notes",
            `- Placeholder knowledge page generated to keep the [[index]] wikilink graph healthy.`,
            "",
          ].join("\n");
          wikiMap[resolvedPath] = stub;
          modifiedFiles.set(resolvedPath, stub);
          wikiPagesUpdated.add(resolvedPath);
          knownSlugs.set(slug, slug);
          for (const src of sources) {
            linksRepaired.push({
              source_path: src,
              original_target: slug,
              action: "created_page",
              resolved_path: resolvedPath,
            });
          }
        }
      }

      // =====================================================================
      // PHASE 4: Hierarchy Promotion & Demotion (Strict <= 200 lines & <= 25 KB)
      // =====================================================================
      let entriesPromoted = 0;
      const promotedLines: string[] = [];

      // Promote corrected rules
      for (const corr of mistakesCorrected) {
        const line = `- [${todayIso}] [verified] ${corr.after} (corrected from ${corr.before}; evidence: ${corr.evidence_episode_id})`;
        if (!memoryMd.includes(corr.after)) {
          promotedLines.push(line);
          entriesPromoted += 1;
        }
      }

      // Promote high-salience (>= 0.7) non-untrusted episodes
      for (const ep of unprocessedEpisodes) {
        if (ep.trust_tier === "external_untrusted") continue;
        if (ep.salience < 0.7) continue;
        const clean = sanitizeMemoryContent(ep.summary, ep.trust_tier);
        if (clean.hasViolation || !clean.sanitized) continue;
        const normalized = normalizeRelativeDates(clean.sanitized, nowDate).replace(/\s+/g, " ").slice(0, 180);
        if (!memoryMd.includes(normalized.slice(0, 40))) {
          promotedLines.push(`- [${ep.ts.slice(0, 10)}] ${normalized}`);
          entriesPromoted += 1;
        }
      }

      if (promotedLines.length > 0) {
        memoryMd = `${memoryMd.trimEnd()}\n${promotedLines.join("\n")}\n`;
      }

      // Deduplicate identical bullet lines in MEMORY.md + scrub hygiene violations
      const seenMemLines = new Set<string>();
      const dedupedMemLines: string[] = [];
      for (const line of memoryMd.split("\n")) {
        const cleanLine = sanitizeMemoryContent(line, "verified_system");
        secretsScrubbed += cleanLine.redactedSecrets.length;
        injectionsBlocked += cleanLine.blockedInjections.length;
        if (cleanLine.hasViolation && /\[REDACTED_|\[BLOCKED_/.test(cleanLine.sanitized)) {
          // Drop lines containing secrets or prompt injections completely from MEMORY.md
          continue;
        }
        const trimmed = line.trim();
        if (trimmed.startsWith("- ")) {
          const normKey = trimmed.toLowerCase();
          if (seenMemLines.has(normKey)) continue;
          seenMemLines.add(normKey);
        }
        dedupedMemLines.push(line);
      }
      memoryMd = dedupedMemLines.join("\n");

      // Enforce hard cap (<= 200 lines & <= 25 KB): demote excess into wiki/archive-YYYY-MM-DD.md
      let entriesDemoted = 0;
      const capCheck = this.memory.enforceMemoryMdCapText(memoryMd, MEMORY_MAX_LINES - 2, MEMORY_MAX_BYTES - 256);
      if (capCheck.wasTrimmed && capCheck.demotedLines.length > 0) {
        const archiveSlug = `archive-${todayIso}`;
        const archivePath = `${WIKI_DIR}/${archiveSlug}.md`;
        const existingArchive =
          wikiMap[archivePath] ?? `# Archived Memory Details (${todayIso})\n\n> Automatically demoted from MEMORY.md during Dreaming to keep top-layer context <= 200 lines / <= 25 KB.\n\n`;
        const archiveBody = `${existingArchive.trimEnd()}\n${capCheck.demotedLines.join("\n")}\n`;
        wikiMap[archivePath] = archiveBody;
        modifiedFiles.set(archivePath, archiveBody);
        wikiPagesUpdated.add(archivePath);
        entriesDemoted = capCheck.demotedLines.length;

        const pointerLine = `- [${todayIso}] Demoted ${entriesDemoted} verbose memory entries -> [[${archiveSlug}]]`;
        const withPointer = capCheck.capped.includes(`[[${archiveSlug}]]`)
          ? capCheck.capped
          : `${capCheck.capped.trimEnd()}\n${pointerLine}\n`;
        memoryMd = this.memory.enforceMemoryMdCapText(withPointer, MEMORY_MAX_LINES, MEMORY_MAX_BYTES).capped;
      }

      // Rebuild wiki/index.md with all wiki pages
      const wikiEntries = Object.keys(wikiMap)
        .filter((p) => p !== WIKI_INDEX_PATH && p.endsWith(".md"))
        .sort();
      const wikiIndexBody = [
        "# Knowledge Wiki Index",
        "",
        `> Last consolidated by \`${dreamId}\` at ${startedAt}`,
        "",
        "## Pages",
        ...(wikiEntries.length > 0
          ? wikiEntries.map((p) => {
              const slug = path.posix.basename(p, ".md");
              const titleMatch = /^#\s+(.+)$/m.exec(wikiMap[p] ?? "");
              const title = titleMatch ? titleMatch[1].trim() : slug;
              return `- [[${slug}]] — ${title}`;
            })
          : ["- No wiki pages yet."]),
        "",
      ].join("\n");
      wikiMap[WIKI_INDEX_PATH] = wikiIndexBody;
      modifiedFiles.set(WIKI_INDEX_PATH, wikiIndexBody);

      // Abstraction ratio guard (Minor #8): actively condense verbose wiki pages if wiki > 0.85x raw source bytes
      const sourceBytes =
        Object.values(notesMap).reduce((s, c) => s + Buffer.byteLength(c, "utf8"), 0) +
        Object.values(gathered.episodes).reduce((s, c) => s + Buffer.byteLength(c, "utf8"), 0);
      const calcWikiBytes = () => Object.values(wikiMap).reduce((s, c) => s + Buffer.byteLength(c, "utf8"), 0);
      let wikiBytes = calcWikiBytes();
      let abstractionRatio = Number((wikiBytes / Math.max(256, sourceBytes)).toFixed(2));
      let wikiCondensedCount = 0;

      if (abstractionRatio > 0.85) {
        const candidatePaths = Object.keys(wikiMap)
          .filter((p) => p !== WIKI_INDEX_PATH && p.endsWith(".md"))
          .sort((a, b) => Buffer.byteLength(wikiMap[b] ?? "", "utf8") - Buffer.byteLength(wikiMap[a] ?? "", "utf8"));

        for (const wp of candidatePaths) {
          if (abstractionRatio <= 0.85) break;
          const orig = wikiMap[wp] ?? "";
          const origLines = orig.split("\n");
          if (origLines.length <= 12 && orig.length <= 600) continue;

          const kept: string[] = [];
          let bulletCount = 0;
          for (const line of origLines) {
            const t = line.trim();
            if (!t) {
              if (kept[kept.length - 1] !== "") kept.push("");
              continue;
            }
            if (t.startsWith("#") || t.startsWith("- **") || t.startsWith(">")) {
              kept.push(line);
              continue;
            }
            if (t.includes("[[") || /corrected|verified|rule/i.test(t)) {
              kept.push(line.length > 140 ? `${line.slice(0, 137)}...` : line);
              bulletCount += 1;
              continue;
            }
            if (bulletCount < 10) {
              kept.push(line.length > 120 ? `${line.slice(0, 117)}...` : line);
              bulletCount += 1;
            }
          }
          const condensed = kept.join("\n").trimEnd() + "\n";
          if (Buffer.byteLength(condensed, "utf8") < Buffer.byteLength(orig, "utf8")) {
            wikiMap[wp] = condensed;
            modifiedFiles.set(wp, condensed);
            wikiPagesUpdated.add(wp);
            wikiCondensedCount += 1;
            wikiBytes = calcWikiBytes();
            abstractionRatio = Number((wikiBytes / Math.max(256, sourceBytes)).toFixed(2));
          }
        }
      }

      // =====================================================================
      // PHASE 5: Final Hygiene Scrub, Persist, Mark Episodes, Diary & Reindex
      // =====================================================================
      modifiedFiles.set(MEMORY_MD_PATH, memoryMd);

      // Final hygiene sweep on all modified wiki/memory files
      for (const [fp, body] of modifiedFiles.entries()) {
        const clean = sanitizeMemoryContent(body, "verified_system");
        if (clean.hasViolation) {
          secretsScrubbed += clean.redactedSecrets.length;
          injectionsBlocked += clean.blockedInjections.length;
          const scrubbedLines = body
            .split("\n")
            .filter((l) => !sanitizeMemoryContent(l, "verified_system").hasViolation);
          modifiedFiles.set(fp, scrubbedLines.join("\n").trimEnd() + "\n");
        }
      }

      const finalMemoryMd = modifiedFiles.get(MEMORY_MD_PATH) ?? memoryMd;
      const memoryMdLinesAfter = finalMemoryMd ? finalMemoryMd.split("\n").length : 0;
      const memoryMdBytesAfter = Buffer.byteLength(finalMemoryMd, "utf8");

      // Mark reviewed episodes as processed
      const updatedEpisodeFiles: Record<string, string> = {};
      for (const [epPath, list] of Object.entries(episodeFileRecords)) {
        let changed = false;
        const nextList = list.map((ep) => {
          if (!ep.processed_by_dream_id) {
            changed = true;
            return { ...ep, processed_by_dream_id: dreamId };
          }
          return ep;
        });
        if (changed) {
          updatedEpisodeFiles[epPath] = nextList.map((e) => JSON.stringify(e)).join("\n") + "\n";
        }
      }

      const finishedAt = new Date().toISOString();
      const summary = `整理 ${episodesReviewed} 条片段 · 修正 ${mistakesCorrected.length} 处错误 · 修复 ${linksRepaired.length} 条链接 · 提升 ${entriesPromoted} 条 / 下沉 ${entriesDemoted} 条记忆 (MEMORY.md ${memoryMdLinesAfter}/${MEMORY_MAX_LINES} 行)`;

      const diaryEntry: DreamDiaryEntry = {
        dream_id: dreamId,
        user_id: userId,
        started_at: startedAt,
        finished_at: finishedAt,
        trigger,
        woke_vm: wokeVm,
        woke_from_state: beforeState,
        episodes_reviewed: episodesReviewed,
        facts_added: factsAdded,
        mistakes_corrected: mistakesCorrected,
        wiki_pages_updated: [...wikiPagesUpdated],
        links_repaired: linksRepaired,
        entries_promoted: entriesPromoted,
        entries_demoted: entriesDemoted,
        secrets_scrubbed: secretsScrubbed,
        injections_blocked: injectionsBlocked,
        memory_md_lines_before: memoryMdLinesBefore,
        memory_md_lines_after: memoryMdLinesAfter,
        memory_md_bytes_after: memoryMdBytesAfter,
        abstraction_ratio: abstractionRatio,
        wiki_condensed_count: wikiCondensedCount,
        snapshot_dir: snapshotDir,
        summary,
      };

      // Write all modified files + episodes + dream-diary.jsonl atomically in one VM call
      const commitPayload = {
        files: Object.fromEntries(modifiedFiles.entries()),
        episodes: updatedEpisodeFiles,
        diaryLine: JSON.stringify(diaryEntry) + "\n",
      };
      const commitScript = `
const fs = require("fs");
const path = require("path");
const payload = ${JSON.stringify(commitPayload)};
for (const [fp, content] of Object.entries(payload.files)) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content);
}
for (const [fp, content] of Object.entries(payload.episodes)) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content);
}
fs.mkdirSync("/home/agent/memory", { recursive: true });
fs.appendFileSync(${JSON.stringify(DREAM_DIARY_PATH)}, payload.diaryLine);
console.log("OK");
`;
      await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", commitScript] });

      // Rebuild hybrid BM25 + wikilink index
      await this.memory.reindex(userId);
      this.memory.setPendingEpisodesCount(userId, 0);
      this.lastDreamByUser.set(userId, diaryEntry);
      this.onEvent?.({ kind: "dream_completed", user_id: userId, dream: diaryEntry });

      return diaryEntry;
    } finally {
      if (leaseId) {
        await this.sandboxd.releaseLease(userId, leaseId).catch(() => {});
      }
      this.activeDreams.delete(userId);
      // If Dreaming woke a suspended VM automatically, re-suspend after idle delay
      if (wokeVm && beforeState === "SUSPENDED_WARM") {
        const idleMs = this.getConfig(userId).idle_suspend_ms;
        if (idleMs > 0) {
          const t = setTimeout(() => {
            void this.sandboxd.suspendSandbox(userId).catch(() => {});
          }, idleMs);
          t.unref();
        }
      }
    }
  }

  /**
   * Surgical 1-click rollback of a Dreaming pass from its pre-dream snapshot.
   */
  async rollbackDream(
    userId: string,
    dreamId: string,
  ): Promise<{ ok: boolean; dream_id: string; restored_files: string[]; reset_episodes_count: number }> {
    if (!/^dream_[a-zA-Z0-9_-]+$/.test(dreamId)) {
      throw new HttpError(400, `Invalid dream_id: ${dreamId}`);
    }
    const snapDir = `${SNAPSHOTS_DIR}/${dreamId}`;

    const restoreScript = `
const fs = require("fs");
const path = require("path");
const snapDir = ${JSON.stringify(snapDir)};
const dreamId = ${JSON.stringify(dreamId)};
if (!fs.existsSync(snapDir)) {
  console.log(JSON.stringify({ notFound: true }));
  process.exit(0);
}
const restored = [];
function restoreItem(rel, dst) {
  const src = path.join(snapDir, rel);
  if (!fs.existsSync(src)) return;
  if (fs.statSync(src).isDirectory()) {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true });
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  restored.push(dst);
}
restoreItem("MEMORY.md", "/home/agent/MEMORY.md");
restoreItem("notes", "/home/agent/memory/notes");
restoreItem("wiki", "/home/agent/memory/wiki");
restoreItem("reported.md", "/home/agent/memory/reported.md");

// Minor #13: Reset processed_by_dream_id on episodes tagged with this rolled-back dreamId
// so subsequent Dream runs cleanly re-consolidate those episodes!
let resetEpisodesCount = 0;
const epDir = ${JSON.stringify(EPISODES_DIR)};
if (fs.existsSync(epDir)) {
  for (const f of fs.readdirSync(epDir)) {
    if (!f.endsWith(".jsonl")) continue;
    const fp = path.join(epDir, f);
    const lines = fs.readFileSync(fp, "utf8").split("\\n").filter(Boolean);
    let changed = false;
    const next = lines.map((l) => {
      try {
        const obj = JSON.parse(l);
        if (obj.processed_by_dream_id === dreamId) {
          delete obj.processed_by_dream_id;
          resetEpisodesCount += 1;
          changed = true;
        }
        return JSON.stringify(obj);
      } catch { return l; }
    });
    if (changed) {
      fs.writeFileSync(fp, next.join("\\n") + "\\n");
    }
  }
}

// Mark diary entry as rolled back
if (fs.existsSync(${JSON.stringify(DREAM_DIARY_PATH)})) {
  const lines = fs.readFileSync(${JSON.stringify(DREAM_DIARY_PATH)}, "utf8").split("\\n").filter(Boolean);
  const next = lines.map((l) => {
    try {
      const obj = JSON.parse(l);
      if (obj.dream_id === dreamId) {
        obj.rolled_back = true;
        obj.rolled_back_at = new Date().toISOString();
      }
      return JSON.stringify(obj);
    } catch { return l; }
  });
  fs.writeFileSync(${JSON.stringify(DREAM_DIARY_PATH)}, next.join("\\n") + "\\n");
}
console.log(JSON.stringify({ restored, resetEpisodesCount }));
`;
    const res = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", restoreScript] });
    const parsed = JSON.parse(res.stdout.trim()) as {
      notFound?: boolean;
      restored?: string[];
      resetEpisodesCount?: number;
    };
    if (parsed.notFound) {
      throw new HttpError(404, `Snapshot not found for ${dreamId}`);
    }
    await this.memory.reindex(userId);
    this.onEvent?.({ kind: "dream_rolled_back", user_id: userId });
    return {
      ok: true,
      dream_id: dreamId,
      restored_files: parsed.restored ?? [],
      reset_episodes_count: parsed.resetEpisodesCount ?? 0,
    };
  }
}
