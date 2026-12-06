import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { eachSerial } from "../helpers/serial.js";
import { limitsFromRow } from "../../quota/limits.js";
import { writeLimits } from "./apiKeysRepo.js";
import { getProviderConnections, updateProviderConnection, getProviderConnectionById } from "./connectionsRepo.js";

function rowToTeam(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || "",
    idpGroup: row.idpGroup || "",
    createdAt: row.createdAt,
    limits: limitsFromRow(row),
  };
}

const normGroup = (g) => String(g || "").trim().toLowerCase().replace(/^\/+/, "");

export async function listTeams() {
  const db = await getAdapter();
  return (await db.all(`SELECT * FROM teams ORDER BY name ASC`)).map(rowToTeam);
}

export async function countTeams() {
  const db = await getAdapter();
  return Number((await db.get(`SELECT COUNT(*) AS n FROM teams`))?.n || 0);
}

export async function getTeamById(id) {
  if (!id) return null;
  const db = await getAdapter();
  return rowToTeam(await db.get(`SELECT * FROM teams WHERE id = ?`, [id]));
}

export async function createTeam({ name, description = "", idpGroup = "" }) {
  const clean = String(name || "").trim();
  if (!clean) throw new Error("Team name is required");
  const db = await getAdapter();
  const id = uuidv4();
  try {
    await db.run(`INSERT INTO teams(id, name, description, idpGroup, createdAt) VALUES(?, ?, ?, ?, ?)`,
      [id, clean, description || null, String(idpGroup || "").trim() || null, new Date().toISOString()]);
  } catch (e) {
    if (/unique|duplicate/i.test(e.message)) throw new Error(`A team named "${clean}" already exists`);
    throw e;
  }
  return getTeamById(id);
}

export async function updateTeam(id, patch = {}) {
  const db = await getAdapter();
  const sets = [];
  const params = [];
  if (patch.name !== undefined) {
    const n = String(patch.name).trim();
    if (!n) throw new Error("Team name is required");
    sets.push("name = ?"); params.push(n);
  }
  if (patch.description !== undefined) { sets.push("description = ?"); params.push(patch.description || null); }
  if (patch.idpGroup !== undefined) { sets.push("idpGroup = ?"); params.push(String(patch.idpGroup || "").trim() || null); }
  if (patch.limits) await writeLimits(db, "teams", id, patch.limits, false);
  if (sets.length) {
    try {
      await db.run(`UPDATE teams SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    } catch (e) {
      if (/unique|duplicate/i.test(e.message)) throw new Error("Another team already has that name");
      throw e;
    }
  }
  return getTeamById(id);
}

/**
 * Delete a team. Its keys are switched off (a key whose team is gone must never fall
 * back to "no team", which would widen what it can reach) and its connections become
 * unassigned.
 */
export async function deleteTeam(id) {
  const db = await getAdapter();
  let deleted = false;
  await db.transaction(async () => {
    await db.lock("teams");
    await db.run(`UPDATE apiKeys SET isActive = 0 WHERE teamId = ?`, [id]);
    await db.run(`DELETE FROM teamMembers WHERE teamId = ?`, [id]);
    deleted = ((await db.run(`DELETE FROM teams WHERE id = ?`, [id]))?.changes ?? 0) > 0;
  });
  if (deleted) {
    const owned = (await getProviderConnections()).filter((c) => c.teamId === id);
    await eachSerial(owned, (c) => updateProviderConnection(c.id, { teamId: null, teamShared: false }));
  }
  return deleted;
}

// ---- members ----------------------------------------------------------------------

export async function listMembers(teamId) {
  const db = await getAdapter();
  const rows = await db.all(
    `SELECT m.userId, m.source, u.username, u.email, u.name, u.disabled
       FROM teamMembers m LEFT JOIN users u ON u.id = m.userId WHERE m.teamId = ? ORDER BY u.username ASC`,
    [teamId]
  );
  return rows.map((r) => ({
    userId: r.userId, source: r.source, username: r.username || "", email: r.email || "", name: r.name || "",
    disabled: r.disabled === 1 || r.disabled === true,
  }));
}

export async function getTeamsOfUser(userId) {
  const db = await getAdapter();
  const rows = await db.all(
    `SELECT t.* FROM teams t JOIN teamMembers m ON m.teamId = t.id WHERE m.userId = ? ORDER BY t.name ASC`, [userId]);
  return rows.map(rowToTeam);
}

export async function isMember(teamId, userId) {
  const db = await getAdapter();
  return !!(await db.get(`SELECT 1 AS x FROM teamMembers WHERE teamId = ? AND userId = ?`, [teamId, userId]));
}

export async function addMember(teamId, userId, source = "manual") {
  const db = await getAdapter();
  await db.run(`INSERT INTO teamMembers(teamId, userId, source, createdAt) VALUES(?, ?, ?, ?) ON CONFLICT(teamId, userId) DO NOTHING`,
    [teamId, userId, source, new Date().toISOString()]);
  // An administrator adding somebody who was only following the group makes it permanent.
  if (source === "manual") await db.run(`UPDATE teamMembers SET source = 'manual' WHERE teamId = ? AND userId = ?`, [teamId, userId]);
}

/** Remove a member; the keys that person had in this team are switched off. */
export async function removeMember(teamId, userId) {
  const db = await getAdapter();
  let removed = false;
  await db.transaction(async () => {
    await db.lock("teams");
    removed = ((await db.run(`DELETE FROM teamMembers WHERE teamId = ? AND userId = ?`, [teamId, userId]))?.changes ?? 0) > 0;
    if (removed) await db.run(`UPDATE apiKeys SET isActive = 0 WHERE teamId = ? AND ownerUserId = ?`, [teamId, userId]);
  });
  return removed;
}

/**
 * At sign-in: keep the person's membership of every team with a linked IdP group in step
 * with the groups the provider sent. Only memberships created this way ("idp") are ever
 * removed; the ones an administrator added by hand stay.
 */
export async function syncIdpMemberships(user) {
  const teams = (await listTeams()).filter((t) => t.idpGroup);
  if (!teams.length) return;
  const groups = new Set((user.groups || []).map(normGroup));
  const db = await getAdapter();
  await eachSerial(teams, async (t) => {
    const want = groups.has(normGroup(t.idpGroup));
    const row = await db.get(`SELECT source FROM teamMembers WHERE teamId = ? AND userId = ?`, [t.id, user.id]);
    if (want && !row) await addMember(t.id, user.id, "idp");
    else if (!want && row?.source === "idp") await removeMember(t.id, user.id);
  });
}

// ---- connections --------------------------------------------------------------------

/**
 * Give a provider connection to a team, mark it shared by every team, or release it.
 * A connection belongs to at most one team.
 */
export async function assignConnection(connectionId, { teamId = null, shared = false } = {}) {
  const conn = await getProviderConnectionById(connectionId);
  if (!conn) throw new Error("Connection not found");
  if (teamId && !(await getTeamById(teamId))) throw new Error("Unknown team");
  return updateProviderConnection(connectionId, { teamId: teamId || null, teamShared: !!shared });
}

export async function listTeamConnections(teamId) {
  return (await getProviderConnections()).filter((c) => c.teamId === teamId);
}
