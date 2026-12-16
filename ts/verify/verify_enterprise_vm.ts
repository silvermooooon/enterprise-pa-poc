import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonProcess, type ManagedProcess } from "../packages/control-plane/src/index.ts";
import { enterpriseClient, GatewayError } from "../packages/web-ui/src/enterprise.ts";
import { getFreePort, GOLDEN_DIR, REPO_ROOT, SANDBOXD_BIN } from "./common.ts";

const dir = mkdtempSync(join(tmpdir(), "pa-verify-"));
const goBin = join(dir, "pa-local");
const sandbox = "127.0.0.1:" + await getFreePort();
const url = "http://" + sandbox;
let daemon: ManagedProcess | undefined;
let gateway: ManagedProcess | undefined;
try {
  execFileSync("go", ["build", "-o", goBin, "./cmd/pa-local"], { cwd: join(REPO_ROOT, "go") });
  // macOS limits AF_UNIX paths to 104 bytes including the sandbox and timestamp.
  if (process.platform === "darwin") process.env.TMPDIR = "/tmp";
  daemon = await startDaemonProcess(process.env.PA_SANDBOXD_BIN ?? SANDBOXD_BIN, [
    "--listen", sandbox, "--golden-dir", process.env.PA_GOLDEN_DIR ?? GOLDEN_DIR,
    "--work-dir", dir, "--max-active-vms", "4", "--max-active-ram-mib", "4096",
  ], url + "/healthz");
  const port = await getFreePort();
  const base = "http://127.0.0.1:" + port;
  for (const user of ["ALICE", "BOB", "CHEN"]) process.env["PA_LOCAL_" + user] = randomUUID();
  gateway = await startDaemonProcess(goBin, ["-port", String(port), "-sandboxd", url,
    "-bundle", join(REPO_ROOT, "ts/dist/pa-guest.cjs")], base + "/healthz");
  const client = (user: string) => enterpriseClient(base, () => process.env["PA_LOCAL_" + user]!);
  const alice = client("ALICE");
  const room = alice.room("project");
  const bob = client("BOB").room("project");
  const guests = async () => (await (await fetch(url + "/v1/sandboxes")).json()).sandboxes as { sandbox_id: string }[];
  const answer = await alice.personal("private-marker");
  assert.equal(answer.status, "answered");
  assert.match(answer.output, /private-marker/);
  assert.deepEqual(answer.tools_used, []);
  const [personal] = await guests();
  assert.ok(personal);
  assert.ok((await fetch(url + "/v1/sandboxes/" + personal.sandbox_id + "/suspend", { method: "POST" })).ok);
  assert.equal((await alice.personal("wake")).status, "answered");
  assert.deepEqual((await guests()).map(g => g.sandbox_id), [personal.sandbox_id]);
  const group = await room.turn("lead", "room-marker");
  assert.match(group.output, /room-marker/);
  assert.doesNotMatch(group.output, /private-marker/);
  const item = await room.create("核对指定基线");
  await assert.rejects(bob.execute(item), (e: GatewayError) => e.status === 403);
  const result = await room.execute(item);
  assert.equal(result.state, "awaiting_approval");
  assert.match(result.candidate!, /demo-v1/);
  assert.ok(result.artifact);
  await assert.rejects(room.approve(result), (e: GatewayError) => e.status === 403);
  const view = await bob.get(result.id, "reviewer");
  await assert.rejects(bob.approve({ ...view, artifact: "old" }), (e: GatewayError) => e.status === 409);
  assert.equal((await bob.approve(view)).approved_by, "bob");
  await assert.rejects(client("CHEN").room("project").approve(view), (e: GatewayError) => e.status === 409);
  assert.deepEqual((await guests()).map(g => g.sandbox_id), [personal.sandbox_id]);
  assert.equal((await client("BOB").personal("separate")).status, "answered");
  assert.equal(new Set((await guests()).map(g => g.sandbox_id)).size, 2);
  await daemon.stop();
  daemon = undefined;
  await assert.rejects(alice.personal("no fallback"), (e: GatewayError) => e.status === 502);
  console.log("PASS · two personal VMs, suspend/resume, Room turn, worker VM, role and artifact checks, no fallback");
} finally {
  await gateway?.stop();
  await daemon?.stop();
  rmSync(dir, { recursive: true, force: true });
}
