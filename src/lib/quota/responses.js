// The refusal, in the shape the caller's client understands.
//   /v1/messages (Anthropic)        {"type":"error","error":{"type":"rate_limit_error","message":...}}
//   /v1beta (Gemini)                {"error":{"code":429,"message":...,"status":"RESOURCE_EXHAUSTED"}}
//   everything else (OpenAI shape)  {"error":{"message":...,"type":...,"param":null,"code":...}}
// plus Retry-After and X-Gateway-Limit headers saying which limit and when it resets.

function flavour(pathname) {
  if (/\/v1\/messages(\/|$)/.test(pathname)) return "anthropic";
  if (/\/v1beta(\/|$)/.test(pathname)) return "gemini";
  return "openai";
}

// What the refusal says in each client's own dialect. `expired` is a key problem (401); a spent
// token budget is "insufficient quota", anything else a rate limit.
function errorKinds(gate) {
  if (gate.kind === "expired") return { type: "invalid_request_error", code: "invalid_api_key", anthropic: "authentication_error", status: "UNAUTHENTICATED" };
  if (gate.kind === "tokens") return { type: "insufficient_quota", code: "insufficient_quota", anthropic: "rate_limit_error", status: "RESOURCE_EXHAUSTED" };
  return { type: "rate_limit_error", code: "rate_limit_exceeded", anthropic: "rate_limit_error", status: "RESOURCE_EXHAUSTED" };
}

function errorBody(kind, gate) {
  const k = errorKinds(gate);
  if (kind === "anthropic") return { type: "error", error: { type: k.anthropic, message: gate.message } };
  if (kind === "gemini") return { error: { code: gate.status, message: gate.message, status: k.status } };
  return { error: { message: gate.message, type: k.type, param: null, code: k.code } };
}

export function quotaErrorResponse(request, gate) {
  let pathname = "";
  try { pathname = new URL(request.url).pathname; } catch { /* keep "" */ }
  const body = errorBody(flavour(pathname), gate);

  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  };
  if (gate.retryAfter != null) headers["Retry-After"] = String(gate.retryAfter);
  if (gate.limitKey) headers["X-Gateway-Limit"] = gate.limitKey;
  if (gate.scope) headers["X-Gateway-Limit-Scope"] = gate.scope;
  if (gate.resetAt) headers["X-Gateway-Limit-Reset"] = gate.resetAt;
  return new Response(JSON.stringify(body), { status: gate.status, headers });
}
