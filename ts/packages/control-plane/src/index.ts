import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface SandboxSpec {
  sandbox_id: string;
  user_id: string;
  vcpus?: number;
  memory_mib?: number;
  kernel_path?: string;
  initrd_path?: string;
  golden_rootfs?: string;
  data_dir?: string;
  sentinel_sock?: string;
  sentinel_secret?: string;
  bootloader?: string;
}

export interface SandboxInfo {
  sandbox_id: string;
  user_id: string;
  state: string;
  vcpus: number;
  memory_mib: number;
  host_pid: number;
  vmm_helper_pid?: number;
  host_rss_bytes: number;
  disk_path: string;
  snapshot_path?: string;
  created_at: string;
  last_active_at: string;
  boot_duration_ms: number;
  clone_duration_ms: number;
  resume_duration_ms: number;
  bootloader: string;
}

export interface PoolStats {
  driver: string;
  max_active_vms: number;
  max_active_ram_mib: number;
  active_vms: number;
  peak_active_vms: number;
  active_ram_mib: number;
  total_host_rss_bytes: number;
  sandboxes_total: number;
  evictions_total: number;
  wakes_total: number;
  singleflight_shared: number;
}

export interface ExecParams {
  cmd: string;
  args?: string[];
  shell?: boolean;
  env?: Record<string, string>;
  cwd?: string;
  timeout_ms?: number;
  detach?: boolean;
}

export interface ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  pid: number;
}

export interface HealthResult {
  ok: boolean;
  pid: number;
  hostname: string;
  kernel: string;
  uptime_sec: number;
  guest_time_unix_ms: number;
}

export interface DirEntry {
  name: string;
  is_dir: boolean;
  size: number;
  mode: number;
}

export interface LeaseInfo {
  lease_id: string;
  sandbox_id: string;
  owner: string;
  expires_at: string;
}

export interface BrowserCellEndpoint {
  ok: boolean;
  cdp_ready: boolean;
  vnc_ready: boolean;
  sandbox_mode: string;
  chromium_pid: number;
  cdp_bridge_addr: string;
  vnc_bridge_addr: string;
  message?: string;
}

export interface CDPProxyState {
  mode: "AGENT_ACTIVE" | "PAUSING_AGENT" | "HUMAN_TAKEOVER" | "SYNCING_STATE";
  blocked_writes: number;
  blocked_policy: number;
  scrubbed_events: number;
  dropped_rfb_inputs: number;
  modifier_resets_sent: number;
  upstream_http: string;
  upstream_vnc: string;
}

export class SandboxdClient {
  constructor(public readonly baseUrl: string) {}

  private async req<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      throw new Error(`sandboxd ${method} ${route} -> ${res.status}: ${text}`);
    }
    return parsed as T;
  }

  healthz() {
    return this.req<{ ok: boolean; service: string; driver: string }>("GET", "/healthz");
  }

  stats() {
    return this.req<PoolStats>("GET", "/v1/stats");
  }

  cloneDisk(dstPath: string, goldenPath?: string) {
    return this.req<{ dst_path: string; duration_ms: number; duration_ns: number }>("POST", "/v1/clone", {
      golden_path: goldenPath,
      dst_path: dstPath,
    });
  }

  createSandbox(spec: SandboxSpec) {
    return this.req<SandboxInfo>("POST", "/v1/sandboxes", spec);
  }

  listSandboxes() {
    return this.req<{ sandboxes: SandboxInfo[] }>("GET", "/v1/sandboxes");
  }

  getSandbox(id: string) {
    return this.req<SandboxInfo>("GET", `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  suspendSandbox(id: string) {
    return this.req<SandboxInfo>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/suspend`);
  }

  resumeSandbox(id: string) {
    return this.req<SandboxInfo>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/resume`);
  }

  stopSandbox(id: string) {
    return this.req<{ ok: boolean }>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/stop`);
  }

  deleteSandbox(id: string) {
    return this.req<{ ok: boolean }>("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  exec(id: string, params: ExecParams, signal?: AbortSignal) {
    return this.req<ExecResult>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/exec`, params, signal);
  }

  writeFile(id: string, filePath: string, content: string | Buffer, mode = 0o644, signal?: AbortSignal) {
    const data_b64 = Buffer.isBuffer(content)
      ? content.toString("base64")
      : Buffer.from(content, "utf8").toString("base64");
    return this.req<{ written: number }>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/files/write`,
      {
        path: filePath,
        data_b64,
        mode,
      },
      signal,
    );
  }

  async readFile(id: string, filePath: string, signal?: AbortSignal): Promise<string> {
    const r = await this.req<{ data_b64: string; size: number }>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/files/read`,
      { path: filePath },
      signal,
    );
    return Buffer.from(r.data_b64, "base64").toString("utf8");
  }

  agentHealth(id: string) {
    return this.req<HealthResult>("GET", `/v1/sandboxes/${encodeURIComponent(id)}/health`);
  }

  listDir(id: string, dirPath: string, signal?: AbortSignal) {
    return this.req<{ entries: DirEntry[] }>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/files/list`,
      {
        path: dirPath,
      },
      signal,
    );
  }

  acquireLease(id: string, owner: string, ttlSeconds = 60) {
    return this.req<LeaseInfo>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/leases`, {
      owner,
      ttl_seconds: ttlSeconds,
    });
  }

  releaseLease(id: string, leaseId: string) {
    return this.req<{ ok: boolean }>(
      "DELETE",
      `/v1/sandboxes/${encodeURIComponent(id)}/leases/${encodeURIComponent(leaseId)}`,
    );
  }

  startBrowserCell(id: string) {
    return this.req<BrowserCellEndpoint>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/browser/start`);
  }

  restartBrowserCell(id: string) {
    return this.req<BrowserCellEndpoint>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/browser/restart`);
  }
}

export class CDPProxyClient {
  constructor(public readonly baseUrl: string) {}

  private async req<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`cdp-proxy ${method} ${route} -> ${res.status}: ${text}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  healthz() {
    return this.req<{ ok: boolean; mode: string }>("GET", "/healthz");
  }

  getState() {
    return this.req<CDPProxyState>("GET", "/v1/state");
  }

  setMode(mode: CDPProxyState["mode"]) {
    return this.req<{ mode: string }>("POST", "/v1/mode", { mode });
  }

  setUpstream(cdpHttpAddr: string, vncTcpAddr: string) {
    return this.req<{ ok: boolean }>("POST", "/v1/upstream", {
      cdp_http_addr: cdpHttpAddr,
      vnc_tcp_addr: vncTcpAddr,
    });
  }

  vncWsUrl(): string {
    return this.baseUrl.replace(/^http/, "ws") + "/vnc";
  }
}

export interface IssueSecretRequest {
  user_id: string;
  sandbox_id: string;
  real_secret: string;
  format?: "generic" | "github" | "openai";
  custom_surrogate?: string;
  allowed_hosts: string[];
  allowed_path_prefixes?: string[];
  allowed_methods?: string[];
  deny_path_patterns?: string[];
  require_approval_methods?: string[];
  block_when_tainted?: boolean;
  ttl_seconds?: number;
}

export interface ApprovalRecord {
  id: string;
  sandbox_id: string;
  user_id: string;
  method: string;
  url: string;
  host: string;
  path: string;
  token_id: string;
  status: string;
  decision_mode?: string;
  scope?: string;
  created_at: string;
  decided_at?: string;
}

export interface AllowRule {
  key: string;
  sandbox_id: string;
  user_id: string;
  scope: "destination_domain" | "connector";
  host?: string;
  token_id?: string;
  created_at: string;
}

export interface TokenBindingMetadata {
  token_id: string;
  user_id: string;
  sandbox_id: string;
  allowed_hosts: string[];
  allowed_path_prefixes?: string[];
  allowed_methods?: string[];
  deny_path_patterns?: string[];
  require_approval_methods?: string[];
  block_when_tainted: boolean;
  expires_at: string;
  created_at: string;
}

export class SentinelClient {
  constructor(public readonly adminUrl: string) {}

  private async req<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.adminUrl}${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`sentinel ${method} ${route} -> ${res.status}: ${text}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  healthz() {
    return this.req<{ ok: boolean }>("GET", "/healthz");
  }

  issueSecret(req: IssueSecretRequest) {
    return this.req<{ token_id: string; surrogate_token: string }>("POST", "/v1/secrets", req);
  }

  listApprovals(status?: string) {
    const q = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.req<{ approvals: ApprovalRecord[] }>("GET", `/v1/approvals${q}`);
  }

  async listBindings(userId?: string): Promise<{ bindings: TokenBindingMetadata[] }> {
    const q = userId ? `?user_id=${encodeURIComponent(userId)}` : "";
    try {
      return await this.req<{ bindings: TokenBindingMetadata[] }>("GET", `/v1/bindings${q}`);
    } catch {
      return { bindings: [] };
    }
  }

  approve(id: string) {
    return this.req<{ id: string; status: string }>("POST", `/v1/approvals/${encodeURIComponent(id)}/approve`, {});
  }

  deny(id: string) {
    return this.req<{ id: string; status: string }>("POST", `/v1/approvals/${encodeURIComponent(id)}/deny`, {});
  }

  decideApproval(
    id: string,
    decision: "allow_once" | "allow_always" | "deny",
    scope?: "destination_domain" | "connector",
  ) {
    return this.req<{ id: string; status: string; decision?: string; scope?: string; allow_rule?: AllowRule }>(
      "POST",
      `/v1/approvals/${encodeURIComponent(id)}/decision`,
      { decision, ...(scope ? { scope } : {}) },
    );
  }

  listAllowRules() {
    return this.req<{ rules: AllowRule[] }>("GET", "/v1/allow-rules").catch(() => ({ rules: [] as AllowRule[] }));
  }

  addAllowRule(rule: {
    sandbox_id: string;
    user_id: string;
    scope: "destination_domain" | "connector";
    host?: string;
    token_id?: string;
  }) {
    return this.req<{ rule: AllowRule }>("POST", "/v1/allow-rules", rule);
  }

  updateBindingPolicy(tokenId: string, policy: "ALLOW" | "ESCALATE" | "DENY") {
    return this.req<{ binding: TokenBindingMetadata; policy: string }>(
      "PATCH",
      `/v1/bindings/${encodeURIComponent(tokenId)}/policy`,
      { policy },
    );
  }

  setTaint(sandboxId: string, tainted: boolean) {
    return this.req<{ sandbox_id: string; tainted: boolean }>(
      "POST",
      `/v1/taint/${encodeURIComponent(sandboxId)}`,
      { tainted },
    );
  }

  audit() {
    return this.req<{ events: unknown[] }>("GET", "/v1/audit");
  }
}

export interface ManagedProcess {
  proc: ChildProcess;
  stop: () => Promise<void>;
}

export async function waitForHttpHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

export async function startDaemonProcess(
  binPath: string,
  args: string[],
  healthUrl: string,
  logPath?: string,
): Promise<ManagedProcess> {
  if (!fs.existsSync(binPath)) {
    throw new Error(`Daemon binary not found: ${binPath}`);
  }
  const outFd = logPath
    ? (fs.mkdirSync(path.dirname(logPath), { recursive: true }), fs.openSync(logPath, "a"))
    : undefined;
  const proc = spawn(binPath, args, {
    stdio: outFd !== undefined ? ["ignore", outFd, outFd] : ["ignore", "pipe", "pipe"],
  });

  let stderrBuf = "";
  if (proc.stderr) {
    proc.stderr.on("data", (d) => {
      stderrBuf += d.toString();
    });
  }

  const exitPromise = new Promise<number | null>((resolve) => {
    proc.once("exit", (code) => {
      if (outFd !== undefined) {
        try {
          fs.closeSync(outFd);
        } catch {}
      }
      resolve(code);
    });
  });

  try {
    await waitForHttpHealth(healthUrl, 12_000);
  } catch (err) {
    proc.kill("SIGKILL");
    throw new Error(`Failed starting ${path.basename(binPath)}: ${String(err)} ${stderrBuf}`);
  }

  return {
    proc,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 5000))]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await exitPromise;
        }
      }
    },
  };
}
