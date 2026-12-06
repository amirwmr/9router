import { describe, it, expect } from "vitest";
import { trimTrailingSlashes, parseDays } from "../../src/lib/util/text.js";

describe("text helpers", () => {
  it("trimTrailingSlashes removes only trailing slashes, in linear time", () => {
    expect(trimTrailingSlashes("https://x.example///")).toBe("https://x.example");
    expect(trimTrailingSlashes("/a/b")).toBe("/a/b");
    expect(trimTrailingSlashes("////")).toBe("");
    expect(trimTrailingSlashes(null)).toBe("");
    const long = `${"a/".repeat(50_000)}/////`;
    const t0 = Date.now();
    expect(trimTrailingSlashes(long).endsWith("a")).toBe(true);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("parseDays keeps the number of days within bounds", () => {
    expect(parseDays(null)).toBe(30);
    expect(parseDays("7")).toBe(7);
    expect(parseDays("abc")).toBe(30);
    expect(parseDays("-5")).toBe(0);
    expect(parseDays("9999")).toBe(365);
    expect(parseDays("10", { max: 5 })).toBe(5);
  });
});
