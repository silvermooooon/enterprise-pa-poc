export interface CDPTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface CDPResponseError {
  code: number;
  message: string;
}

export class CDPError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(`CDP error ${code}: ${message}`);
    this.name = "CDPError";
  }
}

export interface CDPEvent {
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Pure Node 22 WebSocket CDP client speaking strictly through host cdp-proxy.
 */
export class CDPClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private eventHandlers = new Set<(evt: CDPEvent) => void>();

  constructor(public readonly wsUrl: string) {}

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(timeoutMs = 10_000): Promise<void> {
    if (this.isOpen) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`CDP connect timeout: ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP ws error: ${String(ev)}`));
      });
      ws.addEventListener("message", (ev) => {
        const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
              const errObj = msg.error as CDPResponseError;
              entry.reject(new CDPError(errObj.code, errObj.message));
            } else {
              entry.resolve(msg.result);
            }
          }
        } else if (typeof msg.method === "string") {
          const evt: CDPEvent = {
            method: msg.method,
            params: (msg.params ?? {}) as Record<string, unknown>,
          };
          for (const h of this.eventHandlers) {
            h(evt);
          }
        }
      });
      ws.addEventListener("close", () => {
        for (const [, p] of this.pending) {
          p.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  onEvent(handler: (evt: CDPEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("CDP client is not connected");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, ...(params ? { params } : {}) });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout (${method})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws!.send(payload);
    });
  }

  async close(): Promise<void> {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.enable");
    await this.send("Page.navigate", { url });
    await this.waitForLoad(8000);
  }

  async waitForLoad(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await this.send<{ result?: { value?: string } }>("Runtime.evaluate", {
          expression: "document.readyState",
          returnByValue: true,
        });
        if (res.result?.value === "complete") {
          await new Promise((r) => setTimeout(r, 250));
          return;
        }
      } catch {
        // ignore transient errors during navigation
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  async getPageSnapshot(): Promise<{ url: string; title: string; text: string; axNodeCount: number }> {
    let axNodeCount = 0;
    try {
      await this.send("Accessibility.enable");
      const ax = await this.send<{ nodes?: unknown[] }>("Accessibility.getFullAXTree");
      axNodeCount = Array.isArray(ax.nodes) ? ax.nodes.length : 0;
    } catch {
      // fallback if AXTree unavailable
    }
    const evalRes = await this.send<{ result?: { value?: string } }>("Runtime.evaluate", {
      expression: "JSON.stringify({ url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 4000) })",
      returnByValue: true,
    });
    const parsed = JSON.parse(evalRes.result?.value || '{"url":"","title":"","text":""}') as {
      url: string;
      title: string;
      text: string;
    };
    return { ...parsed, axNodeCount };
  }

  async screenshotBase64(): Promise<string> {
    const res = await this.send<{ data?: string }>("Page.captureScreenshot", { format: "png" });
    return res.data ?? "";
  }
}

export async function discoverPageTarget(cdpProxyHttpUrl: string): Promise<CDPTargetInfo> {
  const res = await fetch(`${cdpProxyHttpUrl}/json/list`);
  if (!res.ok) {
    throw new Error(`CDP /json/list failed: ${res.status}`);
  }
  const targets = (await res.json()) as CDPTargetInfo[];
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) {
    throw new Error(`No page target found in ${JSON.stringify(targets)}`);
  }
  return page;
}
