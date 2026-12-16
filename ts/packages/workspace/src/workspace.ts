import type { ToolDef } from "../../model/src/types.ts";
import type { Run } from "../../contracts/src/run.ts";

export interface Tool {
  definition: ToolDef;
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; content: string }>;
}

// A checkout is attempt-local. Neither a local path nor a tool result publishes an artifact.
export interface Workspace {
  tools: readonly Tool[];
  close(): Promise<void>;
}
export interface Workspaces {
  open(request: Run, signal: AbortSignal): Promise<Workspace>;
}
