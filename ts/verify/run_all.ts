import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const scripts = [
  "verify_01_isolation.ts",
  "verify_02_resource_reuse.ts",
  "verify_03_suspend_resume.ts",
  "verify_04_compute_sharing.ts",
  "verify_07_surrogate_auth_egress.ts",
];

let failed = 0;
const results: unknown[] = [];

for (const s of scripts) {
  console.error(`\n=== Running ${s} ===`);
  const res = spawnSync("npx", ["tsx", path.join(__dirname, s)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  process.stdout.write(res.stdout);
  try {
    results.push(JSON.parse(res.stdout));
  } catch {
    results.push({ script: s, status: res.status === 0 ? "PASS" : "FAIL", raw: res.stdout });
  }
  if (res.status !== 0) {
    failed++;
  }
}

console.error(`\n=== Stage 1 Verification Summary: ${scripts.length - failed}/${scripts.length} PASSED ===`);
process.exit(failed === 0 ? 0 : 1);
