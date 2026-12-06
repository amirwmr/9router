import { describe, it, expect } from "vitest";
import { nameError, modelsError, parseTerms } from "../../src/lib/requests/terms.js";

describe("request terms", () => {
  it("checks the name and the model list", () => {
    expect(nameError("laptop")).toBeNull();
    expect(nameError("")).toMatch(/required/);
    expect(nameError("x".repeat(101))).toMatch(/required/);
    expect(modelsError(["a/b"])).toBeNull();
    expect(modelsError(Array.from({ length: 51 }, (_, i) => `m${i}`))).toMatch(/Too many/);
    expect(modelsError(["x".repeat(201)])).toMatch(/too long/);
  });

  it("parseTerms carries only what the body mentions", () => {
    expect(parseTerms({})).toEqual({ ok: true, terms: {} });
    expect(parseTerms({ limits: { rpm: 5 } })).toEqual({ ok: true, terms: { limits: { rpm: 5 } } });
    const both = parseTerms({ limits: { dailyTokens: "100" }, expiresAt: "2099-01-01" });
    expect(both.ok).toBe(true);
    expect(both.terms.limits).toEqual({ dailyTokens: 100 });
    expect(both.terms.expiresAt).toBe("2099-01-01T00:00:00.000Z");
    expect(parseTerms({ expiresAt: null })).toEqual({ ok: true, terms: { expiresAt: null } });
  });

  it("parseTerms refuses bad limits, bad dates, and a past expiry when asked", () => {
    expect(parseTerms({ limits: { rpm: 0 } }).ok).toBe(false);
    expect(parseTerms({ expiresAt: "not a date" }).ok).toBe(false);
    expect(parseTerms({ expiresAt: "2001-01-01" }).ok).toBe(true);
    const past = parseTerms({ expiresAt: "2001-01-01" }, { requireFuture: true });
    expect(past).toEqual({ ok: false, error: "The expiry date must be in the future" });
  });
});
