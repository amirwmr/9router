import { timingSafeEqual } from "node:crypto";

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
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
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m && safeEqual(m[1].trim(), token)) return { ok: true };
  return { ok: false, status: 401, reason: "Invalid or missing bearer token" };
}
