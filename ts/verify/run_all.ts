import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const stage1Only = process.argv.includes("--stage1");

const scripts = stage1Only
  ? [
      "verify_01_isolation.ts",
      "verify_02_resource_reuse.ts",
      "verify_03_suspend_resume.ts",
      "verify_04_compute_sharing.ts",
      "verify_07_surrogate_auth_egress.ts",
    ]
  : [
      "verify_01_isolation.ts",
      "verify_02_resource_reuse.ts",
      "verify_03_suspend_resume.ts",
      "verify_04_compute_sharing.ts",
      "verify_05_agent_and_cron_wake.ts",
      "verify_06_browser_takeover.ts",
      "verify_07_surrogate_auth_egress.ts",
      "verify_08_memory_dream_tracking.ts",
      "verify_09_foreground_workers_websearch.ts",
      "verify_10_agent_core.ts",
    ];

interface ScriptSummary {
  script: string;
  status: string;
  duration_ms?: number;
  assertions_passed?: number;
  assertions_total?: number;
}

let failed = 0;
const summary: ScriptSummary[] = [];

for (const s of scripts) {
  console.error(`\n=== Running ${s} ===`);
  const res = spawnSync("npx", ["tsx", path.join(__dirname, s)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  process.stdout.write(res.stdout);
  try {
    const parsed = JSON.parse(res.stdout) as {
      script: string;
      status: string;
      duration_ms: number;
      assertions?: Array<{ passed: boolean }>;
    };
    summary.push({
      script: parsed.script,
      status: parsed.status,
      duration_ms: parsed.duration_ms,
      assertions_passed: parsed.assertions?.filter((a) => a.passed).length ?? 0,
      assertions_total: parsed.assertions?.length ?? 0,
    });
  } catch {
    summary.push({ script: s, status: res.status === 0 ? "PASS" : "FAIL" });
  }
  if (res.status !== 0) {
    failed++;
  }
}

const consolidated = {
  suite: stage1Only ? "stage1" : `full_${scripts.length}_of_${scripts.length}`,
  passed: scripts.length - failed,
  total: scripts.length,
  status: failed === 0 ? "PASS" : "FAIL",
  results: summary,
};
console.error(`\n=== Consolidated Verification Summary (${consolidated.passed}/${consolidated.total} ${consolidated.status}) ===`);
console.log(JSON.stringify(consolidated, null, 2));
process.exit(failed === 0 ? 0 : 1);
