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

    // Several instances on one PostgreSQL: listen for cache-invalidation events and
    // join the leader election (both do nothing with SQLite).
    const { startClusterEvents } = await import("@/lib/cluster/events.js");
    const { startLeaderElection } = await import("@/lib/cluster/leader.js");
    startClusterEvents();
    startLeaderElection();

    // Notification webhook (key requests, quota warnings, expiring keys).
    const { startNotifications } = await import("@/lib/notify/index.js");
    startNotifications();

    // Daily purge of old request logs (REQUEST_LOG_RETENTION_DAYS; leader only). Started
    // here, not from the UI bootstrap, so it runs on a server that never renders a page.
    const { startRequestLogRetention } = await import("@/lib/requestLog/retention.js");
    startRequestLogRetention();

    // prom-client is loaded here at start (and never when metrics are off), so the first
    // request is counted too.
    if (String(process.env.METRICS_ENABLED || "").toLowerCase() === "true") {
      const { loadMetricsClient } = await import("@/lib/metrics/registry.js");
      await loadMetricsClient().catch((e) => console.warn("[metrics] cannot load prom-client:", e.message));
    }
  }
}
