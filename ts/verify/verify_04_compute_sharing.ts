import fs from "node:fs";
import path from "node:path";
import { SandboxdClient, startDaemonProcess } from "../packages/control-plane/src/index.ts";
import { DATA_DIR, GOLDEN_DIR, SANDBOXD_BIN, VerifyRunner, getFreePort, sleep } from "./common.ts";

async function main() {
  const runner = new VerifyRunner("verify_04_compute_sharing");
  const port = await getFreePort();
  const workDir = path.join(DATA_DIR, `verify04-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  // Tight oversubscription caps: MAX_ACTIVE_VMS=2, MAX_ACTIVE_RAM_MIB=2048 (4 users x 1024 MiB = 4096 MiB = 2x cap)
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
      "2",
      "--max-active-ram-mib",
      "2048",
    ],
    `http://127.0.0.1:${port}/healthz`,
    path.join(workDir, "sandboxd.log"),
  );
  const client = new SandboxdClient(`http://127.0.0.1:${port}`);

  try {
    const startCounterInVM = async (id: string) => {
      const js = `const fs=require('fs'); let n=10; const f=()=>fs.writeFileSync('/tmp/mem.json',JSON.stringify({id:'${id}',pid:process.pid,n})); f(); setInterval(()=>{n++;f();},250);`;
      const det = await client.exec(id, { cmd: "node", args: ["-e", js], detach: true });
      await sleep(500);
      const doc = JSON.parse(await client.readFile(id, "/tmp/mem.json")) as { id: string; pid: number; n: number };
      return { spawnedPid: det.pid, ...doc };
    };

    // 1. Activate u1, u2, u3, u4 sequentially (4 x 1024 MiB = 4 GiB > 2 GiB cap)
    await client.createSandbox({ sandbox_id: "u1", user_id: "u1", vcpus: 2, memory_mib: 1024 });
    const u1StateBefore = await startCounterInVM("u1");
    await sleep(100);

    await client.createSandbox({ sandbox_id: "u2", user_id: "u2", vcpus: 2, memory_mib: 1024 });
    const u2StateBefore = await startCounterInVM("u2");
    await sleep(100);

    await client.createSandbox({ sandbox_id: "u3", user_id: "u3", vcpus: 2, memory_mib: 1024 });
    const statsAfterU3 = await client.stats();
    await sleep(100);

    await client.createSandbox({ sandbox_id: "u4", user_id: "u4", vcpus: 2, memory_mib: 1024 });
    const statsAfterU4 = await client.stats();

    const [infoU1, infoU2, infoU3, infoU4] = await Promise.all([
      client.getSandbox("u1"),
      client.getSandbox("u2"),
      client.getSandbox("u3"),
      client.getSandbox("u4"),
    ]);

    runner.metrics.after_4_users = {
      stats_after_u3: statsAfterU3,
      stats_after_u4: statsAfterU4,
      states: { u1: infoU1.state, u2: infoU2.state, u3: infoU3.state, u4: infoU4.state },
    };

    runner.assert(
      "active_vm_cap_never_exceeded_during_4_user_activation",
      statsAfterU3.active_vms <= 2 &&
        statsAfterU4.active_vms <= 2 &&
        statsAfterU4.peak_active_vms <= 2 &&
        statsAfterU4.active_ram_mib <= 2048,
      statsAfterU4,
    );
    runner.assert(
      "u1_and_u2_lru_evicted_to_suspended_warm",
      infoU1.state === "SUSPENDED_WARM" &&
        infoU2.state === "SUSPENDED_WARM" &&
        infoU1.host_rss_bytes === 0 &&
        infoU2.host_rss_bytes === 0 &&
        infoU3.state === "RUNNING" &&
        infoU4.state === "RUNNING",
      { u1: infoU1.state, u2: infoU2.state, u3: infoU3.state, u4: infoU4.state },
    );

    // 2. Concurrent requests to suspended u1 trigger Singleflight auto-wake (zero 5xx) + evict oldest active VM (u3)
    const wakeStart = Date.now();
    const concurrentResults = await Promise.all([
      client.exec("u1", { shell: true, cmd: "cat /tmp/mem.json" }),
      client.exec("u1", { shell: true, cmd: "echo wake_req_2" }),
      client.exec("u1", { shell: true, cmd: "echo wake_req_3" }),
      client.exec("u1", { shell: true, cmd: "echo wake_req_4" }),
    ]);
    const wakeDurationMs = Date.now() - wakeStart;

    const u1AfterWake = JSON.parse(concurrentResults[0].stdout.trim()) as { id: string; pid: number; n: number };
    const statsAfterWake = await client.stats();
    const infoU3AfterWake = await client.getSandbox("u3");
    const infoU1AfterWake = await client.getSandbox("u1");

    runner.metrics.singleflight_wake = {
      wake_duration_ms: wakeDurationMs,
      u1_before: u1StateBefore,
      u1_after: u1AfterWake,
      wakes_total: statsAfterWake.wakes_total,
      singleflight_shared: statsAfterWake.singleflight_shared,
      evictions_total: statsAfterWake.evictions_total,
      u3_state_after_u1_wake: infoU3AfterWake.state,
      peak_active_vms: statsAfterWake.peak_active_vms,
    };

    runner.assert(
      "singleflight_auto_wake_zero_5xx_and_preserved_memory_state",
      concurrentResults.every((r) => r.exit_code === 0) &&
        u1AfterWake.pid === u1StateBefore.pid &&
        u1AfterWake.n >= u1StateBefore.n &&
        statsAfterWake.wakes_total === 1 &&
        statsAfterWake.singleflight_shared >= 1,
      runner.metrics.singleflight_wake,
    );
    runner.assert(
      "wake_evicted_oldest_active_vm_staying_within_cap",
      infoU1AfterWake.state === "RUNNING" &&
        infoU3AfterWake.state === "SUSPENDED_WARM" &&
        statsAfterWake.active_vms <= 2 &&
        statsAfterWake.peak_active_vms <= 2,
      { u1: infoU1AfterWake.state, u3: infoU3AfterWake.state, stats: statsAfterWake },
    );

    // Also verify u2 preserved its in-memory state when later woken (quick check? keep u1+u4 active for CPU check first!)
    // 3. CPU contention check: saturate CPU in u1 while measuring u4 command latency
    const baseStart = Date.now();
    await client.exec("u4", { shell: true, cmd: "echo baseline_ok" });
    const baselineMs = Date.now() - baseStart;

    // Launch CPU burn on u1 (2.5s tight JS loop across 2 workers)
    const burnPromise = client.exec("u1", {
      shell: true,
      cmd: "node -e 'const e=Date.now()+2000; while(Date.now()<e){}' & node -e 'const e=Date.now()+2000; while(Date.now()<e){}' & wait",
    });
    await sleep(300);

    const contentionLatencies: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const r = await client.exec("u4", { shell: true, cmd: `echo ping_${i}` });
      contentionLatencies.push(Date.now() - t0);
      if (r.exit_code !== 0) throw new Error(`u4 exec failed under contention: ${r.stderr}`);
    }
    await burnPromise;
    const maxContentionMs = Math.max(...contentionLatencies);
    runner.metrics.cpu_contention = {
      u4_baseline_ms: baselineMs,
      u4_under_u1_burn_ms: contentionLatencies,
      max_contention_ms: maxContentionMs,
    };
    runner.assert("cpu_contention_u4_latency_bounded", maxContentionMs < 1500, runner.metrics.cpu_contention);

    // Verify u2 in-memory state also survived LRU eviction
    const u2Check = await client.exec("u2", { shell: true, cmd: "cat /tmp/mem.json" });
    const u2After = JSON.parse(u2Check.stdout.trim()) as { pid: number; n: number };
    runner.assert("u2_in_memory_state_preserved_after_eviction", u2After.pid === u2StateBefore.pid && u2After.n >= u2StateBefore.n, {
      before: u2StateBefore,
      after: u2After,
    });

    for (const id of ["u1", "u2", "u3", "u4"]) {
      await client.deleteSandbox(id);
    }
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
