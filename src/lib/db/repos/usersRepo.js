import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

export const USER_ROLES = ["admin", "user"];

function rowToUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    subject: row.subject,
    username: row.username || "",
    email: row.email || "",
    emailVerified: row.emailVerified === 1 || row.emailVerified === true,
    name: row.name || "",
    role: row.role === "admin" ? "admin" : "user",
    roleLocked: row.roleLocked === 1 || row.roleLocked === true,
    disabled: row.disabled === 1 || row.disabled === true,
    groups: parseJson(row.idpGroups, []) || [],
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt || null,
  };
}

export async function getUserById(id) {
  if (!id) return null;
  const db = await getAdapter();
  return rowToUser(await db.get(`SELECT * FROM users WHERE id = ?`, [id]));
}

export async function getUserBySubject(provider, subject) {
  const db = await getAdapter();
  return rowToUser(await db.get(`SELECT * FROM users WHERE provider = ? AND subject = ?`, [provider, subject]));
}

export async function listUsers() {
  const db = await getAdapter();
  return (await db.all(`SELECT * FROM users ORDER BY createdAt ASC`)).map(rowToUser);
}

export async function countUsers() {
  const db = await getAdapter();
  const row = await db.get(`SELECT COUNT(*) AS n FROM users`);
  return Number(row?.n || 0);
}

/**
 * Create the user on first sign-in, refresh the profile and `lastLoginAt` on later
 * ones. One atomic upsert on (provider, subject), so two instances (or two tabs)
 * signing the same person in at once end with one row.
 */
export async function upsertSsoUser({ provider, subject, username, email, emailVerified, name, groups }) {
  if (!provider || !subject) throw new Error("provider and subject are required");
  const db = await getAdapter();
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO users(id, provider, subject, username, email, emailVerified, name, role, roleLocked, disabled, idpGroups, createdAt, lastLoginAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'user', 0, 0, ?, ?, ?)
     ON CONFLICT(provider, subject) DO UPDATE SET
       username = excluded.username, email = excluded.email, emailVerified = excluded.emailVerified, name = excluded.name,
       idpGroups = COALESCE(excluded.idpGroups, users.idpGroups), lastLoginAt = excluded.lastLoginAt`,
    [uuidv4(), provider, String(subject), username || null, email || null, emailVerified ? 1 : 0, name || null,
      // null = the groups were not available this time: keep what is stored
      Array.isArray(groups) ? stringifyJson(groups) : null, now, now]
  );
  return getUserBySubject(provider, String(subject));
}

/**
 * Administrator edits. `role: "admin"|"user"` locks the role (config no longer
 * recomputes it); `role: null` unlocks it again.
 */
export async function updateUser(id, patch = {}) {
  const db = await getAdapter();
  const sets = [];
  const params = [];
  if (Object.hasOwn(patch, "role")) {
    if (patch.role === null) {
      sets.push("roleLocked = 0");
    } else {
      if (!USER_ROLES.includes(patch.role)) throw new Error("invalid role");
      sets.push("role = ?", "roleLocked = 1");
      params.push(patch.role);
    }
  }
  if (Object.hasOwn(patch, "disabled")) {
    sets.push("disabled = ?");
    params.push(patch.disabled ? 1 : 0);
  }
  if (sets.length) await db.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  return getUserById(id);
}
