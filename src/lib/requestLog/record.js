// Turns what the engine hands over (a "request detail") into a log record: redacted,
// size-limited, with the metadata columns derived. Pure, no I/O.
import { redactDeep, redactHeaders } from "open-sse/utils/redact.js";
import { canonicalizeUsage } from "open-sse/utils/usageTracking.js";

const BODY_FIELDS = ["request", "providerRequest", "providerResponse", "response"];

function intOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function str(v, max = 500) {
  if (v === undefined || v === null || v === "") return null;
  return String(v).slice(0, max);
}

/** Replaces a body that is too large by a marker that keeps the head. */
export function limitBody(value, maxBytes, previewChars = 200) {
  if (value === undefined || value === null) return value ?? null;
  let text;
  try { text = JSON.stringify(value); } catch { return { _unserializable: true }; }
  if (text === undefined || Buffer.byteLength(text) <= maxBytes) return value;
  return { _truncated: true, _originalSize: text.length, _preview: text.slice(0, Math.min(previewChars, maxBytes)) };
}

export function tokenColumns(tokens) {
  const u = canonicalizeUsage(tokens) || {};
  return {
    inputTokens: intOrNull(u.prompt_tokens) ?? 0,
    outputTokens: intOrNull(u.completion_tokens) ?? 0,
    cachedTokens: intOrNull(u.cached_tokens) ?? 0,
    cacheCreationTokens: intOrNull(u.cache_creation_input_tokens) ?? 0,
    reasoningTokens: intOrNull(u.reasoning_tokens) ?? 0,
    canonical: u,
  };
}

/**
 * @param detail  object saved by the chat handlers (see buildRequestDetail)
 * @param opts    { key: {id,name,ownerUserId,teamId}|null, maxBodyBytes, previewChars, scrub }
 * @returns { meta, bodies, columns }
 *   meta     - JSON stored in requestDetails.data (no bodies when they go elsewhere)
 *   bodies   - { request, providerRequest, providerResponse, response }, redacted
 *   columns  - values of the dedicated columns
 */
export function buildLogRecord(detail, { key = null, maxBodyBytes, previewChars = 200, scrub = true } = {}) {
  const d = detail || {};
  const tokens = tokenColumns(d.tokens);
  const status = d.status || null;
  const latency = d.latency || {};
  const httpStatus = intOrNull(d.httpStatus ?? d.response?.status) ?? (status === "success" ? 200 : null);

  const bodies = {};
  for (const f of BODY_FIELDS) {
    bodies[f] = limitBody(redactDeep(d[f], { scanStrings: scrub }), maxBodyBytes, previewChars);
  }

  // Client request headers (user agent, anthropic-beta, ...) with credentials removed.
  // The proxy's own peer/CLI tokens are access grants, not client data: dropped, not shown.
  if (d.requestHeaders) {
    const own = Object.fromEntries(Object.entries(d.requestHeaders).filter(([k]) => !/^x-9r-.*token$/i.test(k)));
    bodies.requestHeaders = redactHeaders(own);
  }

  const meta = {
    id: d.id,
    timestamp: d.timestamp,
    provider: d.provider || null,
    model: d.model || null,
    requestedModel: str(d.requestedModel),
    connectionId: d.connectionId || null,
    status,
    httpStatus,
    endpoint: str(d.endpoint),
    apiKeyId: key?.id || null,
    apiKeyName: str(key?.name, 200),
    ownerUserId: key?.ownerUserId ? String(key.ownerUserId) : null,
    teamId: key?.teamId ? String(key.teamId) : null,
    clientIp: str(d.clientIp, 100),
    userAgent: str(d.userAgent, 300),
    latency: { ttft: intOrNull(latency.ttft) ?? 0, total: intOrNull(latency.total) ?? 0 },
    tokens: tokens.canonical,
    finishReason: str(d.finishReason ?? d.response?.finish_reason, 100),
    pxpipe: d.pxpipe || undefined,
    interim: d.interim ? true : undefined,
  };

  const columns = {
    id: meta.id,
    timestamp: meta.timestamp,
    provider: meta.provider,
    model: meta.model,
    connectionId: meta.connectionId,
    status,
    apiKeyId: meta.apiKeyId,
    apiKeyName: meta.apiKeyName,
    ownerUserId: meta.ownerUserId,
    teamId: meta.teamId,
    requestedModel: meta.requestedModel,
    endpoint: meta.endpoint,
    httpStatus,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cachedTokens: tokens.cachedTokens,
    cacheCreationTokens: tokens.cacheCreationTokens,
    reasoningTokens: tokens.reasoningTokens,
    latencyMs: meta.latency.total,
    ttftMs: meta.latency.ttft,
    clientIp: meta.clientIp,
    userAgent: meta.userAgent,
  };
  return { meta, bodies, columns };
}
