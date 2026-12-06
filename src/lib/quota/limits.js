// Pure helpers for key and team limits: shape, validation, token counting, periods.
import { canonicalizeUsage } from "../../../open-sse/utils/usageTracking.js";

export const LIMIT_COLUMNS = {
  dailyTokens: "limitDaily",
  monthlyTokens: "limitMonthly",
  totalTokens: "limitTotal",
  rpm: "limitRpm",
  maxConcurrent: "limitConcurrent",
};

export const LIMIT_LABELS = {
  dailyTokens: "daily token limit",
  monthlyTokens: "monthly token limit",
  totalTokens: "total token limit",
  rpm: "requests-per-minute limit",
  maxConcurrent: "concurrent streams limit",
};

const MAX_LIMIT = 1e15;

/** `{ dailyTokens, ..., expiresAt }` from a row; null = unlimited. */
export function limitsFromRow(row, { withExpiry = false } = {}) {
  const out = {};
  for (const [k, col] of Object.entries(LIMIT_COLUMNS)) {
    const v = row?.[col];
    out[k] = v === null || v === undefined || v === "" ? null : Number(v);
  }
  if (withExpiry) out.expiresAt = row?.expiresAt || null;
  return out;
}

// Only token budgets need counters after a request; rpm and concurrency are admitted
// before dispatch with their own counters and leases.
export function hasTokenLimit(limits) {
  return !!limits && (limits.dailyTokens != null || limits.monthlyTokens != null || limits.totalTokens != null);
}

export function hasAnyLimit(limits) {
  return !!limits && Object.keys(LIMIT_COLUMNS).some((k) => limits[k] != null);
}

/**
 * Validate admin input. Absent or null/"" = unlimited. Limits must be whole numbers
 * >= 1 (0 would be "blocked": disable the key instead).
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
export function validateLimitsInput(input, { withExpiry = false } = {}) {
  if (input == null || typeof input !== "object") return { ok: false, error: "limits must be an object" };
  const value = {};
  for (const k of Object.keys(LIMIT_COLUMNS).filter((name) => Object.hasOwn(input, name))) {
    const parsed = parseLimit(input[k]);
    if (parsed === undefined) return { ok: false, error: `${k} must be a whole number of at least 1, or empty for no limit` };
    value[k] = parsed;
  }
  if (withExpiry && Object.hasOwn(input, "expiresAt")) {
    const expires = parseExpiry(input.expiresAt);
    if (expires === undefined) return { ok: false, error: "expiresAt must be a date" };
    value.expiresAt = expires;
  }
  return { ok: true, value };
}

// A limit as stored: null (unlimited) or a whole number of at least 1; undefined when it is neither.
function parseLimit(raw) {
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_LIMIT ? n : undefined;
}

// An expiry as stored: null or an ISO time; undefined when it is not a date.
function parseExpiry(raw) {
  if (raw === null || raw === "") return null;
  const t = new Date(raw);
  return Number.isNaN(t.getTime()) ? undefined : t.toISOString();
}

/**
 * Tokens charged for one request, and the cache-read tokens shown beside them.
 * charged = input + output + cache creation; cache reads only when `chargeCacheRead`.
 * Works on the raw Claude shape (input excludes cache) and on the canonical one
 * (prompt includes cache) alike.
 */
export function chargedTokens(tokens, { chargeCacheRead = false } = {}) {
  const u = canonicalizeUsage(tokens || {});
  if (!u) return { charged: 0, cacheRead: 0 };
  const cacheRead = u.cached_tokens || 0;
  const prompt = u.prompt_tokens || 0;
  const completion = u.completion_tokens || 0;
  const charged = prompt - cacheRead + completion + (chargeCacheRead ? cacheRead : 0);
  return { charged: Math.max(0, charged), cacheRead };
}

// ---- periods (UTC) -----------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0");

export function periodKeys(now = new Date()) {
  const y = now.getUTCFullYear(), mo = pad(now.getUTCMonth() + 1), d = pad(now.getUTCDate());
  const h = pad(now.getUTCHours()), mi = pad(now.getUTCMinutes());
  return { day: `d:${y}-${mo}-${d}`, month: `m:${y}-${mo}`, total: "t", minute: `r:${y}-${mo}-${d}T${h}:${mi}` };
}

/** When the period resets (Date), or null for the total limit. */
export function resetsAt(limitKey, now = new Date()) {
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  if (limitKey === "dailyTokens") return new Date(Date.UTC(y, m, d + 1));
  if (limitKey === "monthlyTokens") return new Date(Date.UTC(y, m + 1, 1));
  if (limitKey === "rpm") return new Date(Date.UTC(y, m, d, now.getUTCHours(), now.getUTCMinutes() + 1));
  return null;
}

export const TOKEN_LIMIT_PERIOD = { dailyTokens: "day", monthlyTokens: "month", totalTokens: "total" };

/** Which of 80 / 100 percent a counter went through when it grew from `before` to `after`. */
export function crossedThreshold(before, after, limit) {
  if (!limit) return null;
  if (before < limit && after >= limit) return 100;
  if (before < limit * 0.8 && after >= limit * 0.8) return 80;
  return null;
}
