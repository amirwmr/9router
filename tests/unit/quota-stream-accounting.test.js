// Stream accounting at the edges: a stream that ends before its terminal event is still
// charged (estimated), and a lease taken for the first scope is given back when the second
// scope's lease fails with an error.
import { describe, it, expect, vi } from "vitest";

const repo = vi.hoisted(() => ({
  acquireLease: vi.fn(),
  releaseLease: vi.fn(async () => {}),
}));
vi.mock("@/lib/db/repos/quotaRepo.js", () => ({
  getTokenCounters: vi.fn(async () => ({ day: { tokens: 0 }, month: { tokens: 0 }, total: { tokens: 0 } })),
  admitRequest: vi.fn(async () => ({ ok: true })),
  acquireLease: (...a) => repo.acquireLease(...a),
  releaseLease: (...a) => repo.releaseLease(...a),
  addUsage: vi.fn(async () => []),
}));
vi.mock("@/lib/db/repos/teamsRepo.js", () => ({
  getTeamById: async () => ({ id: "t1", name: "T", limits: { maxConcurrent: 1 } }),
}));

const { enforceQuotas } = await import("@/lib/quota/enforce.js");
const { createPassthroughStreamWithLogger } = await import("open-sse/utils/stream.js");
const { createStreamController, pipeWithDisconnect } = await import("open-sse/utils/streamHandler.js");

describe("leases", () => {
  it("a failure on the second scope releases the lease of the first", async () => {
    repo.acquireLease.mockReset();
    repo.releaseLease.mockClear();
    repo.acquireLease.mockResolvedValueOnce({ ok: true, leaseId: "L1" }).mockRejectedValueOnce(new Error("db down"));
    const ctx = { key: { id: "k1", name: "k", teamId: "t1", limits: { maxConcurrent: 2 } } };
    await expect(enforceQuotas(ctx)).rejects.toThrow("db down");
    expect(repo.releaseLease).toHaveBeenCalledWith("L1");
  });
});

describe("a stream the client abandons", () => {
  const sse = (text) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);

  async function abandon({ firstChunk }) {
    const done = vi.fn();
    const body = { model: "m", messages: [{ role: "user", content: "a long question ".repeat(50) }] };
    const transform = createPassthroughStreamWithLogger("openai", null, "m", "conn", body, done, "sk-key");
    let upstream;
    const providerResponse = new Response(new ReadableStream({
      start(c) { upstream = c; if (firstChunk) c.enqueue(sse("partial answer")); },
    }));
    const controller = createStreamController({ provider: "openai", model: "m" });
    const out = pipeWithDisconnect(providerResponse, transform, controller);
    const reader = out.getReader();
    if (firstChunk) await reader.read();
    await reader.cancel("client closed");
    await new Promise((r) => setTimeout(r, 20));
    try { upstream.close(); } catch { /* already cancelled */ }
    return done;
  }

  it("is charged an estimate when some text had arrived", async () => {
    const done = await abandon({ firstChunk: true });
    expect(done).toHaveBeenCalledTimes(1);
    const usage = done.mock.calls[0][1];
    expect((usage.prompt_tokens ?? usage.input_tokens) > 0).toBe(true);
    expect(usage.estimated).toBe(true);
  });

  it("is charged for the request even when it closed before any text", async () => {
    const done = await abandon({ firstChunk: false });
    expect(done).toHaveBeenCalledTimes(1);
    const usage = done.mock.calls[0][1];
    expect((usage.prompt_tokens ?? usage.input_tokens) > 0).toBe(true);
  });
});
