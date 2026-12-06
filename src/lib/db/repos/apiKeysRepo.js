import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { limitsFromRow, LIMIT_COLUMNS } from "../../quota/limits.js";

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    ownerUserId: row.ownerUserId || null,
    disabledByAdmin: row.disabledByAdmin === 1 || row.disabledByAdmin === true,
    teamId: row.teamId || null,
    limits: limitsFromRow(row, { withExpiry: true }),
  };
}

/** All keys, or only those owned by `ownerUserId` / belonging to `teamId` when given. */
export async function getApiKeys({ ownerUserId, teamId } = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (ownerUserId) { where.push("ownerUserId = ?"); params.push(ownerUserId); }
  if (teamId) { where.push("teamId = ?"); params.push(teamId); }
  const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const rows = await db.all(`SELECT * FROM apiKeys${clause} ORDER BY createdAt ASC`, params);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = await db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

// Used by the /v1 handlers to read the presented key's access settings.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = await db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId, { ownerUserId = null, teamId = null } = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: uuidv4(),
    name,
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
    ownerUserId,
    teamId,
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  await db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, ownerUserId, teamId) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow, ownerUserId, teamId]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  await db.transaction(async () => {
    await db.lock("apiKeys");
    const row = await db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    const cols = keyAccessToColumns(merged.access);
    await db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, ownerUserId = ?, teamId = ?, disabledByAdmin = ? WHERE id = ?`,
      [merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, merged.ownerUserId || null, merged.teamId || null, merged.disabledByAdmin ? 1 : 0, id]
    );
    if (data.limits) await writeLimits(db, "apiKeys", id, data.limits, true);
    result = rowToKey(await db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

// Write the limits present in `limits` (a null value clears one); others stay.
export async function writeLimits(db, table, id, limits, withExpiry) {
  const sets = [];
  const params = [];
  for (const [k, col] of Object.entries(LIMIT_COLUMNS)) {
    if (Object.hasOwn(limits, k)) { sets.push(`${col} = ?`); params.push(limits[k]); }
  }
  if (withExpiry && Object.hasOwn(limits, "expiresAt")) {
    // The "expires soon" notice is re-armed only when the date really changes: the limits form
    // sends the whole set on every save.
    const current = (await db.get(`SELECT expiresAt FROM ${table} WHERE id = ?`, [id]))?.expiresAt || null;
    const same = (current ? new Date(current).getTime() : null) === (limits.expiresAt ? new Date(limits.expiresAt).getTime() : null);
    sets.push("expiresAt = ?");
    if (!same) sets.push("expiryNotifiedAt = NULL");
    params.push(limits.expiresAt);
  }
  if (sets.length) await db.run(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = await db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  // A key stops working with its owner: a disabled person's keys are dead too.
  const row = await db.get(
    `SELECT k.isActive AS active, u.disabled AS ownerdisabled
       FROM apiKeys k LEFT JOIN users u ON u.id = k.ownerUserId WHERE k.key = ?`,
    [key]
  );
  if (!row) return false;
  if (row.ownerdisabled === 1 || row.ownerdisabled === true) return false;
  return row.active === 1 || row.active === true;
}

/**
 * Replace the key string. The old string stops authenticating at once; it is kept in
 * `retiredKeys` so usage rows recorded under it stay attributed to this key.
 */
export async function rotateApiKey(id, machineId) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  let result = null;
  await db.transaction(async () => {
    await db.lock("apiKeys");
    const row = await db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const retired = parseRetired(row.retiredKeys);
    retired.push(row.key);
    const fresh = generateApiKeyWithMachine(machineId).key;
    await db.run(`UPDATE apiKeys SET key = ?, retiredKeys = ? WHERE id = ?`, [fresh, JSON.stringify(retired), id]);
    result = rowToKey(await db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

function parseRetired(col) {
  try {
    const v = JSON.parse(col || "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/** The current key string and every retired one, for matching usage rows. */
export async function getKeyStringsOf(ownerUserId) {
  const db = await getAdapter();
  const rows = await db.all(`SELECT key, retiredKeys FROM apiKeys WHERE ownerUserId = ?`, [ownerUserId]);
  return rows.flatMap((r) => [r.key, ...parseRetired(r.retiredKeys)]);
}

/** Who a presented key belongs to: { keyId, userId, teamId } or null for an unknown key. */
export async function resolveKeyIdentity(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = await db.get(`SELECT id, name, ownerUserId, teamId, limitDaily, limitMonthly, limitTotal, limitRpm, limitConcurrent FROM apiKeys WHERE key = ?`, [key]);
  return row ? { keyId: row.id, userId: row.ownerUserId || null, teamId: row.teamId || null, keyName: row.name, limits: limitsFromRow(row) } : null;
}

/**
 * Keys that expire within `withinMs` and have not been announced yet. Each is claimed with
 * a conditional UPDATE, so even if two instances sweep at once only one gets the key.
 */
export async function claimExpiringKeys(withinMs, now = new Date()) {
  const db = await getAdapter();
  const horizon = new Date(now.getTime() + withinMs).toISOString();
  const rows = await db.all(
    `SELECT id, name, ownerUserId, teamId, expiresAt FROM apiKeys
      WHERE expiresAt IS NOT NULL AND expiresAt > ? AND expiresAt <= ? AND expiryNotifiedAt IS NULL AND isActive = 1`,
    [now.toISOString(), horizon]
  );
  // Each key is claimed by its own conditional update, so concurrent sweeps (several instances) never claim one twice.
  const claims = await Promise.all(rows.map(async (r) => {
    const res = await db.run(`UPDATE apiKeys SET expiryNotifiedAt = ? WHERE id = ? AND expiryNotifiedAt IS NULL`, [now.toISOString(), r.id]);
    const won = (res?.changes ?? 0) > 0;
    return won ? { id: r.id, name: r.name, ownerUserId: r.ownerUserId || null, teamId: r.teamId || null, expiresAt: r.expiresAt } : null;
  }));
  return claims.filter(Boolean);
}
