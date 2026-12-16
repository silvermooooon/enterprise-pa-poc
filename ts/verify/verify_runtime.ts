import assert from "node:assert/strict";
import { parseRun } from "../packages/contracts/src/run.ts";
import { OpenAICompatibleProvider } from "../packages/model/src/openai.ts";
import type { LLMProvider } from "../packages/model/src/types.ts";
import { ModelCallFeed } from "../packages/runtime/src/observation.ts";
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
    if (p.kind === "personal" || p.kind === "worker") {
      return [{ partition: p, state: "active", ref: "evidence-v2",
        summary: p.kind === "personal" ? "private-marker" : "worker-marker",
        raw: "hidden-source" }];
    }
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
  assert.equal(res.output.includes("evidence-v2"), scope !== room);
  assert.doesNotMatch(res.output, /hidden-source|alice|project/);
}
await assert.rejects(execute(parseRun({ ...base, scope: room }), {
  ...ports,
  memory: { async search(partition) {
    return partition.kind === "room" ? [{ partition: { kind: "personal", ...actor },
      state: "active", ref: "private", summary: "private-marker" }] : [];
  } },
}), /^Error: invalid memory result$/);
assert.equal(closed, 3, "wrong partition must stop execution before opening a workspace");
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

const feed = new ModelCallFeed(2);
const observed = { ...ports, modelCalls: feed };
const request = parseRun({ ...base, scope: worker, tools: ["write"] });
let calls = 0;
model.complete = async () => ++calls === 1
  ? { provider: "fixture", model: "test", content: "", tool_calls: [{ id: "call", name: "write", arguments: {} }] }
  : { provider: "fixture", model: "test", content: "private-result", tool_calls: [],
      usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17, extra: "private" } };
assert.equal((await execute(request, observed)).output, "private-result");
assert.equal((await execute(request, observed)).output, "private-result");
assert.equal(feed.dropped, 1);
const batch = feed.drain();
assert.deepEqual(batch.map(e => [e.run, e.attempt, e.ordinal, e.mode, e.outcome, e.usage?.total_tokens]),
  [["run", "attempt", 1, "worker", "ok", undefined], ["run", "attempt", 2, "worker", "ok", 17]]);
assert.doesNotMatch(JSON.stringify(batch), /private|alice|project|prompt|worker-marker/);

const failure = new Error("private-detail");
model.complete = async () => { throw failure; };
await assert.rejects(execute(request, observed), failure);
const stop = new AbortController();
model.complete = async () => { stop.abort(failure); throw failure; };
await assert.rejects(execute(request, observed, stop.signal), failure);
const errors = feed.drain();
assert.deepEqual(errors.map(e => e.outcome), ["error", "cancelled"]);
assert.doesNotMatch(JSON.stringify(errors), /private/);
const timeout = new AbortController();
const expired = new DOMException("expired", "TimeoutError");
model.complete = async () => { timeout.abort(expired); throw expired; };
await assert.rejects(execute(request, observed, timeout.signal), expired);
assert.deepEqual(feed.drain().map(e => e.outcome), ["timeout"]);
console.log("PASS · bounded model call observations, missing usage, errors, cancellation, and privacy");

const fetchBefore = globalThis.fetch;
try {
  for (const apiMode of ["chat", "responses"] as const) {
    const provider = new OpenAICompatibleProvider({ apiMode, baseUrl: "https://example.invalid", apiKey: "fixture" });
    const usage = apiMode === "chat" ? { prompt_tokens: 7, completion_tokens: 0 } : { input_tokens: 7, output_tokens: 0 };
    for (const [raw, expected] of [
      [undefined, undefined], [{ total_tokens: 7 }, undefined], [{ ...usage, total_tokens: -1 }, undefined],
      [usage, { input_tokens: 7, output_tokens: 0, total_tokens: 7 }],
      [{ ...usage, total_tokens: 9 }, { input_tokens: 7, output_tokens: 0, total_tokens: 9 }],
    ] as const) {
      globalThis.fetch = async () => Response.json({ usage: raw, output_text: "ok", choices: [{ message: { content: "ok" } }] });
      const result = await provider.complete([{ role: "user", content: "test" }], []);
      assert.deepEqual(result.usage, expected);
    }
  }
} finally {
  globalThis.fetch = fetchBefore;
}
console.log("PASS · Chat and Responses usage normalization with fixture payloads");
