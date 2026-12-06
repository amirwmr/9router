// Prometheus registry + metric definitions.
//
// Next.js bundles every route handler separately, so module-level state is NOT
// shared between /api/v1/* (which records) and /api/metrics (which exposes).
// The registry therefore lives on globalThis, one per Node process.
// prom-client is loaded on first use, and only when METRICS_ENABLED=true: an installation
// with metrics off never loads it (nor its default collectors). The loaded module lives on
// globalThis next to the registry, for the same reason (separate route bundles).
const GLOBAL_KEY = Symbol.for("9router.metrics.registry");
const CLIENT_KEY = Symbol.for("9router.metrics.client");

// Distinct model label values per provider. A provider's list fills with models that
// really answered (see boundedModel in index.js); everything else is "other".
export const MAX_MODEL_LABELS = 100;

/** Load prom-client (once). Resolves to true when metrics can be recorded. */
export async function loadMetricsClient() {
  if (!globalThis[CLIENT_KEY]) {
    const mod = await import("prom-client");
    globalThis[CLIENT_KEY] = mod.default ?? mod;
  }
  return true;
}

export function isMetricsReady() {
  return Boolean(globalThis[CLIENT_KEY]);
}
const LATENCY_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40, 60, 120, 300];
const TTFB_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];

export function isMetricsEnabled(env = process.env) {
  return String(env.METRICS_ENABLED || "").toLowerCase() === "true";
}

export function isKeyLabelsEnabled(env = process.env) {
  return String(env.METRICS_KEY_LABELS || "").toLowerCase() === "true";
}

// Provider connection state for the gauge: disabled wins over cooling down.
function connectionState(connection, cooling) {
  if (connection.isActive === false) return "disabled";
  return cooling ? "cooling_down" : "active";
}

function build() {
  const client = globalThis[CLIENT_KEY];
  if (!client) throw new Error("metrics client not loaded");
  const registry = new client.Registry();
  const keyLabels = isKeyLabelsEnabled();
  // Per-key and per-team series are opt-in (METRICS_KEY_LABELS=true): names are
  // administrator-chosen, but the number of keys is not bounded by the gateway.
  const key = keyLabels ? ["key", "team"] : [];
  const reg = [registry];

  client.collectDefaultMetrics({ register: registry });

  const m = {
    registry,
    keyLabels,
    knownModels: new Map(), // provider -> Set of model label values admitted so far
    requests: new client.Counter({
      name: "ninerouter_requests_total",
      help: "Upstream requests handled, one per upstream attempt (combo/account fallbacks count each attempt).",
      labelNames: ["endpoint", "provider", "model", "status_class", ...key],
      registers: reg,
    }),
    duration: new client.Histogram({
      name: "ninerouter_request_duration_seconds",
      help: "Time from request start to completion (streams: until the stream ends).",
      labelNames: ["provider", "model", "stream"],
      buckets: LATENCY_BUCKETS,
      registers: reg,
    }),
    ttfb: new client.Histogram({
      name: "ninerouter_time_to_first_byte_seconds",
      help: "Time from request start to the first streamed token.",
      labelNames: ["provider", "model"],
      buckets: TTFB_BUCKETS,
      registers: reg,
    }),
    tokens: new client.Counter({
      name: "ninerouter_tokens_total",
      help: "Tokens processed. type is input (non-cached), output, cache_read or cache_creation.",
      labelNames: ["provider", "model", "type", ...key],
      registers: reg,
    }),
    upstreamErrors: new client.Counter({
      name: "ninerouter_upstream_errors_total",
      help: "Failed upstream attempts by kind (rate_limited, auth, timeout, other).",
      labelNames: ["provider", "kind"],
      registers: reg,
    }),
    fallbacks: new client.Counter({
      name: "ninerouter_fallbacks_total",
      help: "Fallbacks taken after a failed attempt: next account of a provider or next model of a combo.",
      labelNames: ["type"],
      registers: reg,
    }),
    activeStreams: new client.Gauge({
      name: "ninerouter_active_streams",
      help: "Streaming responses currently open.",
      registers: reg,
    }),
    rejected: new client.Counter({
      name: "ninerouter_rejected_requests_total",
      help: "Requests refused before any upstream was called. reason: auth (missing, invalid or expired key), key_access (model not allowed for the key), team (the key's team has no account), quota (a key or team limit).",
      labelNames: ["endpoint", "reason"],
      registers: reg,
    }),
    quotaRejections: new client.Counter({
      name: "ninerouter_quota_rejections_total",
      help: "Requests refused by a key or team limit. limit: dailyTokens, monthlyTokens, totalTokens, rpm, maxConcurrent; scope: key or team.",
      labelNames: ["limit", "scope"],
      registers: reg,
    }),
    requestLogs: new client.Counter({
      name: "ninerouter_request_logs_total",
      help: "Request log records by outcome: written, dropped (queue full), failed (database write failed), body_failed (body store write failed). Only with request logging on.",
      labelNames: ["result"],
      registers: reg,
    }),
    saverBytes: new client.Counter({
      name: "ninerouter_token_saver_saved_bytes_total",
      help: "Request bytes removed by a token saver (rtk).",
      labelNames: ["saver"],
      registers: reg,
    }),
    saverTokens: new client.Counter({
      name: "ninerouter_token_saver_saved_tokens_total",
      help: "Prompt tokens reported saved by a token saver (headroom).",
      labelNames: ["saver"],
      registers: reg,
    }),
  };

  m.connections = new client.Gauge({
    name: "ninerouter_provider_connections",
    help: "Provider connections by state: active, disabled, or cooling_down (rate limited until a future time).",
    labelNames: ["provider", "state"],
    registers: reg,
    async collect() {
      this.reset();
      try {
        const { getProviderConnections } = await import("@/lib/localDb");
        const now = Date.now();
        for (const c of await getProviderConnections()) {
          const cooling = c.rateLimitedUntil && new Date(c.rateLimitedUntil).getTime() > now;
          const state = connectionState(c, cooling);
          this.inc({ provider: c.provider || "unknown", state });
        }
      } catch {
        // scrape must not fail because the DB is momentarily unreadable
      }
    },
  });

  return m;
}

export function getMetrics() {
  if (!globalThis[GLOBAL_KEY]) globalThis[GLOBAL_KEY] = build();
  return globalThis[GLOBAL_KEY];
}

/** Test helper: drop the singleton so a new env/config takes effect. */
export function resetMetricsForTests() {
  const m = globalThis[GLOBAL_KEY];
  if (m) m.registry.clear();
  delete globalThis[GLOBAL_KEY];
}
