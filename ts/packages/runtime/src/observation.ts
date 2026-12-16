import type { Run } from "../../contracts/src/run.ts";
import type { LLMUsage } from "../../model/src/types.ts";
import type { LoopProvider } from "./loop.ts";

export interface ModelCall {
  run: string;
  attempt: string;
  mode: Run["scope"]["mode"];
  ordinal: number;
  ended_ms: number;
  elapsed_ms: number;
  outcome: "ok" | "error" | "cancelled" | "timeout";
  usage?: LLMUsage;
}

// A process-local signal for operators. Provider-internal retries are opaque
// here, so this cannot be the source of billing or budget decisions.
export class ModelCallFeed {
  private pending: ModelCall[] = [];
  private losses = 0;

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error("invalid model feed capacity");
  }

  get dropped() { return this.losses; }

  drain(): ModelCall[] {
    const batch = this.pending;
    this.pending = [];
    return batch;
  }

  observe(provider: LoopProvider, { run, attempt, scope }: Run): LoopProvider {
    let sequence = 0;
    return {
      name: provider.name, model: provider.model, apiMode: provider.apiMode,
      complete: async (messages, tools, options) => {
        const ordinal = ++sequence;
        const start = performance.now();
        let outcome: ModelCall["outcome"] = "error";
        let usage: LLMUsage | undefined;
        try {
          const response = await provider.complete(messages, tools, options);
          outcome = "ok";
          if (response.usage) {
            const { input_tokens, output_tokens, total_tokens } = response.usage;
            usage = { input_tokens, output_tokens, total_tokens };
          }
          return response;
        } catch (error) {
          const signal = options?.signal;
          if (signal?.aborted) outcome = signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
          throw error;
        } finally {
          if (this.pending.length >= this.capacity) this.losses++;
          else this.pending.push({ run, attempt, mode: scope.mode, ordinal, ended_ms: Date.now(),
            elapsed_ms: performance.now() - start, outcome, usage });
        }
      },
    };
  }
}
