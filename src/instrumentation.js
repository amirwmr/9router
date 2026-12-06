export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    // prom-client is loaded here at start (and never when metrics are off), so the first
    // request is counted too.
    if (String(process.env.METRICS_ENABLED || "").toLowerCase() === "true") {
      const { loadMetricsClient } = await import("@/lib/metrics/registry.js");
      await loadMetricsClient().catch((e) => console.warn("[metrics] cannot load prom-client:", e.message));
    }
  }
}
