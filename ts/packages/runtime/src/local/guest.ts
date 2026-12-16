import { readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import type { LLMProvider } from "../../../model/src/types.ts";
import { parseRun } from "../../../contracts/src/run.ts";
import { execute } from "../runtime.ts";
import type { Workspaces } from "../../../workspace/src/workspace.ts";

// Deterministic local integration fixture. The guest does not need provider credentials.
const model: LLMProvider = {
  name: "fixture", model: "offline", apiMode: "mock",
  supportsNativeWebSearch: () => false,
  getWebSearchMode: () => "browser_fallback",
  async complete(messages, tools) {
    const last = messages.at(-1)!;
    const base = { provider: this.name, model: this.model };
    if (last.role !== "tool" && tools.length) {
      return { ...base, content: "", tool_calls: [{ id: "check", name: "workspace_status", arguments: {} }] };
    }
    return { ...base, content: "[本地模拟] " + last.content, tool_calls: [] };
  },
};

const workspaces: Workspaces = {
  async open({ run, attempt, scope }) {
    if (scope.mode !== "worker") return { tools: [], close: async () => {} };
    const id = createHash("sha256").update(JSON.stringify([run, attempt])).digest("hex");
    const path = join(tmpdir(), "pa-" + id);
    await mkdir(path, { mode: 0o700 });
    return {
      tools: [{
        definition: { name: "workspace_status", description: "检查本次任务工作区",
          parameters: { type: "object", properties: {}, additionalProperties: false } },
        async execute() {
          return { ok: true, content: "已创建空白任务目录，尚未检出目标基线 " + scope.definition.baseline };
        },
      }],
      close: () => rm(path, { recursive: true, force: true }),
    };
  },
};

async function main() {
  const path = process.argv[2];
  if (!/^\/home\/agent\/\.pa\/[a-f0-9]{64}\.json$/.test(path)) throw new Error("invalid input path");
  const raw = await readFile(path, "utf8");
  await Promise.all([rm(path), rm(path.slice(0, -5) + ".cjs")]);
  const request = parseRun(JSON.parse(raw));
  const receipt = await execute(request, { model, workspaces, memory: { search: async () => [] } });
  process.stdout.write(JSON.stringify(receipt));
}

main().catch(() => {
  console.error("guest execution failed");
  process.exitCode = 1;
});
