import { describe, it, expect } from "vitest";
import { eachSerial, mapSerial, untilDone } from "../../src/lib/db/helpers/serial.js";

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

describe("serial helpers", () => {
  it("eachSerial runs one call at a time, in order, and passes the index", async () => {
    const log = [];
    let running = 0;
    await eachSerial(["a", "b", "c"], async (item, i) => {
      running++;
      expect(running).toBe(1);
      await tick(3 - i);
      log.push(`${i}${item}`);
      running--;
    });
    expect(log).toEqual(["0a", "1b", "2c"]);
  });

  it("eachSerial stops at the first rejection", async () => {
    const seen = [];
    await expect(eachSerial([1, 2, 3], async (n) => { seen.push(n); if (n === 2) throw new Error("boom"); })).rejects.toThrow("boom");
    expect(seen).toEqual([1, 2]);
  });

  it("eachSerial and mapSerial accept an empty list and any iterable", async () => {
    await eachSerial([], () => { throw new Error("never"); });
    expect(await mapSerial(new Set([1, 2, 3]), async (n) => n * 2)).toEqual([2, 4, 6]);
  });

  it("untilDone stops at the first truthy result, or after the attempts", async () => {
    let calls = 0;
    expect(await untilDone(async () => ++calls === 3 ? "ok" : null, 10)).toBe("ok");
    expect(calls).toBe(3);
    calls = 0;
    expect(await untilDone(async () => { calls++; return false; }, 4)).toBe(false);
    expect(calls).toBe(4);
  });
});
