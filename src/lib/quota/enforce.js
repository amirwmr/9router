// Decide, before a request is dispatched, whether the caller's key (and team) may make
// it, and afterwards add what it used. The numbers live in the database (quotaRepo), so
// every instance behind one PostgreSQL applies the same limits.
import { getTeamById } from "../db/repos/teamsRepo.js";
import {
  getTokenCounters, admitRequest, acquireLease, releaseLease, addUsage,
} from "../db/repos/quotaRepo.js";
import {
  LIMIT_LABELS, TOKEN_LIMIT_PERIOD, hasAnyLimit, hasTokenLimit, resetsAt, chargedTokens,
} from "./limits.js";
import { emit } from "../notify/events.js";
import { eachSerial, firstResult } from "../db/helpers/serial.js";

const PASS = Object.freeze({ ok: true, release: async () => {} });
const TOKEN_LIMITS = ["dailyTokens", "monthlyTokens", "totalTokens"];

const scopeLabel = (s) => (s.scope === "team" ? `Team "${s.name}"` : `API key "${s.name}"`);
const fmt = (n) => Number(n).toLocaleString("en-US");

function fail(base) {
  return { ok: false, ...base };
}

const retryAfterSeconds = (reset, now) => Math.max(1, Math.ceil((reset.getTime() - now.getTime()) / 1000));

function expiredFailure(key, now) {
  const expiresAt = key.limits?.expiresAt;
  if (!expiresAt || new Date(expiresAt) > now) return null;
  return fail({
    status: 401, kind: "expired", scope: "key", retryAfter: null,
    message: `API key "${key.name || key.id}" expired on ${new Date(expiresAt).toISOString()}. Ask an administrator for a new key.`,
  });
}

// The key's scope, and its team's when it has one.
async function loadScopes(key) {
  const scopes = [{ scope: "key", id: key.id, name: key.name || key.id, limits: key.limits || {} }];
  const team = key.teamId ? await getTeamById(key.teamId) : null;
  if (team) scopes.push({ scope: "team", id: team.id, name: team.name, limits: team.limits || {} });
  return scopes;
}

function budgetFailure(s, limitKey, used, now) {
  const limit = s.limits[limitKey];
  const reset = resetsAt(limitKey, now);
  return fail({
    status: 429, kind: "tokens", limitKey, scope: s.scope, retryAfter: reset ? retryAfterSeconds(reset, now) : null,
    resetAt: reset ? reset.toISOString() : null, limit, used,
    message: `${scopeLabel(s)} reached its ${LIMIT_LABELS[limitKey]} (${fmt(used)} of ${fmt(limit)} tokens used). `
      + (reset ? `It resets at ${reset.toISOString()}.` : "It does not reset: ask an administrator to raise it."),
  });
}

// 1. Token budgets: refuse once a period's counter has reached its limit. The tokens of the request
//    being admitted are not known yet; they are added when it finishes, so a request already in
//    flight can carry a budget a little past its limit.
async function budgetFailureOf(s, now) {
  if (!hasTokenLimit(s.limits)) return null;
  const counters = await getTokenCounters(s.scope, s.id, now);
  const over = TOKEN_LIMITS.find((k) => s.limits[k] != null && counters[TOKEN_LIMIT_PERIOD[k]].tokens >= s.limits[k]);
  return over ? budgetFailure(s, over, counters[TOKEN_LIMIT_PERIOD[over]].tokens, now) : null;
}

// 2. Requests per minute: admitted atomically, so parallel requests (and instances) cannot overshoot.
async function rateFailureOf(s, now) {
  if (s.limits.rpm == null) return null;
  const { ok } = await admitRequest(s.scope, s.id, s.limits.rpm, now);
  if (ok) return null;
  const reset = resetsAt("rpm", now);
  const retryAfter = retryAfterSeconds(reset, now);
  return fail({
    status: 429, kind: "rate", limitKey: "rpm", scope: s.scope, retryAfter, resetAt: reset.toISOString(), limit: s.limits.rpm,
    message: `${scopeLabel(s)} exceeded its ${LIMIT_LABELS.rpm} (${fmt(s.limits.rpm)} per minute). Retry in ${retryAfter}s.`,
  });
}

function concurrencyFailure(s) {
  return fail({
    status: 429, kind: "concurrency", limitKey: "maxConcurrent", scope: s.scope, retryAfter: 5, limit: s.limits.maxConcurrent,
    message: `${scopeLabel(s)} already has ${fmt(s.limits.maxConcurrent)} stream(s) open (its ${LIMIT_LABELS.maxConcurrent}). Retry when one finishes.`,
  });
}

// 3. Open streams. A failure half way (database error on the second scope) must give back the
//    lease already taken, or it holds a slot until it expires.
async function takeLeases(limited, now) {
  const leases = [];
  const release = async () => { await Promise.all(leases.splice(0).map((id) => releaseLease(id).catch(() => {}))); };
  try {
    const refused = await firstResult(limited.filter((s) => s.limits.maxConcurrent != null), async (s) => {
      const got = await acquireLease(s.scope, s.id, s.limits.maxConcurrent, now);
      if (got.ok) leases.push(got.leaseId);
      return got.ok ? null : concurrencyFailure(s);
    });
    if (refused) { await release(); return refused; }
  } catch (e) {
    await release();
    throw e;
  }
  return { ok: true, release };
}

/**
 * @param {{ key?: object }} ctx  request context (the caller's key record)
 * @returns {Promise<{ ok: true, release: () => Promise<void> } | { ok: false, status, kind, limitKey?, scope?, message, retryAfter, resetAt? }>}
 */
export async function enforceQuotas(ctx, now = new Date()) {
  const key = ctx?.key;
  if (!key) return PASS;

  const expired = expiredFailure(key, now);
  if (expired) return expired;

  const limited = (await loadScopes(key)).filter((s) => hasAnyLimit(s.limits));
  if (!limited.length) return PASS;

  return (await firstResult(limited, (s) => budgetFailureOf(s, now)))
    || (await firstResult(limited, (s) => rateFailureOf(s, now)))
    || takeLeases(limited, now);
}

function emitThreshold(t, c, now) {
  const reset = resetsAt(c.limitKey, now);
  emit({
    type: "quota.threshold",
    percent: c.percent,
    limitKey: c.limitKey,
    label: LIMIT_LABELS[c.limitKey],
    scope: t.scope, scopeId: t.id, scopeName: t.name,
    used: c.used, limit: c.limit,
    resetAt: reset ? reset.toISOString() : null,
  });
}

/**
 * After a request: add its tokens to the key's and the team's counters and announce a
 * budget that just passed 80 % or 100 %.
 * @param {{ keyId, teamId }} who
 * @param {{ key?: object, team?: object }} limits records carrying `limits`, when known
 */
export async function recordQuotaUsage(who, tokens, { settings = {}, key = null, team = null, now = new Date() } = {}) {
  if (!who?.keyId) return;
  const amount = chargedTokens(tokens, { chargeCacheRead: settings.quotaChargeCacheRead === true });
  const targets = [{ scope: "key", id: who.keyId, name: key?.name || who.keyId, limits: key?.limits || {} }];
  if (who.teamId) targets.push({ scope: "team", id: who.teamId, name: team?.name || who.teamId, limits: team?.limits || {} });
  // Counters exist for token budgets only: a scope without one costs no database work.
  await eachSerial(targets.filter((t) => hasTokenLimit(t.limits)), async (t) => {
    const crossings = await addUsage(t.scope, t.id, amount, t.limits, now);
    for (const c of crossings) emitThreshold(t, c, now);
  });
}
