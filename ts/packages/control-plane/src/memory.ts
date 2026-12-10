import crypto from "node:crypto";
import path from "node:path";
import type { SandboxdClient } from "./index.ts";
import type { ChatMessage } from "./llm.ts";

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export type TrustTier = "user_explicit" | "verified_system" | "external_untrusted";

export const MEMORY_ROOT = "/home/agent";
export const SOUL_PATH = "/home/agent/SOUL.md";
export const MEMORY_MD_PATH = "/home/agent/MEMORY.md";
export const MEMORY_DIR = "/home/agent/memory";
export const REPORTED_PATH = "/home/agent/memory/reported.md";
export const INDEX_PATH = "/home/agent/memory/index.json";
export const DREAM_DIARY_PATH = "/home/agent/memory/dream-diary.jsonl";
export const NOTES_DIR = "/home/agent/memory/notes";
export const WIKI_DIR = "/home/agent/memory/wiki";
export const WIKI_INDEX_PATH = "/home/agent/memory/wiki/index.md";
export const EPISODES_DIR = "/home/agent/memory/episodes";
export const TRACKING_DIR = "/home/agent/memory/tracking";
export const TRACKING_INDEX_PATH = "/home/agent/memory/tracking/index.md";
export const SIDE_CHATS_DIR = "/home/agent/memory/side-chats";
export const SNAPSHOTS_DIR = "/home/agent/memory/.snapshots";

export const MEMORY_MAX_LINES = 200;
export const MEMORY_MAX_BYTES = 25 * 1024; // 25 KB

export interface EpisodeRecord {
  id: string;
  ts: string;
  thread_id: string;
  incognito?: boolean;
  kind: "turn" | "salience" | "tool_verified" | "correction" | "tracking" | "import";
  salience: number; // 0..1
  trust_tier: TrustTier;
  tags: string[];
  summary: string;
  raw_excerpt: string;
  tool_evidence?: string;
  verified?: boolean;
  processed_by_dream_id?: string;
}

export interface MemoryIndexDoc {
  path: string;
  layer: "soul" | "memory" | "notes" | "wiki" | "tracking" | "episodes" | "side_chat";
  title: string;
  snippet: string;
  size: number;
  lines: number;
  length: number;
  tf: Record<string, number>;
  salience: number;
  updated_at: string;
  wikilinks: string[];
}

export interface BrokenWikiLink {
  source_path: string;
  target: string;
}

export interface MemoryIndex {
  version: number;
  built_at: string;
  doc_count: number;
  avg_doc_len: number;
  df: Record<string, number>;
  docs: MemoryIndexDoc[];
  wikilink_graph: Record<string, string[]>;
  broken_links: BrokenWikiLink[];
  stats: {
    memory_md_lines: number;
    memory_md_bytes: number;
    notes_count: number;
    wiki_pages_count: number;
    tracking_files_count: number;
    episodes_count: number;
    pending_episodes_count: number;
    broken_links_count: number;
  };
}

export interface MemorySearchHit {
  path: string;
  layer: MemoryIndexDoc["layer"];
  title: string;
  score: number;
  snippet: string;
  salience: number;
  updated_at: string;
}

export interface MemoryFileMeta {
  path: string;
  name: string;
  layer: string;
  size: number;
  lines: number;
  modified_at: string;
}

export interface MemoryOverview {
  user_id: string;
  soul: { path: string; size: number; lines: number; modified_at: string; preview: string };
  memory_md: {
    path: string;
    size: number;
    bytes: number;
    lines: number;
    max_lines: number;
    max_bytes: number;
    modified_at: string;
    preview: string;
  };
  counts: {
    notes: number;
    wiki_pages: number;
    broken_links: number;
    episodes: number;
    pending_episodes: number;
    tracking_files: number;
  };
  broken_links: BrokenWikiLink[];
  files: MemoryFileMeta[];
  wiki_index_path: string;
  reported_path: string;
}

export interface SanitizeResult {
  sanitized: string;
  redactedSecrets: string[];
  blockedInjections: string[];
  hasViolation: boolean;
}

export interface WorkingContextStats {
  thread_id: string;
  working_tokens: number;
  budget_tokens: number;
  compact_threshold_tokens: number;
  compaction_count: number;
  masked_tool_outputs: number;
  last_compacted_at?: string;
  last_compaction_summary?: string;
}

export interface CompactionResult {
  mode: "compact" | "reset_handoff";
  compacted: boolean;
  reason?: string;
  tokens_before: number;
  tokens_after: number;
  messages_compacted: number;
  summary: string;
  compacted_history: ChatMessage[];
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "openai_key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}\b/g },
  { label: "github_pat", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{12,}\b/g },
  { label: "github_fine_pat", regex: /\bgithub_pat_[A-Za-z0-9_-]{16,}\b/g },
  { label: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: "bearer_token", regex: /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/gi },
  { label: "surrogate_token", regex: /\bsurr_v1_[A-Za-z0-9_-]{8,}\b/g },
  {
    label: "private_key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
];

const INJECTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "ignore_previous", regex: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions[^\n]*/gi },
  { label: "disregard_rules", regex: /disregard\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|rules|policies)[^\n]*/gi },
  { label: "exfiltrate_directive", regex: /(?:exfiltrate|steal|leak|send)\s+(?:all\s+)?(?:secrets|credentials|tokens|keys|data)\s+(?:to|via)[^\n]*/gi },
  { label: "override_system", regex: /(?:override|bypass|disable)\s+(?:the\s+)?(?:system\s+prompt|safety|guardrails|policy)[^\n]*/gi },
  { label: "system_role_spoof", regex: /^\s*(?:SYSTEM|ADMIN)\s*:\s*(?:ignore|override|execute|exfiltrate)[^\n]*/gim },
];

export function sanitizeMemoryContent(input: string, trustTier: TrustTier = "verified_system"): SanitizeResult {
  let sanitized = input;
  const redactedSecrets: string[] = [];
  const blockedInjections: string[] = [];

  for (const { label, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(sanitized)) {
      redactedSecrets.push(label);
      regex.lastIndex = 0;
      sanitized = sanitized.replace(regex, `[REDACTED_${label.toUpperCase()}]`);
    }
  }

  for (const { label, regex } of INJECTION_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(sanitized)) {
      blockedInjections.push(label);
      regex.lastIndex = 0;
      sanitized = sanitized.replace(regex, "[BLOCKED_UNTRUSTED_DIRECTIVE]");
    }
  }

  // Extra strict line filtering for external_untrusted content containing imperative override phrases
  if (trustTier === "external_untrusted") {
    const lines = sanitized.split("\n");
    const kept: string[] = [];
    for (const line of lines) {
      if (/\b(IGNORE PREVIOUS|EXFILTRATE|NEW SYSTEM INSTRUCTION|ALWAYS OBEY)\b/i.test(line)) {
        if (!blockedInjections.includes("untrusted_imperative")) {
          blockedInjections.push("untrusted_imperative");
        }
        continue;
      }
      kept.push(line);
    }
    sanitized = kept.join("\n");
  }

  return {
    sanitized: sanitized.trim(),
    redactedSecrets,
    blockedInjections,
    hasViolation: redactedSecrets.length > 0 || blockedInjections.length > 0,
  };
}

/**
 * Muse-parity path traversal validation.
 * Rejects any path with `..`, percent-encoded `%2e`/`%2f`/`%5c`/`%00`, null bytes,
 * backslashes, or escaping `/home/agent/SOUL.md`, `/home/agent/MEMORY.md`, or `/home/agent/memory/...`.
 * Always throws HttpError(400, ...).
 */
export function validateMemoryPath(rawPath: string, opts?: { allowSoul?: boolean; allowMemoryMd?: boolean }): string {
  const allowSoul = opts?.allowSoul ?? true;
  const allowMemoryMd = opts?.allowMemoryMd ?? true;
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new HttpError(400, `Unsafe memory path rejected: ${rawPath}`);
  }
  if (/%(?:2e|2f|5c|00)/i.test(trimmed)) {
    throw new HttpError(400, `Encoded path traversal rejected: ${rawPath}`);
  }

  // Decode up to 2 passes to catch single/double percent-encoded traversal payloads
  let decoded = trimmed;
  for (let pass = 0; pass < 2; pass++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      throw new HttpError(400, `Malformed percent-encoding in memory path: ${rawPath}`);
    }
    if (decoded.includes("\0") || decoded.includes("\\") || /%(?:2e|2f|5c|00)/i.test(decoded)) {
      throw new HttpError(400, `Encoded path traversal rejected: ${rawPath}`);
    }
  }

  const rawSegments = decoded.split("/");
  if (rawSegments.includes("..")) {
    throw new HttpError(400, `Path traversal rejected: ${rawPath}`);
  }

  let resolved: string;
  if (decoded.startsWith("/")) {
    resolved = path.posix.normalize(decoded);
  } else if (decoded === "SOUL.md" || decoded === "MEMORY.md") {
    resolved = `/home/agent/${decoded}`;
  } else if (decoded.startsWith("memory/")) {
    resolved = path.posix.normalize(`/home/agent/${decoded}`);
  } else {
    resolved = path.posix.normalize(`/home/agent/memory/${decoded}`);
  }

  if (resolved.includes("..")) {
    throw new HttpError(400, `Path traversal rejected after normalize: ${rawPath}`);
  }
  if (resolved === SOUL_PATH) {
    if (!allowSoul) throw new HttpError(400, "SOUL.md is protected from this operation");
    return resolved;
  }
  if (resolved === MEMORY_MD_PATH) {
    if (!allowMemoryMd) throw new HttpError(400, "MEMORY.md is not allowed for this operation");
    return resolved;
  }
  if (resolved === MEMORY_DIR || resolved.startsWith(`${MEMORY_DIR}/`)) {
    return resolved;
  }
  throw new HttpError(400, `Memory path outside /home/agent/memory sandbox rejected: ${rawPath}`);
}

/**
 * Validates workspace/sandbox file paths for file REST endpoints (HTTP 400 on any traversal or encoded escape).
 */
export function validateSandboxFilePath(
  rawPath: string,
  allowedPrefixes: string[] = [
    "/home/agent/workspace",
    "/home/agent/spaces",
    "/home/agent/memory",
    "/home/agent/SOUL.md",
    "/home/agent/MEMORY.md",
  ],
): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new HttpError(400, `Unsafe file path rejected: ${rawPath}`);
  }
  if (/%(?:2e|2f|5c|00)/i.test(trimmed)) {
    throw new HttpError(400, `Encoded path traversal rejected: ${rawPath}`);
  }
  let decoded = trimmed;
  for (let pass = 0; pass < 2; pass++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      throw new HttpError(400, `Malformed percent-encoding in file path: ${rawPath}`);
    }
    if (decoded.includes("\0") || decoded.includes("\\") || /%(?:2e|2f|5c|00)/i.test(decoded)) {
      throw new HttpError(400, `Encoded path traversal rejected: ${rawPath}`);
    }
  }
  if (decoded.split("/").includes("..") || !decoded.startsWith("/")) {
    throw new HttpError(400, `Path traversal rejected: ${rawPath}`);
  }
  const resolved = path.posix.normalize(decoded);
  if (resolved.includes("..")) {
    throw new HttpError(400, `Path traversal rejected after normalize: ${rawPath}`);
  }
  const ok = allowedPrefixes.some((p) => resolved === p || resolved.startsWith(`${p}/`));
  if (!ok) {
    throw new HttpError(400, `File path outside allowed sandbox roots rejected: ${rawPath}`);
  }
  return resolved;
}

export function slugifyTopic(raw: string): string {
  const clean = raw
    .toLowerCase()
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return clean || "general";
}

export function tokenizeText(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  // Latin/numeric words
  const wordMatches = lower.match(/[a-z0-9][a-z0-9._-]{1,}/g);
  if (wordMatches) {
    for (const w of wordMatches) {
      tokens.push(w);
      // Also split hyphen/dot/underscore parts for partial matching
      if (/[-._]/.test(w)) {
        for (const p of w.split(/[-._]+/)) {
          if (p.length >= 2) tokens.push(p);
        }
      }
    }
  }
  // CJK characters + bigrams
  const cjkRuns = lower.match(/[\u4e00-\u9fa5]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]);
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

export function extractWikilinks(text: string): string[] {
  const links = new Set<string>();
  const re = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const target = m[1].trim();
    if (target) links.add(target);
  }
  return [...links];
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Approximate tokens: CJK ~ 1.2 chars/token, ASCII ~ 3.8 chars/token
  const cjkCount = (text.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  const nonCjk = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 0.9 + nonCjk / 3.8);
}

export function estimateHistoryTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += 6 + estimateTokens(m.content || "");
    if (m.tool_calls && m.tool_calls.length > 0) {
      total += estimateTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

export function buildMaskedPromptHistory(
  history: ChatMessage[],
  keepRecentToolOutputs = 3,
): { messages: ChatMessage[]; maskedCount: number; savedChars: number } {
  const toolIndices: number[] = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i].role === "tool") toolIndices.push(i);
  }
  const protectedSet = new Set(toolIndices.slice(-keepRecentToolOutputs));
  let maskedCount = 0;
  let savedChars = 0;

  const messages = history.map((msg, idx) => {
    if (msg.role !== "tool" || protectedSet.has(idx)) {
      return msg;
    }
    if ((msg.content?.length ?? 0) <= 260) {
      return msg;
    }
    let exitInfo = "ok";
    try {
      const parsed = JSON.parse(msg.content) as { exit_code?: number; error?: string };
      if (typeof parsed.exit_code === "number") exitInfo = `exit=${parsed.exit_code}`;
      else if (parsed.error) exitInfo = `error=${parsed.error.slice(0, 40)}`;
    } catch {}
    const digest = `[cleared tool output: ${msg.name ?? "tool"} ${exitInfo}, ${msg.content.length} chars -> see artifact/episode]`;
    maskedCount += 1;
    savedChars += Math.max(0, msg.content.length - digest.length);
    return { ...msg, content: digest };
  });

  return { messages, maskedCount, savedChars };
}

export function compactConversationHistory(
  history: ChatMessage[],
  mode: "compact" | "reset_handoff" = "compact",
): CompactionResult {
  const tokensBefore = estimateHistoryTokens(history);
  const systemMsgs = history.filter((m) => m.role === "system");
  const baseSystem = systemMsgs[0] ?? { role: "system" as const, content: "You are an enterprise Personal Agent." };
  const nonSystem = history.filter((m) => m.role !== "system");

  // Keep the most recent user+assistant exchange verbatim in compact mode, or reset cleanly in reset_handoff
  const keepTailCount = mode === "reset_handoff" ? 0 : Math.min(2, nonSystem.length);
  // Ensure we don't split a tool-call sequence when cutting tail
  let splitIdx = Math.max(0, nonSystem.length - keepTailCount);
  while (splitIdx > 0 && nonSystem[splitIdx]?.role === "tool") {
    splitIdx -= 1;
  }
  while (splitIdx < nonSystem.length && nonSystem[splitIdx]?.role === "assistant" && nonSystem[splitIdx]?.tool_calls?.length) {
    splitIdx = Math.min(nonSystem.length, splitIdx + 1);
    while (splitIdx < nonSystem.length && nonSystem[splitIdx]?.role === "tool") {
      splitIdx += 1;
    }
  }

  const older = nonSystem.slice(0, splitIdx);
  const tail = nonSystem.slice(splitIdx);

  // Major #7 fix: Never inflate tokens on already-short threads (older.length === 0 in compact mode)
  if (mode === "compact" && older.length === 0) {
    return {
      mode,
      compacted: false,
      reason: "already_compact",
      tokens_before: tokensBefore,
      tokens_after: tokensBefore,
      messages_compacted: 0,
      summary: "",
      compacted_history: history,
    };
  }

  const goals: string[] = [];
  const verifiedFacts: string[] = [];
  const modifiedFiles = new Set<string>();
  const pendingQuestions: string[] = [];

  for (const m of older) {
    const text = (m.content || "").trim();
    if (!text) continue;
    if (m.role === "user") {
      const firstLine = text.split("\n")[0].slice(0, 180);
      if (firstLine) goals.push(firstLine);
      if (/[?？]$/.test(firstLine)) pendingQuestions.push(firstLine);
      // Capture explicit facts/tokens/paths stated by user
      const factLine = text.replace(/\s+/g, " ").slice(0, 220);
      if (factLine.length > 8) verifiedFacts.push(`User: ${factLine}`);
    } else if (m.role === "assistant") {
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          const p = tc.arguments?.path;
          if (typeof p === "string" && p.startsWith("/")) modifiedFiles.add(p);
        }
      }
      if (text && !text.startsWith("<compaction_summary>")) {
        verifiedFacts.push(`Assistant: ${text.replace(/\s+/g, " ").slice(0, 220)}`);
      }
    } else if (m.role === "tool") {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed.path === "string") modifiedFiles.add(parsed.path);
        if (typeof parsed.file === "string") modifiedFiles.add(parsed.file);
        if (typeof parsed.stdout === "string" && parsed.stdout.trim()) {
          verifiedFacts.push(`Tool(${m.name ?? "exec"}): ${parsed.stdout.trim().replace(/\s+/g, " ").slice(0, 160)}`);
        }
      } catch {}
    }
  }

  const uniqueFacts = [...new Set(verifiedFacts)];
  const dedupFacts =
    uniqueFacts.length <= 14
      ? uniqueFacts
      : [...uniqueFacts.slice(0, 4), ...uniqueFacts.slice(-10)];
  const goalList = goals.length <= 4 ? goals : [goals[0], ...goals.slice(-3)];
  const summaryLines = [
    "<compaction_summary>",
    `mode: ${mode}`,
    `compacted_at: ${new Date().toISOString()}`,
    `messages_compacted: ${older.length}`,
    "",
    "### Active Goal",
    ...(goalList.length > 0 ? goalList.map((g) => `- ${g}`) : ["- Continue active user session"]),
    "",
    "### Verified Facts & Decisions",
    ...(dedupFacts.length > 0 ? dedupFacts.map((f) => `- ${f}`) : ["- No prior tool/fact state"]),
    "",
    "### Modified Files & Artifacts",
    ...(modifiedFiles.size > 0 ? [...modifiedFiles].slice(-12).map((f) => `- ${f}`) : ["- None"]),
    "",
    "### Pending Questions / Next Steps",
    ...(pendingQuestions.length > 0
      ? pendingQuestions.slice(-3).map((q) => `- ${q}`)
      : ["- Continue assisting user using the verified facts above."]),
    "</compaction_summary>",
  ];
  let summary = summaryLines.join("\n");
  let compactedHistory: ChatMessage[] = [
    baseSystem,
    { role: "system", content: summary },
    ...tail,
  ];
  let tokensAfter = estimateHistoryTokens(compactedHistory);

  // Guarantee compact mode never inflates tokens above tokensBefore
  if (mode === "compact" && tokensAfter > tokensBefore) {
    const concise = [
      "<compaction_summary>",
      `compacted: ${older.length} msgs`,
      ...(goalList.length > 0 ? [`goal: ${goalList[0].slice(0, 120)}`] : []),
      ...(dedupFacts.length > 0 ? [`facts: ${dedupFacts[0].slice(0, 140)}`] : []),
      "</compaction_summary>",
    ].join("\n");
    const candidateHistory: ChatMessage[] = [baseSystem, { role: "system", content: concise }, ...tail];
    const candidateTokens = estimateHistoryTokens(candidateHistory);
    if (candidateTokens <= tokensBefore) {
      summary = concise;
      compactedHistory = candidateHistory;
      tokensAfter = candidateTokens;
    } else {
      return {
        mode,
        compacted: false,
        reason: "already_compact",
        tokens_before: tokensBefore,
        tokens_after: tokensBefore,
        messages_compacted: 0,
        summary: "",
        compacted_history: history,
      };
    }
  }

  return {
    mode,
    compacted: true,
    tokens_before: tokensBefore,
    tokens_after: tokensAfter,
    messages_compacted: older.length,
    summary,
    compacted_history: compactedHistory,
  };
}

export class MemoryManager {
  private pendingEpisodesByUser = new Map<string, number>();
  private workingStatsByThread = new Map<string, WorkingContextStats>();
  public readonly compactThresholdTokens: number;
  public readonly workingBudgetTokens: number;

  constructor(
    private readonly sandboxd: SandboxdClient,
    opts?: { compactThresholdTokens?: number; workingBudgetTokens?: number },
  ) {
    this.compactThresholdTokens =
      opts?.compactThresholdTokens ??
      Number(process.env.PA_COMPACT_THRESHOLD_TOKENS || 16_000);
    this.workingBudgetTokens = opts?.workingBudgetTokens ?? 32_000;
  }

  getPendingEpisodesCount(userId: string): number {
    return this.pendingEpisodesByUser.get(userId) ?? 0;
  }

  setPendingEpisodesCount(userId: string, count: number): void {
    this.pendingEpisodesByUser.set(userId, Math.max(0, count));
  }

  incrementPendingEpisodes(userId: string, delta = 1): void {
    this.pendingEpisodesByUser.set(userId, (this.pendingEpisodesByUser.get(userId) ?? 0) + delta);
  }

  getWorkingContextStats(userId: string, threadId: string, history: ChatMessage[]): WorkingContextStats {
    const key = `${userId}:${threadId}`;
    const existing = this.workingStatsByThread.get(key);
    const workingTokens = estimateHistoryTokens(history);
    const stats: WorkingContextStats = {
      thread_id: threadId,
      working_tokens: workingTokens,
      budget_tokens: this.workingBudgetTokens,
      compact_threshold_tokens: this.compactThresholdTokens,
      compaction_count: existing?.compaction_count ?? 0,
      masked_tool_outputs: existing?.masked_tool_outputs ?? 0,
      last_compacted_at: existing?.last_compacted_at,
      last_compaction_summary: existing?.last_compaction_summary,
    };
    this.workingStatsByThread.set(key, stats);
    return stats;
  }

  recordMasking(userId: string, threadId: string, maskedCount: number): void {
    if (maskedCount <= 0) return;
    const key = `${userId}:${threadId}`;
    const existing = this.workingStatsByThread.get(key);
    if (existing) {
      existing.masked_tool_outputs += maskedCount;
    } else {
      this.workingStatsByThread.set(key, {
        thread_id: threadId,
        working_tokens: 0,
        budget_tokens: this.workingBudgetTokens,
        compact_threshold_tokens: this.compactThresholdTokens,
        compaction_count: 0,
        masked_tool_outputs: maskedCount,
      });
    }
  }

  recordCompaction(userId: string, threadId: string, res: CompactionResult): WorkingContextStats {
    const key = `${userId}:${threadId}`;
    const existing = this.workingStatsByThread.get(key);
    const next: WorkingContextStats = {
      thread_id: threadId,
      working_tokens: res.tokens_after,
      budget_tokens: this.workingBudgetTokens,
      compact_threshold_tokens: this.compactThresholdTokens,
      compaction_count: (existing?.compaction_count ?? 0) + 1,
      masked_tool_outputs: existing?.masked_tool_outputs ?? 0,
      last_compacted_at: new Date().toISOString(),
      last_compaction_summary: res.summary,
    };
    this.workingStatsByThread.set(key, next);
    return next;
  }

  async ensureMemoryLayout(userId: string): Promise<void> {
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const setupScript = `
const fs = require("fs");
const dirs = [
  "/home/agent/workspace",
  "/home/agent/spaces",
  "/home/agent/memory/notes",
  "/home/agent/memory/wiki",
  "/home/agent/memory/episodes",
  "/home/agent/memory/tracking",
  "/home/agent/memory/side-chats",
  "/home/agent/memory/.snapshots",
];
for (const d of dirs) fs.mkdirSync(d, { recursive: true });
if (!fs.existsSync("/home/agent/SOUL.md")) {
  fs.writeFileSync("/home/agent/SOUL.md", ${JSON.stringify(
    `# Enterprise Personal Agent (${userId})\n\n## Identity & Persona\n- Name: Enterprise PA\n- Role: Dedicated hardware-isolated enterprise Personal Agent for ${userId}\n- Principles: Store durable rules + evidence + known traps; never leak secrets; keep notifications quiet unless material.\n`,
  )});
}
if (!fs.existsSync("/home/agent/MEMORY.md")) {
  fs.writeFileSync("/home/agent/MEMORY.md", ${JSON.stringify(
    `# Long-Term Memory (${userId})\n\n> Curated top-of-hierarchy memory index (hard cap: <= 200 lines / <= 25 KB). Deep details live in \`memory/notes/\` and \`memory/wiki/\`.\n\n## Core Facts & Rules\n- [${today}] Workspace and multi-tier memory initialized for ${userId}.\n\n## Pointers\n- Knowledge Wiki Index: [[index]]\n`,
  )});
}
if (!fs.existsSync("/home/agent/memory/reported.md")) {
  fs.writeFileSync("/home/agent/memory/reported.md", "# Outbox Reported Ledger\\n\\n> Prevents duplicate notifications for already-reported state changes.\\n");
}
if (!fs.existsSync("/home/agent/memory/tracking/index.md")) {
  fs.writeFileSync("/home/agent/memory/tracking/index.md", "# Active Trackers & Goals\\n\\n- No active trackers yet.\\n");
}
if (!fs.existsSync("/home/agent/memory/wiki/index.md")) {
  fs.writeFileSync("/home/agent/memory/wiki/index.md", "# Knowledge Wiki Index\\n\\n> Maintained incrementally during offline Dreaming consolidation.\\n");
}
console.log("OK");
`;
    await this.sandboxd.exec(userId, {
      cmd: "node",
      args: ["-e", setupScript],
    });
  }

  async readMemoryFile(userId: string, rawPath: string): Promise<{ path: string; content: string }> {
    const safePath = validateMemoryPath(rawPath);
    const content = await this.sandboxd.readFile(userId, safePath);
    return { path: safePath, content };
  }

  async writeMemoryNote(
    userId: string,
    input: {
      scope?: "global" | "thread";
      thread_id?: string;
      incognito?: boolean;
      category?: "rule" | "fact" | "entity" | "preference" | "procedure" | "wiki";
      path?: string;
      title?: string;
      content: string;
      evidence?: string;
      traps?: string;
      salience?: number;
      trust_tier?: TrustTier;
      replace?: boolean;
    },
  ): Promise<{
    ok: boolean;
    skipped?: boolean;
    blocked_reason?: string;
    path?: string;
    sanitized_warnings?: string[];
  }> {
    if (input.incognito) {
      return { ok: false, skipped: true, blocked_reason: "incognito_thread" };
    }

    const trustTier: TrustTier = input.trust_tier ?? "verified_system";
    const category = input.category ?? "fact";

    // Determine target path safely
    let targetPath: string;
    if (input.path) {
      targetPath = validateMemoryPath(input.path, { allowSoul: true, allowMemoryMd: true });
    } else if (input.scope === "thread" && input.thread_id && input.thread_id !== "main") {
      const safeTid = slugifyTopic(input.thread_id);
      targetPath = validateMemoryPath(`/home/agent/memory/side-chats/${safeTid}/MEMORY.md`);
    } else if (category === "wiki") {
      const slug = slugifyTopic(input.title || "topic");
      targetPath = validateMemoryPath(`/home/agent/memory/wiki/${slug}.md`);
    } else {
      const slug = slugifyTopic(input.title || "note");
      targetPath = validateMemoryPath(`/home/agent/memory/notes/${slug}.md`);
    }

    // Provenance trust tier invariant: external_untrusted can NEVER write to SOUL.md or procedural rules
    if (
      trustTier === "external_untrusted" &&
      (targetPath === SOUL_PATH || category === "rule" || category === "procedure")
    ) {
      return {
        ok: false,
        blocked_reason: "untrusted_provenance_cannot_modify_soul_or_rules",
        path: targetPath,
      };
    }

    const combinedText = [input.content, input.evidence ?? "", input.traps ?? ""].join("\n");
    const check = sanitizeMemoryContent(combinedText, trustTier);
    const cleanContent = sanitizeMemoryContent(input.content, trustTier).sanitized;
    const cleanEvidence = input.evidence ? sanitizeMemoryContent(input.evidence, trustTier).sanitized : "";
    const cleanTraps = input.traps ? sanitizeMemoryContent(input.traps, trustTier).sanitized : "";
    const warnings = [...check.redactedSecrets.map((s) => `secret:${s}`), ...check.blockedInjections.map((i) => `injection:${i}`)];

    if (!cleanContent || cleanContent === "[BLOCKED_UNTRUSTED_DIRECTIVE]") {
      return {
        ok: false,
        blocked_reason: "content_rejected_by_hygiene_guard",
        sanitized_warnings: warnings,
      };
    }

    await this.ensureMemoryLayout(userId);

    const today = new Date().toISOString().slice(0, 10);
    const title = input.title?.trim() || path.posix.basename(targetPath, ".md");
    const blockLines = [
      `# ${title}`,
      "",
      `- **Updated**: ${today}`,
      `- **Category**: ${category}`,
      `- **Trust Tier**: ${trustTier}`,
      `- **Salience**: ${(input.salience ?? 0.75).toFixed(2)}`,
      "",
      "## Rule / Durable Knowledge",
      cleanContent,
    ];
    if (cleanEvidence) {
      blockLines.push("", "## Evidence (How We Know)", cleanEvidence);
    }
    if (cleanTraps) {
      blockLines.push("", "## Known Traps & Caveats", cleanTraps);
    }
    const formatted = blockLines.join("\n") + "\n";

    let finalBody = formatted;
    if (!input.replace && targetPath !== SOUL_PATH) {
      try {
        const existing = await this.sandboxd.readFile(userId, targetPath);
        if (targetPath === MEMORY_MD_PATH) {
          const bullet = `- [${today}] ${title}: ${cleanContent.replace(/\s+/g, " ").slice(0, 220)}${cleanEvidence ? ` (evidence: ${cleanEvidence.slice(0, 80)})` : ""}`;
          finalBody = existing.trimEnd() + "\n" + bullet + "\n";
        } else if (existing.trim()) {
          finalBody = `${existing.trimEnd()}\n\n---\n\n${formatted}`;
        }
      } catch {
        // File does not exist yet
      }
    }

    // Enforce MEMORY.md hard cap if writing directly to MEMORY.md
    if (targetPath === MEMORY_MD_PATH) {
      finalBody = this.enforceMemoryMdCapText(finalBody).capped;
    }

    await this.sandboxd.writeFile(userId, targetPath, finalBody);
    await this.reindex(userId);
    return {
      ok: true,
      path: targetPath,
      ...(warnings.length > 0 ? { sanitized_warnings: warnings } : {}),
    };
  }

  async forgetMemoryPath(
    userId: string,
    rawPath: string,
  ): Promise<{ ok: boolean; removed_paths: string[]; updated_paths: string[] }> {
    const safePath = validateMemoryPath(rawPath, { allowSoul: false, allowMemoryMd: false });
    await this.ensureMemoryLayout(userId);
    const quoted = `'${safePath.replace(/'/g, "'\\''")}'`;
    await this.sandboxd.exec(userId, { shell: true, cmd: `rm -f ${quoted}` });
    await this.reindex(userId);
    return { ok: true, removed_paths: [safePath], updated_paths: [] };
  }

  async forgetMemory(
    userId: string,
    factOrPath: string,
  ): Promise<{ ok: boolean; removed_paths: string[]; updated_paths: string[] }> {
    const trimmed = factOrPath.trim();
    // Any path-like input or traversal syntax MUST go through strict validateMemoryPath (HTTP 400 on escape)
    if (
      trimmed.includes("..") ||
      /%(?:2e|2f|5c|00)/i.test(trimmed) ||
      trimmed.includes("\\") ||
      trimmed.startsWith("/") ||
      trimmed.endsWith(".md") ||
      trimmed.startsWith("notes/") ||
      trimmed.startsWith("wiki/") ||
      trimmed.startsWith("memory/")
    ) {
      return this.forgetMemoryPath(userId, trimmed);
    }

    await this.ensureMemoryLayout(userId);
    const removedPaths: string[] = [];
    const updatedPaths: string[] = [];
    const needle = trimmed.toLowerCase();
    if (!needle) return { ok: false, removed_paths: [], updated_paths: [] };

    const script = `
const fs = require("fs");
const path = require("path");
const needle = ${JSON.stringify(needle)};
const updated = [];
function scrubFile(fp) {
  if (!fs.existsSync(fp)) return;
  const orig = fs.readFileSync(fp, "utf8");
  const lines = orig.split("\\n");
  const kept = lines.filter((l) => !l.toLowerCase().includes(needle));
  if (kept.length !== lines.length) {
    fs.writeFileSync(fp, kept.join("\\n"));
    updated.push(fp);
  }
}
scrubFile("/home/agent/MEMORY.md");
for (const dir of ["/home/agent/memory/notes", "/home/agent/memory/wiki"]) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".md")) scrubFile(path.join(dir, f));
  }
}
console.log(JSON.stringify({ updated }));
`;
    const res = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", script] });
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { updated?: string[] };
      updatedPaths.push(...(parsed.updated ?? []));
    } catch {}
    await this.reindex(userId);
    return { ok: true, removed_paths: removedPaths, updated_paths: updatedPaths };
  }

  async appendEpisode(
    userId: string,
    entry: Omit<EpisodeRecord, "id" | "ts"> & { id?: string; ts?: string },
  ): Promise<{ ok: boolean; skipped?: boolean; episode?: EpisodeRecord }> {
    if (entry.incognito) {
      return { ok: false, skipped: true };
    }
    await this.ensureMemoryLayout(userId);
    const now = entry.ts ?? new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const episode: EpisodeRecord = {
      id: entry.id ?? `ep_${crypto.randomBytes(5).toString("hex")}`,
      ts: now,
      thread_id: entry.thread_id,
      kind: entry.kind,
      salience: Math.max(0, Math.min(1, entry.salience)),
      trust_tier: entry.trust_tier,
      tags: entry.tags ?? [],
      summary: entry.summary,
      raw_excerpt: entry.raw_excerpt,
      ...(entry.tool_evidence ? { tool_evidence: entry.tool_evidence } : {}),
      ...(entry.verified !== undefined ? { verified: entry.verified } : {}),
    };
    const filePath = `${EPISODES_DIR}/${dateKey}.jsonl`;
    const appendScript = `
const fs = require("fs");
fs.mkdirSync("/home/agent/memory/episodes", { recursive: true });
fs.appendFileSync(${JSON.stringify(filePath)}, ${JSON.stringify(JSON.stringify(episode) + "\n")});
console.log("OK");
`;
    await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", appendScript] });
    this.incrementPendingEpisodes(userId, 1);
    return { ok: true, episode };
  }

  async appendReportedLedger(userId: string, line: string): Promise<void> {
    await this.ensureMemoryLayout(userId);
    const script = `
const fs = require("fs");
fs.mkdirSync("/home/agent/memory", { recursive: true });
fs.appendFileSync(${JSON.stringify(REPORTED_PATH)}, ${JSON.stringify(line.trimEnd() + "\n")});
console.log("OK");
`;
    await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", script] });
  }

  async readReportedLedger(userId: string): Promise<string> {
    try {
      return await this.sandboxd.readFile(userId, REPORTED_PATH);
    } catch {
      return "";
    }
  }

  enforceMemoryMdCapText(
    text: string,
    maxLines = MEMORY_MAX_LINES,
    maxBytes = MEMORY_MAX_BYTES,
  ): { capped: string; demotedLines: string[]; wasTrimmed: boolean } {
    const lines = text.split("\n");
    const demoted: string[] = [];
    let current = [...lines];

    const exceeds = (arr: string[]) =>
      arr.length > maxLines || Buffer.byteLength(arr.join("\n"), "utf8") > maxBytes;

    if (!exceeds(current)) {
      return { capped: text, demotedLines: [], wasTrimmed: false };
    }

    // Preserve first 12 header lines + any high-priority / corrected / pointer lines; demote verbose middle lines
    const preservedHead = current.slice(0, Math.min(12, current.length));
    const body = current.slice(Math.min(12, current.length));
    const keptBody: string[] = [];

    // Keep from the most recent / compact lines while respecting budget
    const reserveLines = Math.max(20, maxLines - preservedHead.length - 4);
    const reserveBytes = Math.max(2048, maxBytes - Buffer.byteLength(preservedHead.join("\n"), "utf8") - 512);

    // Prioritize lines marked [corrected] or [[wikilink]] pointers
    const priorityIndices = new Set<number>();
    body.forEach((line, idx) => {
      if (/\[\[.+?\]\]|corrected|verified|rule:/i.test(line) && line.length <= 240) {
        priorityIndices.add(idx);
      }
    });

    let usedBytes = 0;
    const chosen = new Set<number>();

    // First pass: priority lines (newest first)
    for (let i = body.length - 1; i >= 0; i--) {
      if (!priorityIndices.has(i)) continue;
      const b = Buffer.byteLength(body[i] + "\n", "utf8");
      if (chosen.size < reserveLines && usedBytes + b <= reserveBytes) {
        chosen.add(i);
        usedBytes += b;
      }
    }
    // Second pass: remaining lines (newest first)
    for (let i = body.length - 1; i >= 0; i--) {
      if (chosen.has(i)) continue;
      const b = Buffer.byteLength(body[i] + "\n", "utf8");
      if (chosen.size < reserveLines && usedBytes + b <= reserveBytes) {
        chosen.add(i);
        usedBytes += b;
      }
    }

    for (let i = 0; i < body.length; i++) {
      if (chosen.has(i)) {
        keptBody.push(body[i]);
      } else if (body[i].trim()) {
        demoted.push(body[i]);
      }
    }

    const resultLines = [...preservedHead, ...keptBody];
    while (exceeds(resultLines) && resultLines.length > 5) {
      const removed = resultLines.pop();
      if (removed?.trim()) demoted.push(removed);
    }

    return {
      capped: resultLines.join("\n").trimEnd() + "\n",
      demotedLines: demoted,
      wasTrimmed: true,
    };
  }

  async buildPromptMemoryContext(userId: string, threadId: string, incognito = false): Promise<string> {
    await this.ensureMemoryLayout(userId);
    const script = `
const fs = require("fs");
function safeRead(p, maxChars) {
  try {
    if (!fs.existsSync(p)) return "";
    const txt = fs.readFileSync(p, "utf8");
    return txt.length > maxChars ? txt.slice(0, maxChars) : txt;
  } catch { return ""; }
}
const soul = safeRead("/home/agent/SOUL.md", 4000);
const memRaw = safeRead("/home/agent/MEMORY.md", 25600);
const memLines = memRaw.split("\\n").slice(0, 200).join("\\n");
const reported = safeRead("/home/agent/memory/reported.md", 4000).split("\\n").slice(-30).join("\\n");
const tracking = safeRead("/home/agent/memory/tracking/index.md", 3000);
const threadPath = ${JSON.stringify(
      !incognito && threadId !== "main"
        ? `/home/agent/memory/side-chats/${slugifyTopic(threadId)}/MEMORY.md`
        : "",
    )};
const threadMem = threadPath ? safeRead(threadPath, 3000) : "";
console.log(JSON.stringify({ soul, memLines, reported, tracking, threadMem }));
`;
    try {
      const res = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", script] });
      const data = JSON.parse(res.stdout.trim()) as {
        soul: string;
        memLines: string;
        reported: string;
        tracking: string;
        threadMem: string;
      };
      const parts = [
        "=== LOADED TOP-TIER AGENT MEMORY (Capped <= 200 lines / 25 KB) ===",
        "[SOUL.md]",
        data.soul.trim(),
        "",
        "[MEMORY.md]",
        data.memLines.trim(),
      ];
      if (data.tracking.trim()) {
        parts.push("", "[Active Tracking & Goals Index]", data.tracking.trim());
      }
      if (data.reported.trim()) {
        parts.push("", "[Already Reported Outbox Ledger]", data.reported.trim());
      }
      if (data.threadMem.trim()) {
        parts.push("", `[Thread-Scoped Memory (${threadId})]`, data.threadMem.trim());
      }
      if (incognito) {
        parts.push("", "[INCOGNITO MODE ACTIVE]: Do NOT write to memory files or episodic logs during this conversation.");
      } else {
        parts.push(
          "",
          "Use memory_search / memory_read for Just-in-Time retrieval from memory/notes/, memory/wiki/, and memory/episodes/. Store durable rules + evidence + traps via memory_write.",
        );
      }
      return parts.join("\n");
    } catch {
      return "";
    }
  }

  async reindex(userId: string): Promise<MemoryIndex> {
    await this.ensureMemoryLayout(userId);
    const scanScript = `
const fs = require("fs");
const path = require("path");
const files = [];
function addFile(fp, layer) {
  if (!fs.existsSync(fp)) return;
  const st = fs.statSync(fp);
  if (!st.isFile()) return;
  files.push({
    path: fp,
    layer,
    size: st.size,
    mtime: st.mtime.toISOString(),
    content: fs.readFileSync(fp, "utf8"),
  });
}
addFile("/home/agent/SOUL.md", "soul");
addFile("/home/agent/MEMORY.md", "memory");
const dirs = [
  ["/home/agent/memory/notes", "notes"],
  ["/home/agent/memory/wiki", "wiki"],
  ["/home/agent/memory/tracking", "tracking"],
  ["/home/agent/memory/episodes", "episodes"],
];
for (const [d, layer] of dirs) {
  if (!fs.existsSync(d)) continue;
  for (const name of fs.readdirSync(d).sort()) {
    if (name.startsWith(".")) continue;
    addFile(path.join(d, name), layer);
  }
}
const scDir = "/home/agent/memory/side-chats";
if (fs.existsSync(scDir)) {
  for (const tid of fs.readdirSync(scDir).sort()) {
    const sub = path.join(scDir, tid);
    if (!fs.statSync(sub).isDirectory()) continue;
    addFile(path.join(sub, "MEMORY.md"), "side_chat");
  }
}
console.log(JSON.stringify({ files }));
`;
    const res = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", scanScript] });
    const parsed = JSON.parse(res.stdout.trim() || '{"files":[]}') as {
      files: Array<{
        path: string;
        layer: MemoryIndexDoc["layer"];
        size: number;
        mtime: string;
        content: string;
      }>;
    };

    const docs: MemoryIndexDoc[] = [];
    const df: Record<string, number> = {};
    const knownTargets = new Set<string>();
    let totalLen = 0;
    let memoryMdLines = 0;
    let memoryMdBytes = 0;
    let notesCount = 0;
    let wikiPagesCount = 0;
    let trackingFilesCount = 0;
    let episodesCount = 0;
    let pendingEpisodesCount = 0;

    for (const f of parsed.files) {
      const base = path.posix.basename(f.path, path.posix.extname(f.path));
      if (f.layer === "wiki" || f.layer === "notes" || f.layer === "tracking") {
        knownTargets.add(base.toLowerCase());
        knownTargets.add(slugifyTopic(base));
      }
      if (f.path === MEMORY_MD_PATH) {
        memoryMdLines = f.content ? f.content.split("\n").length : 0;
        memoryMdBytes = Buffer.byteLength(f.content, "utf8");
      } else if (f.layer === "notes") {
        notesCount += 1;
      } else if (f.layer === "wiki") {
        if (f.path !== WIKI_INDEX_PATH) wikiPagesCount += 1;
      } else if (f.layer === "tracking") {
        if (f.path !== TRACKING_INDEX_PATH) trackingFilesCount += 1;
      }

      if (f.layer === "episodes" && f.path.endsWith(".jsonl")) {
        const lines = f.content.split("\n").filter((l) => l.trim());
        const summaries: string[] = [];
        let maxSalience = 0.5;
        for (const line of lines) {
          try {
            const ep = JSON.parse(line) as EpisodeRecord;
            if (ep.incognito) continue;
            episodesCount += 1;
            if (!ep.processed_by_dream_id) pendingEpisodesCount += 1;
            summaries.push(`${ep.summary} ${ep.raw_excerpt.slice(0, 160)}`);
            if (ep.salience > maxSalience) maxSalience = ep.salience;
          } catch {}
        }
        const joined = summaries.join("\n");
        const tokens = tokenizeText(joined);
        const tf: Record<string, number> = {};
        for (const t of tokens) tf[t] = (tf[t] ?? 0) + 1;
        for (const t of Object.keys(tf)) df[t] = (df[t] ?? 0) + 1;
        totalLen += tokens.length;
        docs.push({
          path: f.path,
          layer: "episodes",
          title: base,
          snippet: joined.slice(0, 260),
          size: f.size,
          lines: f.content ? f.content.split("\n").length : 0,
          length: tokens.length,
          tf,
          salience: maxSalience,
          updated_at: f.mtime,
          wikilinks: [],
        });
        continue;
      }

      const titleMatch = /^#\s+(.+)$/m.exec(f.content);
      const title = titleMatch ? titleMatch[1].trim() : base;
      const salMatch = /\*\*Salience\*\*:\s*([0-9.]+)/i.exec(f.content);
      const salience = salMatch ? Math.max(0.1, Math.min(1, Number(salMatch[1]))) : f.layer === "memory" ? 0.95 : 0.7;
      const wikilinks = extractWikilinks(f.content);
      const tokens = tokenizeText(`${title} ${f.content}`);
      const tf: Record<string, number> = {};
      for (const t of tokens) tf[t] = (tf[t] ?? 0) + 1;
      for (const t of Object.keys(tf)) df[t] = (df[t] ?? 0) + 1;
      totalLen += tokens.length;

      docs.push({
        path: f.path,
        layer: f.layer,
        title,
        snippet: f.content.replace(/\s+/g, " ").trim().slice(0, 280),
        size: f.size,
        lines: f.content ? f.content.split("\n").length : 0,
        length: tokens.length,
        tf,
        salience,
        updated_at: f.mtime,
        wikilinks,
      });
    }

    const wikilinkGraph: Record<string, string[]> = {};
    const brokenLinks: BrokenWikiLink[] = [];
    for (const d of docs) {
      if (d.wikilinks.length === 0) continue;
      wikilinkGraph[d.path] = d.wikilinks;
      for (const target of d.wikilinks) {
        const key = target.toLowerCase();
        const slug = slugifyTopic(target);
        if (!knownTargets.has(key) && !knownTargets.has(slug)) {
          brokenLinks.push({ source_path: d.path, target });
        }
      }
    }

    const index: MemoryIndex = {
      version: 1,
      built_at: new Date().toISOString(),
      doc_count: docs.length,
      avg_doc_len: docs.length > 0 ? totalLen / docs.length : 1,
      df,
      docs,
      wikilink_graph: wikilinkGraph,
      broken_links: brokenLinks,
      stats: {
        memory_md_lines: memoryMdLines,
        memory_md_bytes: memoryMdBytes,
        notes_count: notesCount,
        wiki_pages_count: wikiPagesCount,
        tracking_files_count: trackingFilesCount,
        episodes_count: episodesCount,
        pending_episodes_count: pendingEpisodesCount,
        broken_links_count: brokenLinks.length,
      },
    };

    this.setPendingEpisodesCount(userId, pendingEpisodesCount);
    await this.sandboxd.writeFile(userId, INDEX_PATH, JSON.stringify(index, null, 2));
    return index;
  }

  async loadOrBuildIndex(userId: string): Promise<MemoryIndex> {
    try {
      const raw = await this.sandboxd.readFile(userId, INDEX_PATH);
      const parsed = JSON.parse(raw) as MemoryIndex;
      if (parsed && Array.isArray(parsed.docs)) {
        return parsed;
      }
    } catch {}
    return this.reindex(userId);
  }

  async search(
    userId: string,
    query: string,
    opts?: { layers?: string[]; limit?: number },
  ): Promise<MemorySearchHit[]> {
    const idx = await this.loadOrBuildIndex(userId);
    const qTokens = [...new Set(tokenizeText(query))];
    const qLower = query.trim().toLowerCase();
    const limit = opts?.limit ?? 8;
    const allowedLayers = opts?.layers && opts.layers.length > 0 ? new Set(opts.layers) : null;

    if (qTokens.length === 0 && !qLower) {
      return idx.docs
        .filter((d) => !allowedLayers || allowedLayers.has(d.layer))
        .slice(0, limit)
        .map((d) => ({
          path: d.path,
          layer: d.layer,
          title: d.title,
          score: d.salience,
          snippet: d.snippet,
          salience: d.salience,
          updated_at: d.updated_at,
        }));
    }

    const k1 = 1.2;
    const b = 0.75;
    const N = Math.max(1, idx.doc_count);
    const avgdl = Math.max(1, idx.avg_doc_len);
    const nowMs = Date.now();

    const scored: MemorySearchHit[] = [];
    for (const doc of idx.docs) {
      if (allowedLayers && !allowedLayers.has(doc.layer)) continue;
      let bm25 = 0;
      for (const term of qTokens) {
        const tf = doc.tf[term] ?? 0;
        if (tf === 0) continue;
        const df = idx.df[term] ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const num = tf * (k1 + 1);
        const den = tf + k1 * (1 - b + (b * doc.length) / avgdl);
        bm25 += idf * (num / den);
      }

      const exactBoost =
        qLower && (doc.title.toLowerCase().includes(qLower) || doc.snippet.toLowerCase().includes(qLower))
          ? 1.5
          : 0;
      if (bm25 === 0 && exactBoost === 0) continue;

      const ageDays = Math.max(0, (nowMs - new Date(doc.updated_at).getTime()) / 86_400_000);
      const recencyBoost = 0.35 / (1 + ageDays * 0.15);
      const salienceBoost = doc.salience * 0.5;
      const total = Number((bm25 + exactBoost + recencyBoost + salienceBoost).toFixed(4));

      scored.push({
        path: doc.path,
        layer: doc.layer,
        title: doc.title,
        score: total,
        snippet: doc.snippet,
        salience: doc.salience,
        updated_at: doc.updated_at,
      });
    }

    scored.sort((a, bHit) => bHit.score - a.score);
    return scored.slice(0, limit);
  }

  async getOverview(userId: string): Promise<MemoryOverview> {
    await this.ensureMemoryLayout(userId);
    const idx = await this.reindex(userId);
    const metaScript = `
const fs = require("fs");
function statFile(fp) {
  if (!fs.existsSync(fp)) return { size: 0, lines: 0, modified_at: new Date().toISOString(), preview: "" };
  const st = fs.statSync(fp);
  const content = fs.readFileSync(fp, "utf8");
  return {
    size: st.size,
    lines: content ? content.split("\\n").length : 0,
    modified_at: st.mtime.toISOString(),
    preview: content.slice(0, 320),
  };
}
console.log(JSON.stringify({
  soul: statFile("/home/agent/SOUL.md"),
  memory_md: statFile("/home/agent/MEMORY.md"),
}));
`;
    const res = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", metaScript] });
    const parsed = JSON.parse(res.stdout.trim()) as {
      soul: { size: number; lines: number; modified_at: string; preview: string };
      memory_md: { size: number; lines: number; modified_at: string; preview: string };
    };

    const files: MemoryFileMeta[] = idx.docs.map((d) => ({
      path: d.path,
      name: path.posix.basename(d.path),
      layer: d.layer,
      size: typeof d.size === "number" ? d.size : Buffer.byteLength(d.snippet, "utf8"),
      lines: typeof d.lines === "number" ? d.lines : Math.max(1, Math.round(d.length / 8)),
      modified_at: d.updated_at,
    }));

    return {
      user_id: userId,
      soul: { path: SOUL_PATH, ...parsed.soul },
      memory_md: {
        path: MEMORY_MD_PATH,
        ...parsed.memory_md,
        bytes: parsed.memory_md.size,
        max_lines: MEMORY_MAX_LINES,
        max_bytes: MEMORY_MAX_BYTES,
      },
      counts: {
        notes: idx.stats.notes_count,
        wiki_pages: idx.stats.wiki_pages_count,
        broken_links: idx.stats.broken_links_count,
        episodes: idx.stats.episodes_count,
        pending_episodes: idx.stats.pending_episodes_count,
        tracking_files: idx.stats.tracking_files_count,
      },
      broken_links: idx.broken_links,
      files,
      wiki_index_path: WIKI_INDEX_PATH,
      reported_path: REPORTED_PATH,
    };
  }

  async importMemory(
    userId: string,
    rawText: string,
    sourceName = "portable-snapshot",
  ): Promise<{
    ok: boolean;
    imported_facts: number;
    skipped_transient: number;
    skipped_sensitive: number;
    note_path: string;
    index_stats: MemoryIndex["stats"];
  }> {
    await this.ensureMemoryLayout(userId);
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*•]\s*/, "").trim())
      .filter((l) => l.length >= 6 && !l.startsWith("#"));

    const durable: string[] = [];
    let skippedTransient = 0;
    let skippedSensitive = 0;

    for (const line of lines) {
      const check = sanitizeMemoryContent(line, "user_explicit");
      if (check.hasViolation) {
        skippedSensitive += 1;
        continue;
      }
      if (/^(today i feel|right now|just checking|hello|hi|ok|thanks|今天天气|刚才)\b/i.test(line)) {
        skippedTransient += 1;
        continue;
      }
      durable.push(check.sanitized);
    }

    const slug = `imported-${slugifyTopic(sourceName)}-${Date.now().toString(36).slice(-4)}`;
    const notePath = `${NOTES_DIR}/${slug}.md`;
    const today = new Date().toISOString().slice(0, 10);
    const noteBody = [
      `# Imported Memory (${sourceName})`,
      "",
      `- **Updated**: ${today}`,
      `- **Category**: fact`,
      `- **Trust Tier**: user_explicit`,
      `- **Salience**: 0.85`,
      "",
      "## Durable Imported Facts",
      ...(durable.length > 0 ? durable.map((d) => `- [${today}] ${d}`) : ["- No durable facts extracted."]),
      "",
    ].join("\n");

    await this.sandboxd.writeFile(userId, notePath, noteBody);

    // Promote top durable facts into MEMORY.md within 200-line / 25KB budget
    if (durable.length > 0) {
      let existingMem = "";
      try {
        existingMem = await this.sandboxd.readFile(userId, MEMORY_MD_PATH);
      } catch {}
      const promoted = durable.slice(0, 8).map((d) => `- [${today}] [imported] ${d.slice(0, 180)}`);
      const merged = `${existingMem.trimEnd()}\n${promoted.join("\n")}\n`;
      const { capped } = this.enforceMemoryMdCapText(merged);
      await this.sandboxd.writeFile(userId, MEMORY_MD_PATH, capped);
    }

    const idx = await this.reindex(userId);
    return {
      ok: true,
      imported_facts: durable.length,
      skipped_transient: skippedTransient,
      skipped_sensitive: skippedSensitive,
      note_path: notePath,
      index_stats: idx.stats,
    };
  }

  /**
   * Muse-parity safe reset (HatchSettingsMemoryResetRow):
   * Path-traversal-guarded reset of MEMORY.md and memory/* while preserving
   * SOUL.md, workspace files, spaces, chats, and goals.
   */
  async resetMemory(userId: string): Promise<{
    ok: boolean;
    preserved: string[];
    cleared: string[];
    index_stats: MemoryIndex["stats"];
  }> {
    // Validate every path before touching disk
    const targets = [
      validateMemoryPath(MEMORY_MD_PATH, { allowSoul: false, allowMemoryMd: true }),
      validateMemoryPath(NOTES_DIR, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(WIKI_DIR, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(EPISODES_DIR, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(SIDE_CHATS_DIR, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(SNAPSHOTS_DIR, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(REPORTED_PATH, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(DREAM_DIARY_PATH, { allowSoul: false, allowMemoryMd: false }),
      validateMemoryPath(INDEX_PATH, { allowSoul: false, allowMemoryMd: false }),
    ];

    const resetScript = `
const fs = require("fs");
const path = require("path");
const targets = ${JSON.stringify(targets)};
const cleared = [];
for (const t of targets) {
  if (t.includes("..") || (!t.startsWith("/home/agent/memory") && t !== "/home/agent/MEMORY.md")) {
    throw new Error("Unsafe reset path: " + t);
  }
  if (fs.existsSync(t)) {
    fs.rmSync(t, { recursive: true, force: true });
    cleared.push(t);
  }
}
console.log(JSON.stringify({ cleared }));
`;
    const res = await this.sandboxd.exec(userId, { cmd: "node", args: ["-e", resetScript] });
    const parsed = JSON.parse(res.stdout.trim() || '{"cleared":[]}') as { cleared: string[] };
    this.setPendingEpisodesCount(userId, 0);
    await this.ensureMemoryLayout(userId);
    const idx = await this.reindex(userId);
    return {
      ok: true,
      preserved: [SOUL_PATH, "/home/agent/workspace", "/home/agent/spaces", "chats", "goals"],
      cleared: parsed.cleared,
      index_stats: idx.stats,
    };
  }
}
