// Collects the final assistant output of a streamed response (text, thinking, tool
// calls, finish reason) from parsed SSE chunks, so a request log keeps the assembled
// answer instead of every delta. Understands OpenAI Chat, Claude, OpenAI Responses
// and Gemini chunks; unknown chunks are ignored. Never throws.

const DEFAULT_MAX_CHARS = 1_000_000; // per field; memory bound for very long streams

export function createStreamAssembler({ maxChars = DEFAULT_MAX_CHARS } = {}) {
  let text = "";
  let thinking = "";
  let finishReason = null;
  let truncated = false;
  const calls = new Map(); // key -> { id, name, args }
  const order = [];
  const claudeBlocks = new Map(); // content block index -> call key
  const responsesItems = new Map(); // item id / output index -> call key

  // `current` with `s` appended, cut at maxChars (and remembering that it was).
  const appended = (current, s) => {
    if (typeof s !== "string" || !s) return current;
    const room = maxChars - current.length;
    if (room <= 0) { truncated = true; return current; }
    if (s.length <= room) return current + s;
    truncated = true;
    return current + s.slice(0, room);
  };
  const addText = (s) => { text = appended(text, s); };
  const addThinking = (s) => { thinking = appended(thinking, s); };
  const addArgs = (c, s) => { c.args = appended(c.args, s); };
  const call = (key) => {
    let c = calls.get(key);
    if (!c) { c = { id: null, name: null, args: "" }; calls.set(key, c); order.push(key); }
    return c;
  };

  // OpenAI Chat Completions
  function feedOpenAiChat(chunk) {
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const d = choice.delta || {};
    addText(typeof d.content === "string" ? d.content : "");
    addThinking(d.reasoning_content);
    for (const tc of d.tool_calls || []) {
      const c = call(`oa:${tc.index ?? 0}`);
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name = tc.function.name;
      addArgs(c, tc.function?.arguments);
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  function startClaudeToolUse(chunk) {
    const b = chunk.content_block;
    if (b?.type !== "tool_use" && b?.type !== "server_tool_use") return;
    const key = `cl:${chunk.index}`;
    const c = call(key);
    claudeBlocks.set(chunk.index, key);
    c.id = b.id || c.id;
    c.name = b.name || c.name;
    if (b.input && typeof b.input === "object" && Object.keys(b.input).length) c.args = JSON.stringify(b.input);
  }

  function claudeDelta(chunk) {
    const dl = chunk.delta;
    if (dl.type === "text_delta") addText(dl.text);
    else if (dl.type === "thinking_delta") addThinking(dl.thinking);
    else if (dl.type === "input_json_delta") {
      const key = claudeBlocks.get(chunk.index);
      if (key) addArgs(calls.get(key), dl.partial_json);
    }
  }

  // Claude
  function feedClaude(chunk, type) {
    if (type === "content_block_start" && chunk.content_block) startClaudeToolUse(chunk);
    else if (type === "content_block_delta" && chunk.delta) claudeDelta(chunk);
    else if (type === "message_delta" && chunk.delta?.stop_reason) finishReason = chunk.delta.stop_reason;
  }

  const responsesCallKey = (chunk) => responsesItems.get(chunk.item_id) ?? responsesItems.get(chunk.output_index);

  function startResponsesCall(chunk) {
    const key = `rs:${chunk.item.id || chunk.output_index}`;
    const c = call(key);
    responsesItems.set(chunk.item.id ?? chunk.output_index, key);
    c.id = chunk.item.call_id || chunk.item.id || c.id;
    c.name = chunk.item.name || c.name;
    if (chunk.item.arguments) c.args = chunk.item.arguments;
  }

  // OpenAI Responses: one handler per event type.
  const RESPONSES_EVENTS = {
    "response.output_text.delta": (chunk) => addText(chunk.delta),
    "response.reasoning_summary_text.delta": (chunk) => addThinking(chunk.delta),
    "response.reasoning_text.delta": (chunk) => addThinking(chunk.delta),
    "response.output_item.added": (chunk) => { if (chunk.item?.type === "function_call") startResponsesCall(chunk); },
    "response.function_call_arguments.delta": (chunk) => {
      const key = responsesCallKey(chunk);
      if (key) addArgs(calls.get(key), chunk.delta);
    },
    "response.function_call_arguments.done": (chunk) => {
      const key = responsesCallKey(chunk);
      if (key && typeof chunk.arguments === "string") calls.get(key).args = chunk.arguments;
    },
    "response.completed": (chunk) => { finishFromResponse(chunk.response); },
    "response.incomplete": (chunk) => { finishFromResponse(chunk.response); },
  };

  function finishFromResponse(response) {
    if (response) finishReason = response.incomplete_details?.reason || response.status || finishReason;
  }

  // Gemini
  function feedGemini(chunk) {
    const direct = chunk.candidates?.[0];
    const wrapped = chunk.response?.candidates?.[0];
    const parts = direct?.content?.parts || wrapped?.content?.parts;
    if (!Array.isArray(parts)) return;
    for (const p of parts.filter((x) => x.functionCall)) {
      const c = call(`gm:${order.length}`);
      c.name = p.functionCall.name;
      c.args = JSON.stringify(p.functionCall.args ?? {});
    }
    const fr = direct?.finishReason || wrapped?.finishReason;
    if (fr) finishReason = fr;
  }

  function feed(chunk, eventName = null) {
    try {
      if (!chunk || typeof chunk !== "object") return;
      const type = chunk.type || eventName;
      feedOpenAiChat(chunk);
      feedClaude(chunk, type);
      RESPONSES_EVENTS[type]?.(chunk);
      feedGemini(chunk);
    } catch {
      /* assembling is best effort, never break the stream */
    }
  }

  function result() {
    const toolCalls = order.map((k) => {
      const c = calls.get(k);
      let input = c.args;
      if (typeof input === "string" && input) {
        try { input = JSON.parse(input); } catch { /* keep the raw string */ }
      } else if (input === "") input = {};
      return { id: c.id, name: c.name, input };
    });
    return { content: text, thinking, toolCalls, finishReason, truncated };
  }

  return { feed, result };
}
