import { getAdapter } from "../driver.js";

const DAY_MS = 86400000;

/**
 * Usage of the requests attributed to one user (rows carry `userId`, set from the
 * API key's owner when the request was saved), aggregated in SQL by UTC day, model
 * and key. `days` = 0 means all time.
 */
export async function getUserUsage(userId, { days = 30 } = {}) {
  const db = await getAdapter();
  const params = [userId];
  let since = "";
  if (days > 0) {
    since = " AND timestamp >= ?";
    params.push(new Date(Date.now() - days * DAY_MS).toISOString());
  }
  const rows = await db.all(
    `SELECT SUBSTR(timestamp, 1, 10) AS day, model, keyId,
            COUNT(*) AS requests, SUM(promptTokens) AS prompt, SUM(completionTokens) AS completion
       FROM usageHistory WHERE userId = ?${since}
      GROUP BY SUBSTR(timestamp, 1, 10), model, keyId
      ORDER BY day ASC`,
    params
  );
  const out = { totals: { requests: 0, promptTokens: 0, completionTokens: 0 }, byDay: {}, byModel: {}, byKey: {} };
  const add = (target, k, r) => {
    const t = (target[k] ||= { requests: 0, promptTokens: 0, completionTokens: 0 });
    t.requests += Number(r.requests || 0);
    t.promptTokens += Number(r.prompt || 0);
    t.completionTokens += Number(r.completion || 0);
  };
  for (const r of rows) {
    add({ totals: out.totals }, "totals", r);
    add(out.byDay, r.day, r);
    add(out.byModel, r.model || "unknown", r);
    add(out.byKey, r.keyId || "unknown", r);
  }
  return out;
}
