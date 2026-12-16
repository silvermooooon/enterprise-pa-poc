import assert from "node:assert/strict";
import { parseRun } from "../packages/contracts/src/run.ts";
import { recall, type MemoryHit, type Partition } from "../packages/memory/src/recall.ts";

const request = parseRun({
  version: 1, run: "r1", attempt: "a1", input: "why", tools: [], deadline_ms: Date.now() + 60_000, max_steps: 1,
  scope: { mode: "worker", tenant: "t", user: "u", room: "project", role: "lead", item: "i", revision: 1,
    definition: { name: "code", version: "v2", baseline: "git", instructions: "review" } },
});
const signal = new AbortController().signal;
const hit = (partition: Partition, ref: string, summary = "摘要"): MemoryHit =>
  ({ partition, state: "active", ref, summary });

const results = await recall({ async search(p) {
  return [hit(p, p.kind), hit(p, "duplicate"), hit(p, "oversized", "字".repeat(3000)),
    ...Array.from({ length: 12 }, (_, i) => hit(p, p.kind + i))];
} }, request, signal);
assert.deepEqual(results.map(r => r.ref), ["run", "room", "role", "worker", "duplicate", "run0", "room0", "role0"]);
const escaped = await recall({ async search(p) {
  return [hit(p, p.kind, "quote" + "\n".repeat(2048))];
} }, request, signal);
assert.equal(escaped.length, 1);
assert.ok(Buffer.byteLength(JSON.stringify(escaped)) <= 8192);

for (const [kind, changed] of [
  ["run", { attempt: "old" }], ["room", { tenant: "other" }], ["room", { room: "other" }],
  ["role", { role: "admin" }], ["worker", { version: "v1" }], ["worker", { worker: "finance" }],
] as const) {
  await assert.rejects(recall({ async search(p) {
    return p.kind === kind ? [hit({ ...p, ...changed }, "wrong-scope")] : [];
  } }, request, signal), /invalid memory result/);
}
for (const state of ["candidate", "revoked"]) {
  await assert.rejects(recall({ async search(p) {
    return [{ ...hit(p, "not-current"), state } as MemoryHit];
  } }, request, signal), /invalid memory result/);
}
console.log("PASS · memory partition isolation, active evidence, deduplication and serialized byte budget");
