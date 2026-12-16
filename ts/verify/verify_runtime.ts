import assert from "node:assert/strict";
import { parseRun } from "../packages/contracts/src/run.ts";
import type { LLMProvider } from "../packages/model/src/types.ts";
import { execute, type RuntimePorts } from "../packages/runtime/src/runtime.ts";

const base = {
  version: 1, run: "run", attempt: "attempt", input: "prompt", tools: [],
  deadline_ms: Date.now() + 60000, max_steps: 2,
};
const actor = { tenant: "demo", user: "alice" };
const personal = { ...actor, mode: "personal" };
const room = { ...actor, mode: "room", room: "project", role: "lead" };
const worker = { ...room, mode: "worker", item: "i", revision: 1,
  definition: { name: "code", version: "v1", baseline: "git1", instructions: "check" } };
for (const scope of [{ ...personal, room: "project" }, { ...room, role: "" }, { ...worker, definition: undefined }]) {
  assert.throws(() => parseRun({ ...base, scope }));
}
assert.throws(() => parseRun({ ...base, scope: personal, version: 2 }));

const reads: string[] = [];
let executed = 0;
let closed = 0;
const model: LLMProvider = {
  name: "fixture", model: "test",
  supportsNativeWebSearch: () => false,
  getWebSearchMode: () => "browser_fallback",
  async complete(messages) {
    return { provider: "fixture", model: "test", content: messages.map(m => m.content).join(" "), tool_calls: [] };
  },
};
const ports: RuntimePorts = {
  model,
  memory: { async search(p) {
    reads.push(p.kind);
    if (p.kind === "personal") return ["private-marker"];
    if (p.kind === "worker") return ["worker-marker"];
    return [];
  } },
  workspaces: { async open() {
    return { close: async () => { closed++; }, tools: [{
      definition: { name: "write", description: "write", parameters: { type: "object" } },
      async execute() { executed++; return { ok: true, content: "ok" }; },
    }] };
  } },
};
for (const [scope, expected] of [
  [personal, ["run", "personal"]], [room, ["run", "room", "role"]], [worker, ["run", "room", "role", "worker"]],
] as const) {
  reads.length = 0;
  const res = await execute(parseRun({ ...base, scope }), ports);
  assert.deepEqual(reads, expected);
  assert.equal(res.output.includes("private-marker"), scope === personal);
  assert.equal(res.output.includes("worker-marker"), scope === worker);
}
await assert.rejects(execute(parseRun({ ...base, scope: room, tools: ["write"] }), ports), /invalid tool grant/);
await assert.rejects(execute(parseRun({ ...base, scope: worker, deadline_ms: 1 }), ports), /expired/);
model.complete = async () => ({ provider: "fixture", model: "test", content: "",
  tool_calls: [{ id: "call", name: "write", arguments: {} }] });
const attempt = await execute(parseRun({ ...base, scope: worker }), ports);
assert.equal(attempt.status, "exhausted");
assert.equal(attempt.steps, 2);
assert.equal(executed, 0);
assert.equal(closed, 5);
console.log("PASS · wire validation, scoped retrieval, tool grants, budget and cleanup");
