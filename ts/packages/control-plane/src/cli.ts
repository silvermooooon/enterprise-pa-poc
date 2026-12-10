import path from "node:path";
import { startControlPlaneServer } from "./server.ts";

async function main() {
  const port = Number(process.env.CONTROL_PLANE_PORT ?? "18090");
  const sandboxdUrl = process.env.SANDBOXD_URL ?? "http://127.0.0.1:18080";
  const sentinelAdminUrl = process.env.SENTINEL_ADMIN_URL ?? "http://127.0.0.1:18081";
  const cdpProxyUrl = process.env.CDP_PROXY_URL ?? "http://127.0.0.1:18082";
  const dataDir = process.env.PA_DATA_DIR ?? path.resolve(process.cwd(), "../../data");

  const cp = await startControlPlaneServer({
    port,
    sandboxdUrl,
    sentinelAdminUrl,
    cdpProxyUrl,
    scheduleStorePath: path.join(dataDir, "control-plane-schedules.json"),
    defaultIdleSuspendMs: Number(process.env.IDLE_SUSPEND_MS ?? "60000"),
  });

  console.log(
    `[control-plane] listening on ${cp.baseUrl} (llm=${cp.harness.llm.name}:${cp.harness.llm.model} sandboxd=${sandboxdUrl} sentinel=${sentinelAdminUrl} cdp=${cdpProxyUrl})`,
  );

  const shutdown = async () => {
    await cp.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[control-plane] fatal:", err);
  process.exit(1);
});
