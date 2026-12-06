import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { createApiKey, updateApiKey } from "./apiKeysRepo.js";
import { getTeamById, isMember } from "./teamsRepo.js";
import { getUserById } from "./usersRepo.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";

export const KEY_REQUEST_STATUSES = ["pending", "approved", "rejected", "cancelled"];

function rowToRequest(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId,
    teamId: row.teamId || null,
    name: row.name,
    purpose: row.purpose || "",
    wanted: parseJson(row.wanted, {}) || {},
    granted: parseJson(row.granted, null),
    status: row.status,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt || null,
    decidedBy: row.decidedBy || null,
    decisionReason: row.decisionReason || "",
    keyId: row.keyId || null,
    claimed: !!row.claimedAt,
  };
}

const MAX_PENDING_PER_USER = 10;
// Withdrawing frees a pending slot, so pending alone would let a person create and withdraw
// forever (one chat notification each time): also cap what one person creates per hour.
const MAX_CREATED_PER_HOUR = 20;

export async function createKeyRequest({ userId, teamId = null, name, purpose = "", wanted = {} }) {
  const db = await getAdapter();
  const id = uuidv4();
  let created = null;
  await db.transaction(async () => {
    await db.lock("keyRequests");
    const n = await db.get(`SELECT COUNT(*) AS n FROM keyRequests WHERE userId = ? AND status = 'pending'`, [userId]);
    if (Number(n?.n || 0) >= MAX_PENDING_PER_USER) throw new Error(`You already have ${MAX_PENDING_PER_USER} requests waiting. Wait for a decision first.`);
    const recent = await db.get(`SELECT COUNT(*) AS n FROM keyRequests WHERE userId = ? AND createdAt >= ?`, [userId, new Date(Date.now() - 3600_000).toISOString()]);
    if (Number(recent?.n || 0) >= MAX_CREATED_PER_HOUR) throw new Error("Too many key requests in the last hour. Try again later.");
    await db.run(
      `INSERT INTO keyRequests(id, userId, teamId, name, purpose, wanted, status, createdAt) VALUES(?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [id, userId, teamId || null, name, purpose || null, stringifyJson(wanted), new Date().toISOString()]
    );
    created = rowToRequest(await db.get(`SELECT * FROM keyRequests WHERE id = ?`, [id]));
  });
  return created;
}

export async function getKeyRequest(id) {
  const db = await getAdapter();
  return rowToRequest(await db.get(`SELECT * FROM keyRequests WHERE id = ?`, [id]));
}

/** Newest first; filter by status and/or user. */
export async function listKeyRequests({ status, userId } = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (status) { where.push("status = ?"); params.push(status); }
  if (userId) { where.push("userId = ?"); params.push(userId); }
  const rows = await db.all(`SELECT * FROM keyRequests${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY createdAt DESC`, params);
  return rows.map(rowToRequest);
}

export async function countPendingKeyRequests() {
  const db = await getAdapter();
  return Number((await db.get(`SELECT COUNT(*) AS n FROM keyRequests WHERE status = 'pending'`))?.n || 0);
}

/** The requester withdraws a request that nobody has decided yet. */
export async function cancelKeyRequest(id, userId) {
  const db = await getAdapter();
  const res = await db.run(
    `UPDATE keyRequests SET status = 'cancelled', decidedAt = ?, decidedBy = ? WHERE id = ? AND userId = ? AND status = 'pending'`,
    [new Date().toISOString(), userId, id, userId]
  );
  return (res?.changes ?? 0) > 0;
}

/**
 * Approve: create the key for the requester in the requested (or edited) team, with the
 * granted allow-list and limits, and close the request - all in one transaction, so two
 * administrators pressing the button at once create one key.
 * `grant` = { name, teamId, models: [], limits: {...}, expiresAt } (anything missing is
 * taken from what was asked for).
 */
export async function approveKeyRequest(id, grant, { decidedBy, machineId, reason = "" } = {}) {
  const db = await getAdapter();
  let out = null;
  await db.transaction(async () => {
    await db.lock("keyRequests");
    const row = await db.get(`SELECT * FROM keyRequests WHERE id = ?`, [id]);
    const req = rowToRequest(row);
    if (!req) throw new Error("Request not found");
    if (req.status !== "pending") throw new Error(`Request is already ${req.status}`);
    const final = {
      name: grant?.name || req.name,
      teamId: grant && Object.hasOwn(grant, "teamId") ? grant.teamId || null : req.teamId,
      models: normalizeAllowList(grant?.models ?? req.wanted.models ?? []),
      limits: { ...(req.wanted.limits || {}), ...(grant?.limits || {}) },
      expiresAt: grant && Object.hasOwn(grant, "expiresAt") ? grant.expiresAt : req.wanted.expiresAt || null,
    };
    if (final.teamId && !(await getTeamById(final.teamId))) throw new Error("Team not found");
    const requester = await getUserById(req.userId);
    if (!requester) throw new Error("The requester no longer exists");
    if (requester.disabled) throw new Error("The requester is disabled");
    // The team the person asked for (not one an administrator picked on purpose): they must
    // still be in it, or the key would hand them a team's accounts they have lost.
    if (final.teamId && final.teamId === req.teamId && !(await isMember(final.teamId, req.userId))) {
      throw new Error("The requester is no longer a member of the requested team. Reject the request or choose another team.");
    }
    const key = await createApiKey(final.name, machineId, { ownerUserId: req.userId, teamId: final.teamId });
    const patch = { limits: { ...final.limits, expiresAt: final.expiresAt || null } };
    if (final.models.length) patch.access = { restricted: true, allow: final.models };
    await updateApiKey(key.id, patch);
    await db.run(
      `UPDATE keyRequests SET status = 'approved', granted = ?, decidedAt = ?, decidedBy = ?, decisionReason = ?, keyId = ?, teamId = ? WHERE id = ?`,
      [stringifyJson(final), new Date().toISOString(), decidedBy || null, reason || null, key.id, final.teamId, id]
    );
    out = rowToRequest(await db.get(`SELECT * FROM keyRequests WHERE id = ?`, [id]));
  });
  return out;
}

export async function rejectKeyRequest(id, { decidedBy, reason }) {
  const db = await getAdapter();
  const res = await db.run(
    `UPDATE keyRequests SET status = 'rejected', decidedAt = ?, decidedBy = ?, decisionReason = ? WHERE id = ? AND status = 'pending'`,
    [new Date().toISOString(), decidedBy || null, reason || null, id]
  );
  return (res?.changes ?? 0) > 0 ? getKeyRequest(id) : null;
}

/** Admin edits of the terms of a pending request. */
export async function editKeyRequest(id, patch) {
  const db = await getAdapter();
  let out = null;
  await db.transaction(async () => {
    await db.lock("keyRequests");
    const req = rowToRequest(await db.get(`SELECT * FROM keyRequests WHERE id = ?`, [id]));
    if (!req || req.status !== "pending") return;
    const wanted = { ...req.wanted };
    if (patch.models !== undefined) wanted.models = normalizeAllowList(patch.models);
    if (patch.limits !== undefined) wanted.limits = { ...(wanted.limits || {}), ...patch.limits };
    if (patch.expiresAt !== undefined) wanted.expiresAt = patch.expiresAt || null;
    await db.run(`UPDATE keyRequests SET name = ?, teamId = ?, wanted = ? WHERE id = ?`,
      [patch.name || req.name, Object.hasOwn(patch, "teamId") ? patch.teamId || null : req.teamId, stringifyJson(wanted), id]);
    out = rowToRequest(await db.get(`SELECT * FROM keyRequests WHERE id = ?`, [id]));
  });
  return out;
}

/**
 * Hand the key string to the requester exactly once. The conditional UPDATE makes the
 * "first to claim" decision in the database, so a double click or two instances never
 * give it out twice. Returns the key record, or null when it was already claimed.
 */
export async function claimKeyRequest(id, userId) {
  const db = await getAdapter();
  const res = await db.run(
    `UPDATE keyRequests SET claimedAt = ? WHERE id = ? AND userId = ? AND status = 'approved' AND claimedAt IS NULL AND keyId IS NOT NULL`,
    [new Date().toISOString(), id, userId]
  );
  if ((res?.changes ?? 0) === 0) return null;
  const row = await db.get(`SELECT keyId FROM keyRequests WHERE id = ?`, [id]);
  const key = await db.get(`SELECT id, key, name FROM apiKeys WHERE id = ?`, [row.keyId]);
  return key ? { id: key.id, key: key.key, name: key.name } : null;
}
