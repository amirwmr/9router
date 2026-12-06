// prom-client stays unloaded while metrics are off, and a combo counts a fallback only when
// there is a next member to fall back to.
import { describe, it, expect, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";

describe("prom-client is loaded only when metrics are enabled", () => {
  it("startRequest, recordFallback and the registry module do not load it while disabled", async () => {
    delete process.env.METRICS_ENABLED;
    const lib = await import("../../src/lib/metrics/index.js");
    lib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m" }).finish({ status: 200 });
    lib.recordFallback("combo");
    expect(globalThis[Symbol.for("9router.metrics.client")]).toBeUndefined();
    const { isMetricsReady } = await import("../../src/lib/metrics/registry.js");
    expect(isMetricsReady()).toBe(false);
  });

  it("the first request after enabling loads it in the background and later ones are counted", async () => {
    process.env.METRICS_ENABLED = "true";
    try {
      const lib = await import("../../src/lib/metrics/index.js");
      const registry = await import("../../src/lib/metrics/registry.js");
      lib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m" }).finish({ status: 200 }); // not counted: loading
      await vi.waitFor(() => expect(registry.isMetricsReady()).toBe(true));
      lib.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m" }).finish({ status: 200 });
      const { body } = await lib.renderMetrics();
      expect(body).toMatch(/ninerouter_requests_total\{[^}]*provider="p"[^}]*\} 1\b/);
    } finally {
      delete process.env.METRICS_ENABLED;
    }
  });
});

describe("combo fallback counter", () => {
  const run = async (statuses) => {
    const onFallback = vi.fn();
    const answers = statuses.map((s) => Response.json({ error: { message: "x" } }, { status: s }));
    const dispatch = vi.fn(async () => answers.shift());
    await handleComboChat({
      body: { messages: [] }, models: statuses.map((_, i) => `p${i}/m`), handleSingleModel: dispatch,
      log: { info: vi.fn(), warn: vi.fn() }, comboName: "c", comboStrategy: "fallback", onFallback,
    });
    return onFallback.mock.calls.length;
  };

  it("two failing members: one fallback (to the second), none after the last", async () => {
    expect(await run([502, 502])).toBe(1);
  });
  it("three failing members: two fallbacks", async () => {
    expect(await run([502, 500, 502])).toBe(2);
  });
});
