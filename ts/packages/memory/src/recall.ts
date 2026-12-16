import { isDeepStrictEqual } from "node:util";
import type { Run } from "../../contracts/src/run.ts";

type Space =
  | { kind: "personal"; user: string }
  | { kind: "room"; room: string }
  | { kind: "role"; room: string; role: string }
  | { kind: "worker"; room: string; worker: string; version: string }
  | { kind: "run"; run: string; attempt: string };

export type Partition = Space & { tenant: string };
export interface MemoryExcerpt {
  ref: string; // Opaque, version-specific evidence handle. It grants no access.
  summary: string;
}

export interface MemoryHit extends MemoryExcerpt {
  partition: Partition;
  state: "active";
}

export interface MemoryReader {
  // The backend must enforce the grant on each read, including evidence expansion.
  search(partition: Partition, query: string, signal: AbortSignal): Promise<readonly MemoryHit[]>;
}

// Limit the serialized memory array only. The model adapter owns the full prompt budget.
const maxBytes = 8192;
const maxEntries = 8;

export async function recall(reader: MemoryReader, request: Run, signal: AbortSignal): Promise<MemoryExcerpt[]> {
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
  const results = await Promise.all(spaces.map(async space => {
    const hits = await reader.search({ ...space }, input, signal);
    for (const hit of hits) {
      if (!isDeepStrictEqual(hit.partition, space) || hit.state !== "active" ||
          typeof hit.ref !== "string" || !hit.ref.trim() ||
          typeof hit.summary !== "string" || !hit.summary.trim()) {
        throw new Error("invalid memory result");
      }
    }
    return hits;
  }));
  signal.throwIfAborted();

  return selectExcerpts(results);
}

// Interleave ranked lists so one busy partition cannot take all the slots.
function selectExcerpts(results: readonly (readonly MemoryHit[])[]): MemoryExcerpt[] {
  const excerpts: MemoryExcerpt[] = [];
  const seen = new Set<string>();
  let bytes = 2;
  const ranks = Math.max(...results.map(list => list.length));
  for (let rank = 0; rank < ranks; rank++) {
    for (const list of results) {
      const hit = list[rank];
      if (!hit || seen.has(hit.ref)) continue;
      const excerpt = { ref: hit.ref, summary: hit.summary };
      const size = Buffer.byteLength(JSON.stringify(excerpt)) + (excerpts.length ? 1 : 0);
      if (bytes + size > maxBytes) continue;
      bytes += size;
      excerpts.push(excerpt);
      seen.add(hit.ref);
      if (excerpts.length === maxEntries) return excerpts;
    }
  }
  return excerpts;
}
