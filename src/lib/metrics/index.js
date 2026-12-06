// Prometheus instrumentation hooks for the request path. Everything here is a
// no-op unless METRICS_ENABLED=true and never throws into the request path.
import { getMetrics, isMetricsEnabled, isMetricsReady, loadMetricsClient, MAX_MODEL_LABELS } from "./registry.js";

const KEY_CACHE_TTL_MS = 60_000;
const keyCache = new Map(); // raw key -> { label, at }

// Closed set so a client cannot mint label values through the URL.
const ENDPOINTS = [
  [/\/messages(\/|$)/, "messages"],
  [/\/chat\/completions(\/|$)/, "chat_completions"],
  [/\/responses(\/|$)/, "responses"],
  [/\/embeddings(\/|$)/, "embeddings"],
  [/\/images(\/|$)/, "images"],
  [/\/audio(\/|$)/, "audio"],
  [/\/(v1beta|models\/[^/]+:)/, "gemini"],
];

export function normalizeEndpoint(path) {
  if (typeof path !== "string") return "other";
  const hit = ENDPOINTS.find(([re]) => re.test(path));
  return hit ? hit[1] : "other";
}

// "name[1m]" -> "name": a trailing bracketed context marker, found by scanning back from the end.
function stripContextMarker(name) {
  if (!name.endsWith("]")) return name;
  const open = name.lastIndexOf("[");
  return open === -1 || name.slice(open + 1, -1).includes("]") ? name : name.slice(0, open);
}

export function normalizeModel(model) {
  const s = stripContextMarker(String(model || "unknown").trim().toLowerCase()).slice(0, 64);
  return s || "unknown";
}

// Model label of a finished request. Names are client-controlled, so a name becomes a label
// value only after a request for it succeeded (a made-up model fails upstream and is "other"),
// and each provider admits at most MAX_MODEL_LABELS of them: junk cannot grow the series, and
// cannot push a real model out, because failures never take a slot.
function boundedModel(m, provider, model, succeeded) {
  const name = normalizeModel(model);
  let set = m.knownModels.get(provider);
  if (set?.has(name)) return name;
  if (!succeeded) return "other";
  if (!set) { set = new Set(); m.knownModels.set(provider, set); }
  if (set.size >= MAX_MODEL_LABELS) return "other";
  set.add(name);
  return name;
}

export function statusClass(status) {
  const n = Number(status);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? `${Math.floor(n / 100)}xx` : "5xx";
}

export function upstreamErrorKind(status, message = "") {
  const n = Number(status);
  if (n === 429) return "rate_limited";
  if (n === 401 || n === 403) return "auth";
  if (n === 408 || n === 504 || /timeout|timed out|etimedout|und_err_(connect|headers|body)_timeout/i.test(String(message))) return "timeout";
  return "other";
}

// The key's name and its team's name, for the opt-in `key` / `team` labels.
async function resolveKeyLabels(apiKey) {
  if (!apiKey) return { key: "none", team: "none" };
  const hit = keyCache.get(apiKey);
  if (hit && Date.now() - hit.at < KEY_CACHE_TTL_MS) return hit.labels;
  const labels = { key: "unknown", team: "none" };
  try {
    const { getApiKeyByKey } = await import("@/lib/localDb");
    const row = await getApiKeyByKey(apiKey);
    if (row) {
      labels.key = String(row.name || row.id || "unknown").slice(0, 64);
      if (row.teamId) {
        labels.team = String(row.teamId).slice(0, 64);
        try {
          const { getTeamById } = await import("@/lib/db/repos/teamsRepo.js");
          const team = await getTeamById(row.teamId);
          if (team?.name) labels.team = String(team.name).slice(0, 64);
        } catch { /* the id is label enough */ }
      }
    }
  } catch { /* keep "unknown" */ }
  if (keyCache.size > 1000) keyCache.clear();
  keyCache.set(apiKey, { labels, at: Date.now() });
  return labels;
}

// The request log reports what it did (written, dropped, failed) to observers; count it.
// The metric set, or null when metrics are off or prom-client is still being loaded (the
// first events after a start that skipped instrumentation.js are not counted).
function readyMetrics() {
  if (!isMetricsEnabled()) return null;
  if (!isMetricsReady()) { loadMetricsClient().catch(() => {}); return null; }
  try { return getMetrics(); } catch { return null; }
}

// Registered per module instance (route bundles do not share modules), on first use.
let logObserverStarted = false;
const LOG_RESULTS = { written: "written", dropped: "dropped", failed: "failed", bodyFailed: "body_failed" };
function ensureLogObserver() {
  if (logObserverStarted) return;
  logObserverStarted = true;
  import("@/lib/requestDetailsDb.js").then((mod) => {
    mod.registerRequestLogObserver((event, n = 1) => {
      const result = LOG_RESULTS[event];
      if (!result) return;
      try { readyMetrics()?.requestLogs.inc({ result }, n); } catch { /* ignore */ }
    });
  }).catch(() => { logObserverStarted = false; });
}

const NOOP = Object.freeze({
  streamOpen() {}, streamClosed() {}, firstToken() {}, finish() {}, finishFromLog() {}, recordSaver() {},
});

/**
 * Begin tracking one upstream attempt. Returns a handle; finish() is idempotent.
 */
export function startRequest({ endpoint, provider, model, apiKey = null } = {}) {
  if (!isMetricsEnabled()) return NOOP;
  // prom-client is imported on first use; requests before it is loaded are not counted.
  if (!isMetricsReady()) { loadMetricsClient().catch(() => {}); return NOOP; }
  let m;
  try { m = getMetrics(); } catch { return NOOP; }
  ensureLogObserver();
  const startedAt = Date.now();
  const labels = {
    endpoint: normalizeEndpoint(endpoint),
    provider: String(provider || "unknown"),
    model: "other", // settled in finish(), once the outcome is known
  };
  const rawModel = model;
  let done = false;
  let streamOpened = false;
  let isStream = false;
  let ttfbMs = null;

  const run = (fn) => { try { fn(); } catch { /* metrics must never break a request */ } };

  const handle = {
    streamOpen() {
      if (streamOpened) return;
      streamOpened = true;
      isStream = true;
      run(() => m.activeStreams.inc());
    },
    streamClosed() {
      if (!streamOpened) return;
      streamOpened = false;
      run(() => m.activeStreams.dec());
    },
    firstToken(ms) { if (ms > 0) ttfbMs = ms; },
    recordSaver({ rtkBytesSaved = 0, headroomTokensSaved = 0 } = {}) {
      run(() => {
        if (rtkBytesSaved > 0) m.saverBytes.inc({ saver: "rtk" }, rtkBytesSaved);
        if (headroomTokensSaved > 0) m.saverTokens.inc({ saver: "headroom" }, headroomTokensSaved);
      });
    },
    /**
     * @param {object} r
     * @param {number} r.status HTTP status seen by the client (499 = client abort)
     * @param {object} [r.usage] canonical or provider usage object
     * @param {number} [r.ttftMs] time to first token
     * @param {number} [r.durationMs]
     * @param {string} [r.message] error text, used to detect timeouts
     * @param {boolean} [r.upstream=true] false when the failure was ours (e.g. translation)
     */
    finish({ status, usage = null, ttftMs, durationMs, message = "", upstream = true } = {}) {
      handle.streamClosed();
      if (done) return;
      done = true;
      run(() => {
        labels.model = boundedModel(m, labels.provider, rawModel, Number(status) < 400);
        const seconds = (durationMs ?? Date.now() - startedAt) / 1000;
        const cls = statusClass(status);
        const emit = (who) => {
          m.requests.inc({ ...labels, status_class: cls, ...who });
          if (usage) recordTokens(m, labels, usage, who);
        };
        if (m.keyLabels) void resolveKeyLabels(apiKey).then((who) => run(() => emit(who)));
        else emit(null);
        m.duration.observe({ provider: labels.provider, model: labels.model, stream: String(isStream) }, seconds);
        const ttfb = ttftMs ?? ttfbMs;
        if (isStream && ttfb > 0 && Number(status) < 400) m.ttfb.observe({ provider: labels.provider, model: labels.model }, ttfb / 1000);
        if (upstream && Number(status) >= 400 && Number(status) !== 499) {
          m.upstreamErrors.inc({ provider: labels.provider, kind: upstreamErrorKind(status, message) });
        }
      });
    },
    /** For the non-stream paths that report through appendLog({status, tokens}). */
    finishFromLog(extra = {}) {
      const code = Number.parseInt(String(extra.status || "").replace(/^\D+/, ""), 10);
      handle.finish({ status: Number.isInteger(code) ? code : 500, usage: extra.tokens || null });
    },
  };
  return handle;
}

function recordTokens(m, labels, usage, who) {
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
  const cacheRead = num(usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens);
  const cacheCreate = num(usage.cache_creation_input_tokens ?? usage.prompt_tokens_details?.cache_creation_tokens);
  const output = num(usage.completion_tokens ?? usage.output_tokens);
  let input;
  if (usage.cached_tokens === undefined && (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined)) {
    input = num(usage.prompt_tokens ?? usage.input_tokens); // Claude shape: already excludes cache
  } else {
    input = Math.max(0, num(usage.prompt_tokens ?? usage.input_tokens) - cacheRead - cacheCreate); // OpenAI shape: cache-inclusive
  }
  const base = { provider: labels.provider, model: labels.model, ...who };
  for (const [type, n] of [["input", input], ["output", output], ["cache_read", cacheRead], ["cache_creation", cacheCreate]]) {
    if (n > 0) m.tokens.inc({ ...base, type }, n);
  }
}

export function recordFallback(type) {
  if (!isMetricsEnabled() || !isMetricsReady()) return;
  try { getMetrics().fallbacks.inc({ type: type === "combo" ? "combo" : "account" }); } catch { /* ignore */ }
}

const REJECTION_REASONS = new Set(["auth", "key_access", "team", "quota"]);
const QUOTA_LIMITS = new Set(["dailyTokens", "monthlyTokens", "totalTokens", "rpm", "maxConcurrent"]);

/**
 * A request refused before it reached an upstream. `reason` is one of auth, key_access,
 * team, quota; any other value is ignored so the label set stays closed. `endpoint` is
 * the request path (normalised like the request counter).
 */
export function recordRejection(reason, endpoint) {
  if (!REJECTION_REASONS.has(reason)) return;
  try { readyMetrics()?.rejected.inc({ endpoint: normalizeEndpoint(endpoint), reason }); } catch { /* ignore */ }
}

/** A limit refusal: which limit and whose (key or team). Also counts as a `quota` rejection. */
export function recordQuotaRejection({ limit, scope, endpoint } = {}) {
  try {
    const m = readyMetrics();
    if (m && QUOTA_LIMITS.has(limit)) m.quotaRejections.inc({ limit, scope: scope === "team" ? "team" : "key" });
  } catch { /* ignore */ }
  recordRejection("quota", endpoint);
}

export async function renderMetrics() {
  await loadMetricsClient();
  const m = getMetrics();
  return { body: await m.registry.metrics(), contentType: m.registry.contentType };
}
