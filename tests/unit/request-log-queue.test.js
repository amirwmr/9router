import { describe, it, expect, vi } from "vitest";
import { createLogQueue } from "@/lib/requestLog/queue.js";

describe("request log queue", () => {
  it("drops and counts when full, never throws", async () => {
    const seen = [];
    const events = [];
    const q = createLogQueue({ maxItems: 3, batchSize: 100, flushIntervalMs: 60000, process: async (b) => { seen.push(...b); }, onEvent: (e) => events.push(e) });
    expect(q.enqueue("a", 1)).toBe("queued");
    q.enqueue("b", 2); q.enqueue("c", 3);
    expect(q.enqueue("d", 4)).toBe("dropped");
    expect(q.enqueue("e", 5)).toBe("dropped");
    expect(q.stats()).toMatchObject({ dropped: 2, depth: 3 });
    expect(events.filter((e) => e === "dropped").length).toBe(2);
    await q.flush();
    expect(seen).toEqual([1, 2, 3]);
    expect(q.depth()).toBe(0);
  });

  it("replaces a waiting item with the same id instead of queueing twice", async () => {
    const seen = [];
    const q = createLogQueue({ maxItems: 2, batchSize: 100, flushIntervalMs: 60000, process: async (b) => { seen.push(...b); } });
    q.enqueue("s1", "started");
    q.enqueue("s2", "x");
    expect(q.enqueue("s1", "finished")).toBe("replaced"); // full, but a replacement is not a new item
    await q.flush();
    expect(seen).toEqual(["finished", "x"]);
  });

  it("keeps accepting while a slow writer works and counts failures", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let calls = 0;
    const q = createLogQueue({ maxItems: 10, batchSize: 2, flushIntervalMs: 60000, process: async () => { calls++; if (calls === 1) { await gate; throw new Error("db down"); } } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    q.enqueue("1", 1); q.enqueue("2", 2); // triggers a flush that blocks
    await Promise.resolve();
    expect(q.enqueue("3", 3)).toBe("queued"); // enqueue is synchronous and unaffected
    release();
    await q.flush();
    expect(q.stats()).toMatchObject({ failed: 2, written: 1, depth: 0 });
    err.mockRestore();
  });

  it("flushes by timer", async () => {
    vi.useFakeTimers();
    const seen = [];
    const q = createLogQueue({ maxItems: 10, batchSize: 100, flushIntervalMs: 50, process: async (b) => { seen.push(...b); } });
    q.enqueue("a", 1);
    await vi.advanceTimersByTimeAsync(60);
    expect(seen).toEqual([1]);
    vi.useRealTimers();
  });
});
