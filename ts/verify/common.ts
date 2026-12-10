import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "../..");
export const BIN_DIR = path.join(REPO_ROOT, "bin");
export const DATA_DIR = path.join(REPO_ROOT, "data");
export const GOLDEN_DIR = path.join(DATA_DIR, "images/golden");
export const CERTS_DIR = path.join(DATA_DIR, "certs");

export const SANDBOXD_BIN = path.join(BIN_DIR, "sandboxd");
export const SENTINEL_BIN = path.join(BIN_DIR, "sentinel-proxy");
export const CDP_PROXY_BIN = path.join(BIN_DIR, "cdp-proxy");

export interface AssertionRecord {
  name: string;
  passed: boolean;
  detail?: unknown;
}

export interface VerifyReport {
  script: string;
  status: "PASS" | "FAIL";
  duration_ms: number;
  assertions: AssertionRecord[];
  metrics: Record<string, unknown>;
  error?: string;
}

export class VerifyRunner {
  private readonly startMs = Date.now();
  public readonly assertions: AssertionRecord[] = [];
  public readonly metrics: Record<string, unknown> = {};

  constructor(public readonly scriptName: string) {}

  assert(name: string, condition: boolean, detail?: unknown): void {
    this.assertions.push({ name, passed: Boolean(condition), detail });
    if (!condition) {
      throw new Error(`Assertion failed [${name}]: ${JSON.stringify(detail)}`);
    }
  }

  finish(err?: unknown): never {
    const allPassed = !err && this.assertions.length > 0 && this.assertions.every((a) => a.passed);
    const report: VerifyReport = {
      script: this.scriptName,
      status: allPassed ? "PASS" : "FAIL",
      duration_ms: Date.now() - this.startMs,
      assertions: this.assertions,
      metrics: this.metrics,
      ...(err ? { error: err instanceof Error ? err.message : String(err) } : {}),
    };
    console.log(JSON.stringify(report, null, 2));
    process.exit(allPassed ? 0 : 1);
  }
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
