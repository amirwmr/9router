import { timingSafeEqual } from "node:crypto";

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// The token of an `Authorization: Bearer <token>` header, or null. Scanned, not matched with a regex.
function bearerToken(header) {
  const text = header.trim();
  const space = text.search(/\s/);
  if (space < 1 || text.slice(0, space).toLowerCase() !== "bearer") return null;
  return text.slice(space).trim() || null;
}

/**
 * Decide whether a scrape request may read /api/metrics.
 * - METRICS_TOKEN set: require `Authorization: Bearer <token>` from anywhere.
 * - no token: only loopback peers (isLocal) may scrape.
 * The dashboard cookie is never consulted.
 */
export function authorizeMetrics({ headers, isLocal, env = process.env }) {
  const token = env.METRICS_TOKEN;
  if (!token) return isLocal ? { ok: true } : { ok: false, status: 401, reason: "METRICS_TOKEN is not set; only local requests may scrape" };
  const h = headers.get("authorization") || "";
  const presented = bearerToken(h);
  if (presented && safeEqual(presented, token)) return { ok: true };
  return { ok: false, status: 401, reason: "Invalid or missing bearer token" };
}
