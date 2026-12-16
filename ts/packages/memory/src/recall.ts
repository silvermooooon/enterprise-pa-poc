import type { Run } from "../../contracts/src/run.ts";

type Space =
  | { kind: "personal"; user: string }
  | { kind: "room"; room: string }
  | { kind: "role"; room: string; role: string }
  | { kind: "worker"; room: string; worker: string; version: string }
  | { kind: "run"; run: string; attempt: string };

export type Partition = Space & { tenant: string };
export interface MemoryReader {
  // The backend must enforce the grant on each read, including evidence expansion.
  search(partition: Partition, query: string, signal: AbortSignal): Promise<readonly string[]>;
}

export async function recall(reader: MemoryReader, request: Run, signal: AbortSignal): Promise<string[]> {
  const { scope, run, attempt, input } = request;
  const { tenant } = scope;
  const spaces: Partition[] = [{ tenant, kind: "run", run, attempt }];
  if (scope.mode === "personal") {
    spaces.push({ tenant, kind: "personal", user: scope.user });
  } else {
    spaces.push({ tenant, kind: "room", room: scope.room },
      { tenant, kind: "role", room: scope.room, role: scope.role });
    if (scope.mode === "worker") {
      spaces.push({ tenant, kind: "worker", room: scope.room,
        worker: scope.definition.name, version: scope.definition.version });
    }
  }
  return (await Promise.all(spaces.map(space => reader.search(space, input, signal)))).flat();
}
