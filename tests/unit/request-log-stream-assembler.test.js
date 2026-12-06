import { describe, it, expect } from "vitest";
import { createStreamAssembler } from "open-sse/utils/streamAssembler.js";

describe("stream assembler", () => {
  it("assembles OpenAI chat text and fragmented tool calls", () => {
    const a = createStreamAssembler();
    a.feed({ choices: [{ delta: { content: "Hel" } }] });
    a.feed({ choices: [{ delta: { content: "lo" } }] });
    a.feed({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "get_weather", arguments: "{\"ci" } }] } }] });
    a.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "ty\":\"Rome\"}" } }] } }] });
    a.feed({ choices: [{ delta: { tool_calls: [{ index: 1, id: "call_2", function: { name: "b", arguments: "{}" } }] }, finish_reason: "tool_calls" }] });
    const r = a.result();
    expect(r.content).toBe("Hello");
    expect(r.finishReason).toBe("tool_calls");
    expect(r.toolCalls).toEqual([
      { id: "call_1", name: "get_weather", input: { city: "Rome" } },
      { id: "call_2", name: "b", input: {} },
    ]);
  });

  it("assembles Claude text, thinking and tool_use input_json_delta", () => {
    const a = createStreamAssembler();
    a.feed({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } });
    a.feed({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok " } });
    a.feed({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_1", name: "run", input: {} } });
    a.feed({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"cmd\":" } });
    a.feed({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "\"ls\"}" } });
    a.feed({ type: "message_delta", delta: { stop_reason: "tool_use" } });
    const r = a.result();
    expect(r.thinking).toBe("hmm");
    expect(r.content).toBe("ok ");
    expect(r.toolCalls).toEqual([{ id: "tu_1", name: "run", input: { cmd: "ls" } }]);
    expect(r.finishReason).toBe("tool_use");
  });

  it("assembles OpenAI Responses events", () => {
    const a = createStreamAssembler();
    a.feed({ type: "response.output_text.delta", delta: "hi" });
    a.feed({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "c1", name: "f", arguments: "" } });
    a.feed({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{\"a\":1}" });
    a.feed({ type: "response.completed", response: { status: "completed" } });
    const r = a.result();
    expect(r.content).toBe("hi");
    expect(r.toolCalls).toEqual([{ id: "c1", name: "f", input: { a: 1 } }]);
    expect(r.finishReason).toBe("completed");
  });

  it("reads Gemini function calls and ignores junk", () => {
    const a = createStreamAssembler();
    a.feed(null); a.feed("x"); a.feed({ weird: true });
    a.feed({ candidates: [{ content: { parts: [{ functionCall: { name: "g", args: { q: 1 } } }] }, finishReason: "STOP" }] });
    expect(a.result().toolCalls).toEqual([{ id: null, name: "g", input: { q: 1 } }]);
  });

  it("bounds memory and flags truncation", () => {
    const a = createStreamAssembler({ maxChars: 10 });
    a.feed({ choices: [{ delta: { content: "0123456789ABCDEF" } }] });
    a.feed({ choices: [{ delta: { content: "more" } }] });
    const r = a.result();
    expect(r.content).toBe("0123456789");
    expect(r.truncated).toBe(true);
  });
});

describe("onStreamComplete receives the assembled stream", () => {
  async function run(factory, events) {
    const enc = new TextEncoder();
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    const input = new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close(); } });
    let done;
    const complete = new Promise((r) => { done = r; });
    const out = input.pipeThrough(factory((content, usage) => done({ content, usage })));
    const reader = out.getReader();
    while (!(await reader.read()).done);
    return complete;
  }

  it("passthrough keeps text and tool calls of an OpenAI stream", async () => {
    const { createPassthroughStreamWithLogger } = await import("open-sse/utils/stream.js");
    const r = await run(
      (cb) => createPassthroughStreamWithLogger("openai", null, "gpt-x", null, { messages: [] }, cb),
      [
        { id: "1", choices: [{ index: 0, delta: { content: "Sure." } }] },
        { id: "1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "ls", arguments: "{\"p\":\".\"}" } }] } }] },
        { id: "1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } },
      ],
    );
    expect(r.content.content).toBe("Sure.");
    expect(r.content.toolCalls).toEqual([{ id: "c1", name: "ls", input: { p: "." } }]);
    expect(r.content.finishReason).toBe("tool_calls");
  });
});
