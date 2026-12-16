import { runLoop } from "../packages/runtime/src/loop.ts";
import { AGENT_TOOLS, MockLLMProvider, type ChatMessage } from "../packages/control-plane/src/llm.ts";
import { VerifyRunner } from "./common.ts";

const runner = new VerifyRunner("verify_10_agent_core");

async function runScenario(mode: "normal" | "budget" | "cancel" | "takeover") {
  const history: ChatMessage[] = [{ role: "user", content: "检查任务" }];
  const provider = new MockLLMProvider();
  const controller = new AbortController();
  const executed: string[] = [];
  const prompts: ChatMessage[][] = [];
  let takeover = false;
  provider.complete = async messages => {
    prompts.push(messages);
    const base = { provider: provider.name, model: provider.model };
    if (prompts.length > 1) return { ...base, content: "完成", tool_calls: [] };
    return {
      ...base, content: "",
      raw_output_items: [{ type: "reasoning", id: "item-1" }],
      tool_calls: [
        { id: "invalid", name: "read_file", arguments: {} },
        { id: "first", name: "list_workers", arguments: {} },
        { id: "second", name: "list_workers", arguments: {} },
      ],
    };
  };
  const reply = await runLoop({
    provider, history, tools: AGENT_TOOLS, signal: controller.signal,
    maxSteps: mode === "budget" ? 1 : 3,
    preparePrompt: () => [...history],
    onResponse: () => {},
    shouldStop: () => takeover,
    execute: async call => {
      executed.push(call.id);
      if (mode === "cancel") controller.abort();
      if (mode === "takeover") takeover = true;
      return { ok: true, content: "result-" + call.id };
    },
  });
  return { reply, prompts, executed, history };
}

try {
  const normal = await runScenario("normal");
  runner.assert("invalid arguments rejected and valid calls run sequentially", normal.executed.join() === "first,second");
  runner.assert("ends on final answer", normal.reply === "完成" && normal.prompts.length === 2);
  const replay = normal.prompts[1];
  runner.assert("raw provider items survive round trip", replay[1].raw_output_items?.[0]?.id === "item-1");
  const results = replay.filter(message => message.role === "tool");
  runner.assert("validation failure and results paired with calls",
    results.map(result => result.tool_call_id).join() === "invalid,first,second" &&
    results[0].content.includes("path") && results[2].content === "result-second", results);
  const budget = await runScenario("budget");
  runner.assert("step budget limits model requests", budget.prompts.length === 1 && budget.reply === "");
  for (const mode of ["cancel", "takeover"] as const) {
    const stopped = await runScenario(mode);
    runner.assert(mode + " prevents next tool and model call", stopped.executed.join() === "first" && stopped.prompts.length === 1);
    runner.assert(mode + " preserves response pairing", stopped.history.at(-1)?.tool_call_id === "second");
  }
  runner.finish();
} catch (err) {
  runner.finish(err);
}
