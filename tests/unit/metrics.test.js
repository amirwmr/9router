// Prometheus metrics: label hygiene, exposition, auth, and counters moving on a mocked request.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "../translator/registerAll.js";

const { executeMock, connections, apiKeys } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  connections: [],
  apiKeys: new Map(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => connections),
  getApiKeyByKey: vi.fn(async (k) => apiKeys.get(k) || null),
}));

const metricsLib = await import("../../src/lib/metrics/index.js");
const registry = await import("../../src/lib/metrics/registry.js");
const { authorizeMetrics } = await import("../../src/lib/metrics/auth.js");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");

async function scrape() {
  return (await metricsLib.renderMetrics()).body;
}
// value of a sample line whose label set contains all of `labels`
function sample(text, name, labels = {}) {
  const re = new RegExp(`^${name}\\{([^}]*)\\} (\\S+)$`, "gm");
  let total = 0, seen = false, m;
  while ((m = re.exec(text))) {
    if (Object.entries(labels).every(([k, v]) => m[1].includes(`${k}="${v}"`))) { total += Number(m[2]); seen = true; }
  }
  return seen ? total : 0;
}

beforeEach(async () => {
  process.env.METRICS_ENABLED = "true";
  await registry.loadMetricsClient();
  delete process.env.METRICS_KEY_LABELS;
  delete process.env.METRICS_TOKEN;
  registry.resetMetricsForTests();
  connections.length = 0;
  apiKeys.clear();
  executeMock.mockReset();
});
afterEach(() => {
  delete process.env.METRICS_ENABLED;
  registry.resetMetricsForTests();
});

describe("label normalisation", () => {
  it("maps request paths to a closed endpoint set", () => {
    expect(metricsLib.normalizeEndpoint("/v1/messages")).toBe("messages");
    expect(metricsLib.normalizeEndpoint("/api/v1/chat/completions")).toBe("chat_completions");
    expect(metricsLib.normalizeEndpoint("/codex/responses")).toBe("responses");
    expect(metricsLib.normalizeEndpoint("/v1beta/models/gemini-pro:generateContent")).toBe("gemini");
    expect(metricsLib.normalizeEndpoint("/totally/user/controlled/xyz")).toBe("other");
    expect(metricsLib.normalizeEndpoint(undefined)).toBe("other");
  });
  it("normalises models and strips the context marker", () => {
    expect(metricsLib.normalizeModel("Claude-Sonnet-4[1m]")).toBe("claude-sonnet-4");
    expect(metricsLib.normalizeModel("x".repeat(200)).length).toBe(64);
    expect(metricsLib.normalizeModel("")).toBe("unknown");
  });
  it("classifies status and upstream error kinds", () => {
    expect(metricsLib.statusClass(204)).toBe("2xx");
    expect(metricsLib.statusClass(429)).toBe("4xx");
    expect(metricsLib.statusClass("garbage")).toBe("5xx");
    expect(metricsLib.upstreamErrorKind(429)).toBe("rate_limited");
    expect(metricsLib.upstreamErrorKind(403)).toBe("auth");
    expect(metricsLib.upstreamErrorKind(502, "connect ETIMEDOUT")).toBe("timeout");
    expect(metricsLib.upstreamErrorKind(500)).toBe("other");
  });
  it("caps distinct model labels per provider, and only models that answered take a slot", async () => {
    // made-up model names fail upstream: they are all "other" and take no slot
    for (let i = 0; i < registry.MAX_MODEL_LABELS + 50; i++) {
      metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: `junk${i}` }).finish({ status: 404 });
    }
    // a real model arriving afterwards is still reported under its own name
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "real-model" }).finish({ status: 200 });
    // successes fill the provider's list; the next new name is "other"
    for (let i = 0; i < registry.MAX_MODEL_LABELS; i++) {
      metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: `ok${i}` }).finish({ status: 200 });
    }
    // another provider has its own list
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "q", model: "q-model" }).finish({ status: 200 });
    // and a model admitted earlier keeps its label when it fails later
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "real-model" }).finish({ status: 500 });
    const t = await scrape();
    expect(sample(t, "ninerouter_requests_total", { provider: "p", model: "real-model" })).toBe(2);
    expect(sample(t, "ninerouter_requests_total", { provider: "q", model: "q-model" })).toBe(1);
    expect(sample(t, "ninerouter_requests_total", { provider: "p", model: "other" })).toBe(registry.MAX_MODEL_LABELS + 50 + 1); // junk + the one success past the cap
    expect(t).not.toContain("junk");
    const series = t.split("\n").filter((l) => l.startsWith("ninerouter_requests_total{")).length;
    expect(series).toBeLessThanOrEqual(registry.MAX_MODEL_LABELS + 4);
  });
});

describe("recording", () => {
  it("is a no-op when disabled", async () => {
    delete process.env.METRICS_ENABLED;
    const h = metricsLib.startRequest({ endpoint: "/v1/messages", provider: "claude", model: "m" });
    h.finish({ status: 200 });
    metricsLib.recordFallback("combo");
    process.env.METRICS_ENABLED = "true";
    expect(await scrape()).not.toContain("ninerouter_requests_total{");
  });

  it("counts requests, tokens (both usage shapes), durations and errors", async () => {
    const claude = metricsLib.startRequest({ endpoint: "/v1/messages", provider: "claude", model: "sonnet" });
    claude.finish({ status: 200, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } });
    const openai = metricsLib.startRequest({ endpoint: "/v1/chat/completions", provider: "openai", model: "gpt" });
    openai.finish({ status: 200, usage: { prompt_tokens: 150, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 50 } } });
    const limited = metricsLib.startRequest({ endpoint: "/v1/chat/completions", provider: "openai", model: "gpt" });
    limited.finish({ status: 429 });
    limited.finish({ status: 200 }); // idempotent: ignored
    metricsLib.recordFallback("account");
    metricsLib.recordFallback("combo");

    const t = await scrape();
    expect(sample(t, "ninerouter_requests_total", { endpoint: "messages", provider: "claude", model: "sonnet", status_class: "2xx" })).toBe(1);
    expect(sample(t, "ninerouter_requests_total", { endpoint: "chat_completions", provider: "openai", status_class: "4xx" })).toBe(1);
    expect(sample(t, "ninerouter_requests_total", { provider: "openai", status_class: "2xx" })).toBe(1);
    expect(sample(t, "ninerouter_tokens_total", { provider: "claude", type: "input" })).toBe(10);
    expect(sample(t, "ninerouter_tokens_total", { provider: "claude", type: "cache_read" })).toBe(100);
    expect(sample(t, "ninerouter_tokens_total", { provider: "claude", type: "cache_creation" })).toBe(20);
    expect(sample(t, "ninerouter_tokens_total", { provider: "openai", type: "input" })).toBe(100); // 150 minus cached 50
    expect(sample(t, "ninerouter_tokens_total", { provider: "openai", type: "cache_read" })).toBe(50);
    expect(sample(t, "ninerouter_upstream_errors_total", { provider: "openai", kind: "rate_limited" })).toBe(1);
    expect(sample(t, "ninerouter_fallbacks_total", { type: "account" })).toBe(1);
    expect(sample(t, "ninerouter_fallbacks_total", { type: "combo" })).toBe(1);
    expect(sample(t, "ninerouter_request_duration_seconds_count")).toBe(3);
    // process metrics
    expect(t).toContain("nodejs_heap_size_used_bytes");
    expect(t).toContain("nodejs_eventloop_lag_seconds");
  });

  it("tracks the active stream gauge and TTFB through the stream completion hook", async () => {
    const h = metricsLib.startRequest({ endpoint: "/v1/messages", provider: "claude", model: "sonnet" });
    h.streamOpen();
    h.streamOpen(); // idempotent
    expect(await scrape()).toMatch(/^ninerouter_active_streams 1$/m);
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "claude", model: "sonnet", requestStartTime: Date.now() - 2000, body: {}, stream: true,
      clientRawRequest: { endpoint: "/v1/messages" }, metrics: h,
    });
    onStreamComplete({ content: "hi" }, { prompt_tokens: 3, completion_tokens: 4 }, Date.now() - 1500);
    const t = await scrape();
    expect(t).toMatch(/^ninerouter_active_streams 0$/m);
    expect(sample(t, "ninerouter_time_to_first_byte_seconds_count", { provider: "claude" })).toBe(1);
    expect(sample(t, "ninerouter_request_duration_seconds_count", { stream: "true" })).toBe(1);
    expect(sample(t, "ninerouter_tokens_total", { provider: "claude", type: "output" })).toBe(4);
  });

  it("reports provider connections by state at scrape time", async () => {
    connections.push(
      { provider: "claude", isActive: true },
      { provider: "claude", isActive: true, rateLimitedUntil: new Date(Date.now() + 60000).toISOString() },
      { provider: "openai", isActive: false },
    );
    const t = await scrape();
    expect(sample(t, "ninerouter_provider_connections", { provider: "claude", state: "active" })).toBe(1);
    expect(sample(t, "ninerouter_provider_connections", { provider: "claude", state: "cooling_down" })).toBe(1);
    expect(sample(t, "ninerouter_provider_connections", { provider: "openai", state: "disabled" })).toBe(1);
  });

  it("adds a key label only when METRICS_KEY_LABELS=true, using the key name, never the secret", async () => {
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m", apiKey: "sk-secret-123" }).finish({ status: 200 });
    expect(await scrape()).not.toContain('key="');

    registry.resetMetricsForTests();
    process.env.METRICS_KEY_LABELS = "true";
    apiKeys.set("sk-secret-123", { id: "id-1", name: "ci-bot" });
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m", apiKey: "sk-secret-123" }).finish({ status: 200, usage: { prompt_tokens: 2, completion_tokens: 1 } });
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m", apiKey: "sk-not-a-key" }).finish({ status: 200 });
    // key names resolve asynchronously (first lookup loads the DB module)
    await vi.waitFor(async () => { expect(sample(await scrape(), "ninerouter_requests_total", { key: "unknown" })).toBe(1); }, { timeout: 5000 });
    const t = await scrape();
    expect(sample(t, "ninerouter_requests_total", { key: "ci-bot" })).toBe(1);
    expect(sample(t, "ninerouter_requests_total", { key: "unknown" })).toBe(1);
    expect(sample(t, "ninerouter_tokens_total", { key: "ci-bot", type: "output" })).toBe(1);
    expect(t).not.toContain("sk-secret-123");
  });
});

describe("handleChatCore integration", () => {
  const options = (extra = {}) => ({
    body: { model: "deepseek-chat", stream: false, messages: [{ role: "user", content: "hello" }] },
    modelInfo: { provider: "deepseek", model: "deepseek-chat" },
    credentials: { apiKey: "k", providerSpecificData: {} },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    connectionId: "c1",
    rtkEnabled: false, cavemanEnabled: false, ponytailEnabled: false, headroomEnabled: false,
    clientRawRequest: { endpoint: "/v1/chat/completions", body: {}, headers: { accept: "application/json" } },
    ...extra,
  });

  it("counts a successful non-stream request with its tokens", async () => {
    executeMock.mockResolvedValue({
      response: new Response(JSON.stringify({
        id: "x", object: "chat.completion",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop", index: 0 }],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
      }), { status: 200, headers: { "content-type": "application/json" } }),
      url: "https://api.openai.com/v1/chat/completions", headers: {}, transformedBody: null,
    });
    const r = await handleChatCore(options());
    expect(r.success).toBe(true);
    const t = await scrape();
    expect(sample(t, "ninerouter_requests_total", { endpoint: "chat_completions", provider: "deepseek", model: "deepseek-chat", status_class: "2xx" })).toBe(1);
    expect(sample(t, "ninerouter_tokens_total", { provider: "deepseek", type: "input" })).toBe(12);
    expect(sample(t, "ninerouter_tokens_total", { provider: "deepseek", type: "output" })).toBe(3);
  });

  it("counts an upstream 429 as a rate_limited error", async () => {
    executeMock.mockResolvedValue({
      response: new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "content-type": "application/json" } }),
      url: "https://api.openai.com/v1/chat/completions", headers: {}, transformedBody: null,
    });
    const r = await handleChatCore(options());
    expect(r.success).toBe(false);
    const t = await scrape();
    expect(sample(t, "ninerouter_requests_total", { provider: "deepseek", status_class: "4xx" })).toBe(1);
    expect(sample(t, "ninerouter_upstream_errors_total", { provider: "deepseek", kind: "rate_limited" })).toBe(1);
  });

  it("counts a thrown transport timeout as a 5xx timeout error", async () => {
    executeMock.mockRejectedValue(new Error("connect ETIMEDOUT 1.2.3.4:443"));
    await handleChatCore(options());
    const t = await scrape();
    expect(sample(t, "ninerouter_requests_total", { provider: "deepseek", status_class: "5xx" })).toBe(1);
    expect(sample(t, "ninerouter_upstream_errors_total", { provider: "deepseek", kind: "timeout" })).toBe(1);
  });
});

describe("authorizeMetrics", () => {
  const h = (v) => new Headers(v ? { authorization: v } : {});
  it("requires the bearer token when METRICS_TOKEN is set, from any peer", () => {
    const env = { METRICS_TOKEN: "s3cret" };
    expect(authorizeMetrics({ headers: h("Bearer s3cret"), isLocal: false, env }).ok).toBe(true);
    expect(authorizeMetrics({ headers: h("Bearer wrong!"), isLocal: true, env }).ok).toBe(false);
    expect(authorizeMetrics({ headers: h("Bearer s3cre"), isLocal: true, env }).ok).toBe(false);
    expect(authorizeMetrics({ headers: h(), isLocal: true, env }).ok).toBe(false);
    expect(authorizeMetrics({ headers: h("Basic s3cret"), isLocal: true, env }).ok).toBe(false);
  });
  it("without a token only loopback peers may scrape", () => {
    expect(authorizeMetrics({ headers: h(), isLocal: true, env: {} }).ok).toBe(true);
    expect(authorizeMetrics({ headers: h(), isLocal: false, env: {} }).ok).toBe(false);
  });
});
