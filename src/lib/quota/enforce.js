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

const PASS = Object.freeze({ ok: true, release: async () => {} });
const TOKEN_LIMITS = ["dailyTokens", "monthlyTokens", "totalTokens"];

const scopeLabel = (s) => (s.scope === "team" ? `Team "${s.name}"` : `API key "${s.name}"`);
const fmt = (n) => Number(n).toLocaleString("en-US");

function fail(base) {
  return { ok: false, ...base };
}

/**
 * @param {{ key?: object }} ctx  request context (the caller's key record)
 * @returns {Promise<{ ok: true, release: () => Promise<void> } | { ok: false, status, kind, limitKey?, scope?, message, retryAfter, resetAt? }>}
 */
export async function enforceQuotas(ctx, now = new Date()) {
  const key = ctx?.key;
  if (!key) return PASS;

  const expiresAt = key.limits?.expiresAt;
  if (expiresAt && new Date(expiresAt) <= now) {
    return fail({
      status: 401, kind: "expired", scope: "key", retryAfter: null,
      message: `API key "${key.name || key.id}" expired on ${new Date(expiresAt).toISOString()}. Ask an administrator for a new key.`,
    });
  }

  const scopes = [{ scope: "key", id: key.id, name: key.name || key.id, limits: key.limits || {} }];
  if (key.teamId) {
    const team = await getTeamById(key.teamId);
    if (team) scopes.push({ scope: "team", id: team.id, name: team.name, limits: team.limits || {} });
  }
  const limited = scopes.filter((s) => hasAnyLimit(s.limits));
  if (!limited.length) return PASS;

  // 1. Token budgets: refuse once a period's counter has reached its limit. The tokens of
  //    the request being admitted are not known yet; they are added when it finishes, so a
  //    request already in flight can carry a budget a little past its limit.
  for (const s of limited) {
    if (!TOKEN_LIMITS.some((k) => s.limits[k] != null)) continue;
    const counters = await getTokenCounters(s.scope, s.id, now);
    for (const limitKey of TOKEN_LIMITS) {
      const limit = s.limits[limitKey];
      if (limit == null) continue;
      const used = counters[TOKEN_LIMIT_PERIOD[limitKey]].tokens;
      if (used < limit) continue;
      const reset = resetsAt(limitKey, now);
      const retryAfter = reset ? Math.max(1, Math.ceil((reset.getTime() - now.getTime()) / 1000)) : null;
      return fail({
        status: 429, kind: "tokens", limitKey, scope: s.scope, retryAfter, resetAt: reset ? reset.toISOString() : null, limit, used,
        message: `${scopeLabel(s)} reached its ${LIMIT_LABELS[limitKey]} (${fmt(used)} of ${fmt(limit)} tokens used). `
          + (reset ? `It resets at ${reset.toISOString()}.` : "It does not reset: ask an administrator to raise it."),
      });
    }
  }

  // 2. Requests per minute: admitted atomically, so parallel requests (and instances) cannot overshoot.
  for (const s of limited) {
    if (s.limits.rpm == null) continue;
    const { ok } = await admitRequest(s.scope, s.id, s.limits.rpm, now);
    if (!ok) {
      const reset = resetsAt("rpm", now);
      const retryAfter = Math.max(1, Math.ceil((reset.getTime() - now.getTime()) / 1000));
      return fail({
        status: 429, kind: "rate", limitKey: "rpm", scope: s.scope, retryAfter, resetAt: reset.toISOString(), limit: s.limits.rpm,
        message: `${scopeLabel(s)} exceeded its ${LIMIT_LABELS.rpm} (${fmt(s.limits.rpm)} per minute). Retry in ${retryAfter}s.`,
      });
    }
  }

  // 3. Open streams. A failure half way (database error on the second scope) must give back
  //    the lease already taken, or it holds a slot until it expires.
  const leases = [];
  const release = async () => { await Promise.all(leases.splice(0).map((id) => releaseLease(id).catch(() => {}))); };
  try {
    for (const s of limited) {
      if (s.limits.maxConcurrent == null) continue;
      const got = await acquireLease(s.scope, s.id, s.limits.maxConcurrent, now);
      if (!got.ok) {
        await release();
        return fail({
          status: 429, kind: "concurrency", limitKey: "maxConcurrent", scope: s.scope, retryAfter: 5, limit: s.limits.maxConcurrent,
          message: `${scopeLabel(s)} already has ${fmt(s.limits.maxConcurrent)} stream(s) open (its ${LIMIT_LABELS.maxConcurrent}). Retry when one finishes.`,
        });
      }
      leases.push(got.leaseId);
    }
  } catch (e) {
    await release();
    throw e;
  }
  return { ok: true, release };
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
  for (const t of targets) {
    // Counters exist for token budgets only: a scope without one costs no database work.
    if (!hasTokenLimit(t.limits)) continue;
    const crossings = await addUsage(t.scope, t.id, amount, t.limits, now);
    for (const c of crossings) {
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
  }
}
