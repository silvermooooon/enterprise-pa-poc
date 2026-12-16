import { arr, compile, int, lit, obj, str, union, type Static } from "../../agent-core/schema/index.ts";

// Private gateway-to-guest contract. Never deserialize a browser request as a Run.
const id = str({ minLength: 1, maxLength: 128 });
const actor = { tenant: id, user: id };
const room = { ...actor, room: id, role: id };
const scope = union([
  obj({ ...actor, mode: lit("personal") }),
  obj({ ...room, mode: lit("room") }),
  obj({
    ...room, mode: lit("worker"), item: id, revision: int({ minimum: 1 }),
    definition: obj({ name: id, version: id, instructions: str({ minLength: 1 }), baseline: id }),
  }),
]);
const request = obj({
  version: lit(1), run: id, attempt: id, scope,
  input: str({ minLength: 1, maxLength: 8192 }),
  tools: arr(id, { uniqueItems: true }),
  max_steps: int({ minimum: 1, maximum: 16 }),
  deadline_ms: int({ minimum: 1 }),
});
const validator = compile(request);

export type Run = Static<typeof request>;
export type Scope = Run["scope"];
export interface Receipt {
  version: 1;
  run: string;
  attempt: string;
  status: "answered" | "exhausted";
  output: string;
  steps: number;
  tools_used: string[];
}

export function parseRun(value: unknown): Run {
  if (!validator.check(value)) throw new Error("invalid run envelope");
  return value;
}
