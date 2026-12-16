// Browser-side business operations only. The gateway derives tenant, actor and grants.
export interface Turn {
  run: string;
  attempt: string;
  status: "answered" | "exhausted";
  output: string;
  steps: number;
  tools_used: string[];
}

export interface WorkItem {
  id: string;
  revision: number;
  state: "ready" | "running" | "needs_review" | "awaiting_approval" | "approved";
  artifact?: string;
  candidate?: string;
  approved_by?: string;
}

export class GatewayError extends Error {
  constructor(readonly status: number) { super("Gateway HTTP " + status); }
}

export function enterpriseClient(base: string, session: () => string) {
  async function call<T>(path: string, body?: object): Promise<T> {
    const res = await fetch(base + "/pa/v1" + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + session() },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new GatewayError(res.status);
    return res.json();
  }
  return {
    personal: (input: string) => call<Turn>("/personal/turns", { input }),
    message: (conversation: string, id: string, text: string) =>
      call<{ message: string }>("/conversations/" + encodeURIComponent(conversation) + "/messages", { id, text }),
    room(room: string) {
      const prefix = "/rooms/" + encodeURIComponent(room);
      const item = (id: string) => prefix + "/items/" + encodeURIComponent(id);
      return {
        turn: (role: string, input: string) => call<Turn>(prefix + "/turns", { role, input }),
        create: (goal: string) => call<WorkItem>(prefix + "/items", { goal }),
        get: (id: string, role: string) => call<WorkItem>(item(id) + "?role=" + encodeURIComponent(role)),
        execute: (current: WorkItem) => call<WorkItem>(item(current.id) + "/execute", { revision: current.revision }),
        approve: (current: WorkItem) => call<WorkItem>(item(current.id) + "/approve",
          { revision: current.revision, artifact: current.artifact }),
      };
    },
  };
}
