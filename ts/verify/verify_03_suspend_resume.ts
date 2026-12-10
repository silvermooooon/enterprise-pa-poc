import fs from "node:fs";
import path from "node:path";
import { SandboxdClient, startDaemonProcess } from "../packages/control-plane/src/index.ts";
import { DATA_DIR, GOLDEN_DIR, SANDBOXD_BIN, VerifyRunner, getFreePort, sleep } from "./common.ts";

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const runner = new VerifyRunner("verify_03_suspend_resume");
  const port = await getFreePort();
  const workDir = path.join(DATA_DIR, `verify03-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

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
    // 1. Boot real microVM
    const bootInfo = await client.createSandbox({
      sandbox_id: "user_a",
      user_id: "user_a",
      vcpus: 2,
      memory_mib: 512,
    });
    runner.metrics.boot_duration_ms = bootInfo.boot_duration_ms;
    runner.metrics.bootloader = bootInfo.bootloader;

    // 2. Write persistent disk file + start live in-memory stateful counter process
    await client.writeFile("user_a", "/home/agent/before_suspend.txt", "PERSISTED_ACROSS_SUSPEND_RESUME_OK\n");

    const counterScript = [
      "const fs = require('fs');",
      "const memSecret = 'in_mem_token_xyz_03';",
      "let count = 1;",
      "const dump = () => fs.writeFileSync('/tmp/counter.json', JSON.stringify({ pid: process.pid, count, memSecret, guestTs: Date.now() }));",
      "dump();",
      "setInterval(() => { count++; dump(); }, 200);",
    ].join(" ");

    const detached = await client.exec("user_a", {
      cmd: "node",
      args: ["-e", counterScript],
      detach: true,
    });
    await sleep(900);

    const readCounter = async () => {
      const raw = await client.readFile("user_a", "/tmp/counter.json");
      return JSON.parse(raw) as { pid: number; count: number; memSecret: string; guestTs: number };
    };

    const beforeCounter = await readCounter();
    const infoBefore = await client.getSandbox("user_a");
    runner.metrics.pre_suspend = {
      host_pid: infoBefore.host_pid,
      host_rss_mib: Number((infoBefore.host_rss_bytes / (1024 * 1024)).toFixed(2)),
      counter_pid: beforeCounter.pid,
      counter_value: beforeCounter.count,
    };

    runner.assert("pre_suspend_vm_running_with_nonzero_rss", infoBefore.host_pid > 0 && infoBefore.host_rss_bytes > 0, {
      host_pid: infoBefore.host_pid,
      host_rss_bytes: infoBefore.host_rss_bytes,
    });
    runner.assert("pre_suspend_counter_alive", beforeCounter.pid === detached.pid && beforeCounter.count >= 2, beforeCounter);

    // 3. Suspend (Pause -> SaveMachineStateToPath -> exit host VMM worker -> 0 MiB RSS)
    const suspendStart = Date.now();
    const susInfo = await client.suspendSandbox("user_a");
    const suspendMs = Date.now() - suspendStart;
    const snapSizeBytes = susInfo.snapshot_path && fs.existsSync(susInfo.snapshot_path) ? fs.statSync(susInfo.snapshot_path).size : 0;

    runner.metrics.suspend_duration_ms = suspendMs;
    runner.metrics.snapshot_size_mib = Number((snapSizeBytes / (1024 * 1024)).toFixed(2));
    runner.metrics.suspended_state = {
      state: susInfo.state,
      host_pid: susInfo.host_pid,
      host_rss_bytes: susInfo.host_rss_bytes,
      old_vmm_process_alive: isPidAlive(infoBefore.host_pid),
    };

    runner.assert(
      "suspend_vmm_exited_and_zero_rss",
      susInfo.state === "SUSPENDED_WARM" &&
        susInfo.host_pid === 0 &&
        susInfo.host_rss_bytes === 0 &&
        !isPidAlive(infoBefore.host_pid),
      runner.metrics.suspended_state,
    );

    // 4. Wait >= 5 seconds while completely suspended (0 host RAM)
    const waitMs = 5500;
    await sleep(waitMs);
    runner.metrics.suspended_wait_ms = waitMs;

    // 5. Resume (RestoreMachineStateFromURL -> Resume -> clock sync -> agentd vsock)
    const resumeStart = Date.now();
    const resInfo = await client.resumeSandbox("user_a");
    const resumeWallMs = Date.now() - resumeStart;
    runner.metrics.resume_duration_ms = resInfo.resume_duration_ms;
    runner.metrics.resume_wall_ms = resumeWallMs;

    // Wait briefly so counter ticks forward from its frozen in-memory count
    await sleep(700);
    const afterCounter = await readCounter();
    const healthAfter = await client.agentHealth("user_a");
    const clockDeltaMs = Math.abs(Date.now() - healthAfter.guest_time_unix_ms);
    const diskContent = await client.readFile("user_a", "/home/agent/before_suspend.txt");
    const execAfter = await client.exec("user_a", { shell: true, cmd: "echo agentd_responsive_after_resume" });

    runner.metrics.post_resume = {
      host_pid: resInfo.host_pid,
      host_rss_mib: Number((resInfo.host_rss_bytes / (1024 * 1024)).toFixed(2)),
      counter_pid: afterCounter.pid,
      counter_value: afterCounter.count,
      mem_secret: afterCounter.memSecret,
      clock_delta_ms: clockDeltaMs,
    };

    runner.assert("resume_latency_under_2000ms", resInfo.resume_duration_ms < 2000 && resumeWallMs < 2000, {
      resume_duration_ms: resInfo.resume_duration_ms,
      resume_wall_ms: resumeWallMs,
    });
    runner.assert(
      "same_pid_and_monotonic_memory_counter",
      afterCounter.pid === beforeCounter.pid &&
        afterCounter.count > beforeCounter.count &&
        afterCounter.memSecret === "in_mem_token_xyz_03",
      { before: beforeCounter, after: afterCounter },
    );
    runner.assert("disk_state_preserved", diskContent.trim() === "PERSISTED_ACROSS_SUSPEND_RESUME_OK", {
      diskContent: diskContent.trim(),
    });
    runner.assert("guest_clock_synced_under_1s", clockDeltaMs < 1000, { clockDeltaMs });
    runner.assert(
      "agentd_vsock_responsive_post_resume",
      execAfter.exit_code === 0 && execAfter.stdout.trim() === "agentd_responsive_after_resume",
      execAfter,
    );

    await client.deleteSandbox("user_a");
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
