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

  const room = (cur) => maxChars - cur.length;
  const addText = (s) => {
    if (typeof s !== "string" || !s) return;
    const r = room(text);
    if (r <= 0) { truncated = true; return; }
    text += s.length > r ? (truncated = true, s.slice(0, r)) : s;
  };
  const addThinking = (s) => {
    if (typeof s !== "string" || !s) return;
    const r = room(thinking);
    if (r <= 0) { truncated = true; return; }
    thinking += s.length > r ? (truncated = true, s.slice(0, r)) : s;
  };
  const call = (key) => {
    let c = calls.get(key);
    if (!c) { c = { id: null, name: null, args: "" }; calls.set(key, c); order.push(key); }
    return c;
  };
  const addArgs = (c, s) => {
    if (typeof s !== "string" || !s) return;
    const r = maxChars - c.args.length;
    if (r <= 0) { truncated = true; return; }
    c.args += s.length > r ? (truncated = true, s.slice(0, r)) : s;
  };

  function feed(chunk, eventName = null) {
    try {
      if (!chunk || typeof chunk !== "object") return;
      const type = chunk.type || eventName;

      // OpenAI Chat Completions
      const choice = chunk.choices?.[0];
      if (choice) {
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

      // Claude
      if (type === "content_block_start" && chunk.content_block) {
        const b = chunk.content_block;
        if (b.type === "tool_use" || b.type === "server_tool_use") {
          const key = `cl:${chunk.index}`;
          const c = call(key);
          claudeBlocks.set(chunk.index, key);
          c.id = b.id || c.id;
          c.name = b.name || c.name;
          if (b.input && typeof b.input === "object" && Object.keys(b.input).length) c.args = JSON.stringify(b.input);
        }
      } else if (type === "content_block_delta" && chunk.delta) {
        const dl = chunk.delta;
        if (dl.type === "text_delta") addText(dl.text);
        else if (dl.type === "thinking_delta") addThinking(dl.thinking);
        else if (dl.type === "input_json_delta") {
          const key = claudeBlocks.get(chunk.index);
          if (key) addArgs(calls.get(key), dl.partial_json);
        }
      } else if (type === "message_delta" && chunk.delta?.stop_reason) {
        finishReason = chunk.delta.stop_reason;
      }

      // OpenAI Responses
      if (type === "response.output_text.delta") addText(chunk.delta);
      else if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") addThinking(chunk.delta);
      else if (type === "response.output_item.added" && chunk.item?.type === "function_call") {
        const key = `rs:${chunk.item.id || chunk.output_index}`;
        const c = call(key);
        responsesItems.set(chunk.item.id ?? chunk.output_index, key);
        c.id = chunk.item.call_id || chunk.item.id || c.id;
        c.name = chunk.item.name || c.name;
        if (chunk.item.arguments) c.args = chunk.item.arguments;
      } else if (type === "response.function_call_arguments.delta") {
        const key = responsesItems.get(chunk.item_id) ?? responsesItems.get(chunk.output_index);
        if (key) addArgs(calls.get(key), chunk.delta);
      } else if (type === "response.function_call_arguments.done") {
        const key = responsesItems.get(chunk.item_id) ?? responsesItems.get(chunk.output_index);
        if (key && typeof chunk.arguments === "string") calls.get(key).args = chunk.arguments;
      } else if ((type === "response.completed" || type === "response.incomplete") && chunk.response) {
        finishReason = chunk.response.incomplete_details?.reason || chunk.response.status || finishReason;
      }

      // Gemini
      const parts = chunk.candidates?.[0]?.content?.parts || chunk.response?.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (p.functionCall) {
            const c = call(`gm:${order.length}`);
            c.name = p.functionCall.name;
            c.args = JSON.stringify(p.functionCall.args ?? {});
          }
        }
        const fr = chunk.candidates?.[0]?.finishReason || chunk.response?.candidates?.[0]?.finishReason;
        if (fr) finishReason = fr;
      }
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
