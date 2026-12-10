import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { SandboxdClient, startDaemonProcess } from "../packages/control-plane/src/index.ts";
import { DATA_DIR, GOLDEN_DIR, SANDBOXD_BIN, VerifyRunner, getFreePort } from "./common.ts";

async function main() {
  const runner = new VerifyRunner("verify_01_isolation");
  const port = await getFreePort();
  const hostProbePort = await getFreePort();
  const workDir = path.join(DATA_DIR, `verify01-${Date.now()}`);
  const hostCanaryPath = path.join(workDir, "host-secret-canary.txt");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(hostCanaryPath, "HOST_ONLY_SECRET_DO_NOT_READ");

  // Host TCP listener to prove air-gapped microVMs cannot reach host ports directly
  const hostProbeSrv = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("HOST_PROBE_REACHED");
  });
  await new Promise<void>((resolve) => hostProbeSrv.listen(hostProbePort, "127.0.0.1", resolve));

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
    // 1. Start 2 concurrent user microVMs (user_a, user_b)
    const [infoA, infoB] = await Promise.all([
      client.createSandbox({ sandbox_id: "user_a", user_id: "user_a", vcpus: 2, memory_mib: 512 }),
      client.createSandbox({ sandbox_id: "user_b", user_id: "user_b", vcpus: 2, memory_mib: 512 }),
    ]);
    runner.metrics.boot_user_a_ms = infoA.boot_duration_ms;
    runner.metrics.boot_user_b_ms = infoB.boot_duration_ms;

    // 2. Verify independent kernels, boot_ids, hostnames, and PID 1
    const [sysA, sysB] = await Promise.all([
      client.exec("user_a", {
        shell: true,
        cmd: "printf '%s|%s|%s|%s' \"$(uname -srm)\" \"$(hostname)\" \"$(cat /proc/sys/kernel/random/boot_id)\" \"$(cat /proc/1/cmdline | tr '\\0' ' ')\"",
      }),
      client.exec("user_b", {
        shell: true,
        cmd: "printf '%s|%s|%s|%s' \"$(uname -srm)\" \"$(hostname)\" \"$(cat /proc/sys/kernel/random/boot_id)\" \"$(cat /proc/1/cmdline | tr '\\0' ' ')\"",
      }),
    ]);
    const [unameA, hostA, bootIdA, pid1A] = sysA.stdout.split("|");
    const [unameB, hostB, bootIdB, pid1B] = sysB.stdout.split("|");
    runner.metrics.user_a = { uname: unameA, hostname: hostA, boot_id: bootIdA, pid1: pid1A.trim() };
    runner.metrics.user_b = { uname: unameB, hostname: hostB, boot_id: bootIdB, pid1: pid1B.trim() };

    runner.assert("independent_linux_kernels", unameA.includes("Linux") && unameB.includes("Linux") && bootIdA !== bootIdB, {
      bootIdA,
      bootIdB,
    });
    runner.assert("distinct_hostnames", hostA !== hostB && hostA.includes("user_a") && hostB.includes("user_b"), {
      hostA,
      hostB,
    });

    // 3. Cross-VM file & process isolation
    await client.writeFile("user_a", "/home/agent/secret_a.txt", "SECRET_ONLY_FOR_USER_A_12345\n");
    await client.writeFile("user_b", "/home/agent/secret_b.txt", "SECRET_ONLY_FOR_USER_B_67890\n");

    const markerProc = await client.exec("user_a", {
      cmd: "node",
      args: ["-e", "process.title='pa_marker_user_a_only'; setTimeout(()=>{}, 60000);"],
      detach: true,
    });
    const checkAinA = await client.exec("user_a", {
      shell: true,
      cmd: "ps -ef | grep -v grep | grep -c pa_marker_user_a_only || true",
    });
    const checkAinB = await client.exec("user_b", {
      shell: true,
      cmd: "test -e /home/agent/secret_a.txt && echo FOUND || echo MISSING; ps -ef | grep -v grep | grep -c pa_marker_user_a_only || true",
    });
    runner.assert(
      "zero_cross_vm_file_and_process_visibility",
      Number(checkAinA.stdout.trim()) >= 1 &&
        checkAinB.stdout.includes("MISSING") &&
        !checkAinB.stdout.includes("SECRET_ONLY_FOR_USER_A") &&
        checkAinB.stdout.trim().endsWith("0"),
      { user_a_marker_pid: markerProc.pid, user_a_sees_marker: checkAinA.stdout.trim(), user_b_probe: checkAinB.stdout.trim() },
    );

    // 4. Zero host filesystem visibility
    const hostFsProbe = await client.exec("user_a", {
      shell: true,
      cmd: `test -e "${hostCanaryPath}" && echo LEAKED || echo BLOCKED; test -d /Users && echo LEAKED_USERS || echo NO_HOST_USERS`,
    });
    runner.assert(
      "zero_host_fs_access",
      hostFsProbe.stdout.includes("BLOCKED") && hostFsProbe.stdout.includes("NO_HOST_USERS"),
      { stdout: hostFsProbe.stdout.trim() },
    );

    // 5. Hardware air-gap: zero external NICs, zero direct LAN/IMDS/external network connectivity
    const netProbe = await client.exec("user_a", {
      shell: true,
      env: { HTTP_PROXY: "", HTTPS_PROXY: "", http_proxy: "", https_proxy: "" },
      cmd: [
        "IFACES=$(ls /sys/class/net | tr '\\n' ',')",
        "curl -sS --max-time 2 http://169.254.169.254/ >/dev/null 2>&1; RC_IMDS=$?",
        "curl -sS --max-time 2 http://1.1.1.1/ >/dev/null 2>&1; RC_EXT=$?",
        `curl -sS --max-time 2 http://127.0.0.1:${hostProbePort}/ >/dev/null 2>&1; RC_HOST=$?`,
        "echo \"ifaces=$IFACES imds=$RC_IMDS ext=$RC_EXT host=$RC_HOST\"",
      ].join("; "),
    });
    runner.metrics.net_probe = netProbe.stdout.trim();
    const ifaceMatch = /ifaces=([^ ]+)/.exec(netProbe.stdout);
    const ifaces = (ifaceMatch?.[1] ?? "").split(",").filter(Boolean);
    const imdsRC = Number(/imds=(\d+)/.exec(netProbe.stdout)?.[1] ?? "0");
    const extRC = Number(/ext=(\d+)/.exec(netProbe.stdout)?.[1] ?? "0");
    const hostRC = Number(/host=(\d+)/.exec(netProbe.stdout)?.[1] ?? "0");

    runner.assert("hardware_airgap_only_loopback_nic", ifaces.length === 1 && ifaces[0] === "lo", { ifaces });
    runner.assert("zero_direct_imds_ext_host_network", imdsRC !== 0 && extRC !== 0 && hostRC !== 0, {
      imdsRC,
      extRC,
      hostRC,
    });

    // 6. Persistent volume survives stop + cold restart without cross-tenant contamination
    await client.exec("user_a", { shell: true, cmd: "sync" });
    await client.stopSandbox("user_a");
    await client.createSandbox({ sandbox_id: "user_a", user_id: "user_a", vcpus: 2, memory_mib: 512 });

    const persistedA = await client.readFile("user_a", "/home/agent/secret_a.txt");
    const persistedB = await client.readFile("user_b", "/home/agent/secret_b.txt");
    const checkBStillMissingA = await client.exec("user_b", {
      shell: true,
      cmd: "test -e /home/agent/secret_a.txt && echo FOUND || echo MISSING",
    });
    runner.assert(
      "persistent_volume_survives_restart_isolated",
      persistedA.trim() === "SECRET_ONLY_FOR_USER_A_12345" &&
        persistedB.trim() === "SECRET_ONLY_FOR_USER_B_67890" &&
        checkBStillMissingA.stdout.trim() === "MISSING",
      { persistedA: persistedA.trim(), persistedB: persistedB.trim() },
    );

    await client.deleteSandbox("user_a");
    await client.deleteSandbox("user_b");
    await daemon.stop();
    hostProbeSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    runner.finish();
  } catch (err) {
    await daemon.stop().catch(() => {});
    hostProbeSrv.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    runner.finish(err);
  }
}

main();
