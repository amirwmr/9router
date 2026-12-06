import { describe, it, expect } from "vitest";
import { runPool, yieldToEventLoop } from "../../src/lib/requestLog/pool.js";
import { getS3Config } from "../../src/lib/requestLog/config.js";

describe("runPool", () => {
  it("processes every item once with at most `limit` running at a time", async () => {
    let running = 0;
    let peak = 0;
    const seen = [];
    await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 2));
      seen.push(n);
      running--;
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBe(3);
  });

  it("accepts an empty list and rejects with the first failure", async () => {
    await runPool([], 4, () => { throw new Error("never"); });
    await expect(runPool([1, 2], 2, async (n) => { if (n === 2) throw new Error("boom"); })).rejects.toThrow("boom");
  });

  it("yieldToEventLoop lets a pending timer run first", async () => {
    let fired = false;
    setImmediate(() => { fired = true; });
    await yieldToEventLoop();
    expect(fired).toBe(true);
  });
});

describe("S3 prefix from the environment", () => {
  it("is trimmed of leading and trailing slashes without a backtracking regex", () => {
    const saved = process.env.REQUEST_LOG_S3_PREFIX;
    try {
      process.env.REQUEST_LOG_S3_PREFIX = "//logs/app//";
      expect(getS3Config().prefix).toBe("logs/app");
      process.env.REQUEST_LOG_S3_PREFIX = "///";
      expect(getS3Config().prefix).toBe("");
      process.env.REQUEST_LOG_S3_PREFIX = "x".repeat(100_000) + "/".repeat(50_000);
      const t0 = Date.now();
      expect(getS3Config().prefix.length).toBe(100_000);
      expect(Date.now() - t0).toBeLessThan(200);
    } finally {
      if (saved === undefined) delete process.env.REQUEST_LOG_S3_PREFIX; else process.env.REQUEST_LOG_S3_PREFIX = saved;
    }
  });
});
