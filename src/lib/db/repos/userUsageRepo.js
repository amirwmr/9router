import { getAdapter } from "../driver.js";

const DAY_MS = 86400000;

function emptyUsage() {
  return { totals: { requests: 0, promptTokens: 0, completionTokens: 0 }, byDay: {}, byModel: {}, byKey: {}, byUser: {} };
}

async function usageWhere(column, id, days) {
  const params = [id];
  let since = "";
  if (days > 0) {
    since = " AND timestamp >= ?";
    params.push(new Date(Date.now() - days * DAY_MS).toISOString());
  }
  const db = await getAdapter();
  const rows = await db.all(
    `SELECT SUBSTR(timestamp, 1, 10) AS day, model, keyId, userId,
            COUNT(*) AS requests, SUM(promptTokens) AS prompt, SUM(completionTokens) AS completion
       FROM usageHistory WHERE ${column} = ?${since}
      GROUP BY SUBSTR(timestamp, 1, 10), model, keyId, userId
      ORDER BY day ASC`,
    params
  );
  const out = emptyUsage();
  const add = (t, r) => {
    t.requests += Number(r.requests || 0);
    t.promptTokens += Number(r.prompt || 0);
    t.completionTokens += Number(r.completion || 0);
  };
  const bucket = (target, k) => (target[k] ||= { requests: 0, promptTokens: 0, completionTokens: 0 });
  for (const r of rows) {
    add(out.totals, r);
    add(bucket(out.byDay, r.day), r);
    add(bucket(out.byModel, r.model || "unknown"), r);
    add(bucket(out.byKey, r.keyid || r.keyId || "unknown"), r);
    add(bucket(out.byUser, r.userid || r.userId || "unattributed"), r);
  }
  return out;
}

/**
 * Usage of the requests attributed to one user (rows carry `userId`, set from the API
 * key's owner when the request was saved), aggregated in SQL by UTC day, model and key.
 * `days` = 0 means all time.
 */
export async function getUserUsage(userId, { days = 30 } = {}) {
  const u = await usageWhere("userId", userId, days);
  delete u.byUser;
  return u;
}

/** Same for a team (rows carry `teamId`); `byUser` splits it by member. */
export function getTeamUsage(teamId, { days = 30 } = {}) {
  return usageWhere("teamId", teamId, days);
}
