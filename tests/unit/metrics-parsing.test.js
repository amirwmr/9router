import { describe, it, expect } from "vitest";
import { authorizeMetrics } from "../../src/lib/metrics/auth.js";
import { normalizeModel, normalizeEndpoint } from "../../src/lib/metrics/index.js";

describe("metrics parsing without regex backtracking", () => {
  const auth = (header) => authorizeMetrics({ headers: new Headers(header ? { authorization: header } : {}), isLocal: false, env: { METRICS_TOKEN: "s3cret" } });

  it("accepts a bearer token in any case and spacing, and nothing else", () => {
    expect(auth("Bearer s3cret").ok).toBe(true);
    expect(auth("bearer    s3cret  ").ok).toBe(true);
    expect(auth("BEARER\ts3cret").ok).toBe(true);
    expect(auth("Bearer wrong").ok).toBe(false);
    expect(auth("Basic s3cret").ok).toBe(false);
    expect(auth("Bearer").ok).toBe(false);
    expect(auth("s3cret").ok).toBe(false);
    expect(auth("").ok).toBe(false);
  });

  it("a very long header is cheap to refuse", () => {
    const t0 = Date.now();
    expect(auth(`Bearer ${" ".repeat(100_000)}x`).ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("strips one trailing context marker from a model name, only when it is well formed", () => {
    expect(normalizeModel("Claude-Sonnet-4[1m]")).toBe("claude-sonnet-4");
    expect(normalizeModel("a[b]c]")).toBe("a[b]c]");
    expect(normalizeModel("a[b")).toBe("a[b");
    expect(normalizeModel("[x]")).toBe("unknown");
    expect(normalizeModel("")).toBe("unknown");
  });

  it("maps paths to the closed endpoint set", () => {
    expect(normalizeEndpoint("/v1/messages")).toBe("messages");
    expect(normalizeEndpoint("/nope")).toBe("other");
    expect(normalizeEndpoint(null)).toBe("other");
  });
});
