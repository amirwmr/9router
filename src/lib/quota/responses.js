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

export function quotaErrorResponse(request, gate) {
  let pathname = "";
  try { pathname = new URL(request.url).pathname; } catch { /* keep "" */ }
  const kind = flavour(pathname);
  const expired = gate.kind === "expired";
  const budget = gate.kind === "tokens";

  let body;
  if (kind === "anthropic") {
    body = { type: "error", error: { type: expired ? "authentication_error" : "rate_limit_error", message: gate.message } };
  } else if (kind === "gemini") {
    body = { error: { code: gate.status, message: gate.message, status: expired ? "UNAUTHENTICATED" : "RESOURCE_EXHAUSTED" } };
  } else {
    body = {
      error: {
        message: gate.message,
        type: expired ? "invalid_request_error" : budget ? "insufficient_quota" : "rate_limit_error",
        param: null,
        code: expired ? "invalid_api_key" : budget ? "insufficient_quota" : "rate_limit_exceeded",
      },
    };
  }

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
