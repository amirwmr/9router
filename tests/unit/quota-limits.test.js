import { describe, it, expect } from "vitest";
import {
  validateLimitsInput, chargedTokens, periodKeys, resetsAt, crossedThreshold, limitsFromRow, hasAnyLimit,
} from "../../src/lib/quota/limits.js";
import { quotaErrorResponse } from "../../src/lib/quota/responses.js";

describe("limits input", () => {
  it("accepts whole numbers, null and empty (= unlimited), refuses the rest", () => {
    expect(validateLimitsInput({ dailyTokens: "1000", monthlyTokens: null, rpm: "" })).toEqual({ ok: true, value: { dailyTokens: 1000, monthlyTokens: null, rpm: null } });
    for (const bad of [0, -5, 1.5, "abc", 1e16]) expect(validateLimitsInput({ dailyTokens: bad }).ok).toBe(false);
    expect(validateLimitsInput("x").ok).toBe(false);
  });
  it("keeps expiry only for keys and validates the date", () => {
    expect(validateLimitsInput({ expiresAt: "2027-01-01T00:00:00Z" }).value).toEqual({});
    expect(validateLimitsInput({ expiresAt: "2027-01-01T00:00:00Z" }, { withExpiry: true }).value.expiresAt).toBe("2027-01-01T00:00:00.000Z");
    expect(validateLimitsInput({ expiresAt: "nope" }, { withExpiry: true }).ok).toBe(false);
    expect(validateLimitsInput({ expiresAt: "" }, { withExpiry: true }).value.expiresAt).toBeNull();
  });
  it("reads limits from a row", () => {
    const l = limitsFromRow({ limitDaily: 5, limitMonthly: null, limitRpm: "3", expiresAt: "x" }, { withExpiry: true });
    expect(l).toEqual({ dailyTokens: 5, monthlyTokens: null, totalTokens: null, rpm: 3, maxConcurrent: null, expiresAt: "x" });
    expect(hasAnyLimit(l)).toBe(true);
    expect(hasAnyLimit(limitsFromRow({}))).toBe(false);
  });
});

describe("what a request is charged", () => {
  it("Claude shape (input excludes cache): input + output + cache creation; cache reads shown, not charged", () => {
    const u = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 30, cache_read_input_tokens: 1000 };
    expect(chargedTokens(u)).toEqual({ charged: 180, cacheRead: 1000 });
    expect(chargedTokens(u, { chargeCacheRead: true })).toEqual({ charged: 1180, cacheRead: 1000 });
  });
  it("canonical shape (prompt includes cache) gives the same answer", () => {
    const u = { prompt_tokens: 1130, completion_tokens: 50, cached_tokens: 1000, cache_creation_input_tokens: 30 };
    expect(chargedTokens(u)).toEqual({ charged: 180, cacheRead: 1000 });
  });
  it("OpenAI shape and missing usage", () => {
    expect(chargedTokens({ prompt_tokens: 200, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 150 } })).toEqual({ charged: 60, cacheRead: 150 });
    expect(chargedTokens(null)).toEqual({ charged: 0, cacheRead: 0 });
    expect(chargedTokens({})).toEqual({ charged: 0, cacheRead: 0 });
  });
});

describe("periods and thresholds", () => {
  const now = new Date("2026-12-31T23:59:30Z");
  it("UTC day, month and minute keys; resets", () => {
    expect(periodKeys(now)).toEqual({ day: "d:2026-12-31", month: "m:2026-12", total: "t", minute: "r:2026-12-31T23:59" });
    expect(resetsAt("dailyTokens", now).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(resetsAt("monthlyTokens", now).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(resetsAt("rpm", now).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(resetsAt("totalTokens", now)).toBeNull();
  });
  it("reports the threshold a counter just crossed", () => {
    expect(crossedThreshold(700, 810, 1000)).toBe(80);
    expect(crossedThreshold(810, 900, 1000)).toBeNull();
    expect(crossedThreshold(950, 1000, 1000)).toBe(100);
    expect(crossedThreshold(100, 1500, 1000)).toBe(100);
    expect(crossedThreshold(1000, 1100, 1000)).toBeNull();
    expect(crossedThreshold(0, 5, null)).toBeNull();
  });
});

describe("the refusal, in the caller's API shape", () => {
  const gate = { status: 429, kind: "tokens", limitKey: "dailyTokens", scope: "key", retryAfter: 3600, resetAt: "2026-12-07T00:00:00.000Z", message: 'API key "x" reached its daily token limit (10 of 10 tokens used). It resets at 2026-12-07T00:00:00.000Z.' };
  const call = async (path, g = gate) => {
    const res = quotaErrorResponse(new Request(`http://gw${path}`), g);
    return { res, body: await res.json() };
  };
  it("Anthropic for /v1/messages", async () => {
    const { res, body } = await call("/v1/messages");
    expect(res.status).toBe(429);
    expect(body).toEqual({ type: "error", error: { type: "rate_limit_error", message: gate.message } });
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("x-gateway-limit")).toBe("dailyTokens");
    expect(res.headers.get("x-gateway-limit-reset")).toBe(gate.resetAt);
  });
  it("OpenAI for chat completions and everything else", async () => {
    const { body } = await call("/v1/chat/completions");
    expect(body.error).toMatchObject({ type: "insufficient_quota", code: "insufficient_quota", message: gate.message });
    const rate = await call("/v1/responses", { ...gate, kind: "rate", limitKey: "rpm" });
    expect(rate.body.error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
  });
  it("Gemini for /v1beta, and an expired key is an authentication error", async () => {
    const { body } = await call("/v1beta/models/x:generateContent");
    expect(body.error).toMatchObject({ code: 429, status: "RESOURCE_EXHAUSTED" });
    const exp = await call("/v1/messages", { status: 401, kind: "expired", message: "expired", retryAfter: null });
    expect(exp.res.status).toBe(401);
    expect(exp.body.error.type).toBe("authentication_error");
    expect(exp.res.headers.get("retry-after")).toBeNull();
  });
});
