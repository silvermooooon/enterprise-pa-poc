import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SandboxdClient, startDaemonProcess } from "../packages/control-plane/src/index.ts";
import { DATA_DIR, GOLDEN_DIR, SANDBOXD_BIN, VerifyRunner, getFreePort } from "./common.ts";

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(filePath);
    s.on("data", (d) => h.update(d));
    s.on("end", () => resolve(h.digest("hex")));
    s.on("error", reject);
  });
}

// Accurate APFS physical container used bytes (via `df -k`)
function getAPFSUsedBytes(dir: string): number {
  const out = execFileSync("/bin/df", ["-k", dir], { encoding: "utf8" });
  const lines = out.trim().split("\n");
  const fields = lines[lines.length - 1].trim().split(/\s+/);
  const usedKB = Number(fields[2]);
  return usedKB * 1024;
}

// Physical allocated blocks of a single file (stat.blocks * 512)
function getFileAllocatedBytes(filePath: string): number {
  const st = fs.statSync(filePath);
  return st.blocks * 512;
}

async function main() {
  const runner = new VerifyRunner("verify_02_resource_reuse");
  const port = await getFreePort();
  const workDir = path.join(DATA_DIR, `verify02-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const goldenRootfs = path.join(GOLDEN_DIR, "rootfs.raw");
  const daemon = await startDaemonProcess(
    SANDBOXD_BIN,
    [
      "--listen",
      `127.0.0.1:${port}`,
      "--golden-dir",
      GOLDEN_DIR,
      "--work-dir",
      workDir,
      "--max-active-vms",
      "4",
      "--max-active-ram-mib",
      "4096",
    ],
    `http://127.0.0.1:${port}/healthz`,
    path.join(workDir, "sandboxd.log"),
  );
  const client = new SandboxdClient(`http://127.0.0.1:${port}`);

  try {
    const goldenShaBefore = await sha256File(goldenRootfs);
    const goldenAllocatedBytes = getFileAllocatedBytes(goldenRootfs);
    const goldenLogicalBytes = fs.statSync(goldenRootfs).size;
    runner.metrics.golden_logical_mib = Number((goldenLogicalBytes / (1024 * 1024)).toFixed(2));
    runner.metrics.golden_physical_mib = Number((goldenAllocatedBytes / (1024 * 1024)).toFixed(2));
    runner.metrics.golden_sha256_before = goldenShaBefore;

    // 1. Measure real APFS container physical usage BEFORE cloning 5 user disks
    execFileSync("/bin/sync");
    const apfsUsedBefore = getAPFSUsedBytes(workDir);

    const cloneTimingsMs: Record<string, number> = {};
    const clonePaths: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const uid = `user_${i}`;
      const dst = path.join(workDir, uid, "rootfs.raw");
      const res = await client.cloneDisk(dst, goldenRootfs);
      cloneTimingsMs[uid] = Number(res.duration_ms.toFixed(2));
      clonePaths.push(dst);
    }
    execFileSync("/bin/sync");
    const apfsUsedAfter5Clones = getAPFSUsedBytes(workDir);
    const delta5ClonesBytes = Math.max(0, apfsUsedAfter5Clones - apfsUsedBefore);
    const deltaRatioPct = (delta5ClonesBytes / goldenAllocatedBytes) * 100;
    const maxCloneMs = Math.max(...Object.values(cloneTimingsMs));

    runner.metrics.clone_timings_ms = cloneTimingsMs;
    runner.metrics.max_clone_ms = maxCloneMs;
    runner.metrics.five_clones_physical_delta_mib = Number((delta5ClonesBytes / (1024 * 1024)).toFixed(2));
    runner.metrics.five_clones_delta_pct_of_golden = Number(deltaRatioPct.toFixed(2));
    runner.metrics.naive_copy_would_be_mib = Number(((goldenAllocatedBytes * 5) / (1024 * 1024)).toFixed(2));

    runner.assert("all_5_clone_latencies_under_200ms", maxCloneMs < 200, { maxCloneMs, cloneTimingsMs });
    runner.assert("apfs_cow_physical_delta_under_20pct_of_golden", deltaRatioPct < 20, {
      delta_mib: runner.metrics.five_clones_physical_delta_mib,
      golden_physical_mib: runner.metrics.golden_physical_mib,
      delta_pct: runner.metrics.five_clones_delta_pct_of_golden,
    });

    // 2. Boot user_1 and user_2 as REAL microVMs using the cloned disks, write 50 MiB in user_1
    await Promise.all([
      client.createSandbox({
        sandbox_id: "user_1",
        user_id: "user_1",
        data_dir: path.join(workDir, "user_1"),
        vcpus: 2,
        memory_mib: 512,
      }),
      client.createSandbox({
        sandbox_id: "user_2",
        user_id: "user_2",
        data_dir: path.join(workDir, "user_2"),
        vcpus: 2,
        memory_mib: 512,
      }),
    ]);

    const write50 = await client.exec("user_1", {
      shell: true,
      cmd: "dd if=/dev/urandom of=/home/agent/payload_50mb.bin bs=1M count=50 status=none && sync && stat -c %s /home/agent/payload_50mb.bin",
    });
    const checkU2 = await client.exec("user_2", {
      shell: true,
      cmd: "test -e /home/agent/payload_50mb.bin && echo LEAKED || echo ISOLATED",
    });

    runner.assert(
      "cow_write_50mb_isolated_from_user_2",
      write50.exit_code === 0 && Number(write50.stdout.trim()) === 50 * 1024 * 1024 && checkU2.stdout.trim() === "ISOLATED",
      { user1_written_bytes: write50.stdout.trim(), user2_check: checkU2.stdout.trim() },
    );

    // Stop VMs and verify Golden & untouched clones (user_3..user_5) have IDENTICAL SHA-256 to Golden
    await client.stopSandbox("user_1");
    await client.stopSandbox("user_2");

    const [goldenShaAfter, u1Sha, u3Sha, u5Sha] = await Promise.all([
      sha256File(goldenRootfs),
      sha256File(clonePaths[0]),
      sha256File(clonePaths[2]),
      sha256File(clonePaths[4]),
    ]);
    runner.metrics.golden_sha256_after = goldenShaAfter;

    runner.assert("golden_image_sha256_immutable", goldenShaAfter === goldenShaBefore, {
      before: goldenShaBefore,
      after: goldenShaAfter,
    });
    runner.assert(
      "user_1_diverged_while_untouched_clones_match_golden",
      u1Sha !== goldenShaBefore && u3Sha === goldenShaBefore && u5Sha === goldenShaBefore,
      { u1_changed: u1Sha !== goldenShaBefore, u3_matches_golden: u3Sha === goldenShaBefore, u5_matches_golden: u5Sha === goldenShaBefore },
    );

    await client.deleteSandbox("user_1");
    await client.deleteSandbox("user_2");
    await daemon.stop();
    fs.rmSync(workDir, { recursive: true, force: true });
    runner.finish();
  } catch (err) {
    await daemon.stop().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
    runner.finish(err);
  }
}

main();
