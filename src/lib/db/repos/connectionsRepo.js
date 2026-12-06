import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { eachSerial } from "../helpers/serial.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const OPTIONAL_FIELDS = [
  "displayName", "email", "globalPriority", "defaultModel",
  "accessToken", "refreshToken", "expiresAt", "tokenType",
  "scope", "projectId", "apiKey", "testStatus",
  "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn", "errorCode",
  "consecutiveUseCount", "idToken", "lastRefreshAt",
];

const MODEL_LOCK_PREFIX = "modelLock_";

function resetHealthStateOnActivation(existing, patch) {
  if (patch?.testStatus !== "active") return patch;

  const normalized = {
    ...patch,
    testStatus: "active",
    lastError: Object.hasOwn(patch, "lastError") ? patch.lastError : null,
    lastErrorAt: Object.hasOwn(patch, "lastErrorAt") ? patch.lastErrorAt : null,
    errorCode: null,
    rateLimitedUntil: null,
    backoffLevel: 0,
  };

  for (const key of Object.keys(existing || {})) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) normalized[key] = null;
  }

  return normalized;
}

function rowToConn(row) {
  if (!row) return null;
  const extra = parseJson(row.data, {});
  return {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function connToRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  return {
    id,
    provider,
    authType,
    name: name ?? null,
    email: email ?? null,
    priority: priority ?? null,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(rest),
    createdAt,
    updatedAt,
  };
}

async function upsert(db, c) {
  const r = connToRow(c);
  await db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

function deriveConnectionName(data, fallbackName) {
  if (data.provider === "github") {
    return data.providerSpecificData?.githubLogin
      || data.providerSpecificData?.githubEmail
      || data.email
      || data.providerSpecificData?.githubName
      || fallbackName;
  }
  return fallbackName;
}

export async function getProviderConnections(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.provider) { where.push("provider = ?"); params.push(filter.provider); }
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM providerConnections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const rows = await db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = await db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// Internal sync reorder — must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) — see createProviderConnection.
async function reorderInTx(db, providerId) {
  const list = (await db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [providerId])).map(rowToConn);
  list.sort((a, b) => {
    const pDiff = (a.priority || 0) - (b.priority || 0);
    if (pDiff !== 0) return pDiff;
    return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
  });
  const moves = list.map((c, i) => ({ id: c.id, want: i + 1, has: c.priority || 0 })).filter((m) => m.has !== m.want);
  await eachSerial(moves, (m) => db.run(`UPDATE providerConnections SET priority = ? WHERE id = ?`, [m.want, m.id]));
}

// Locks one connection (advisory lock by id) and re-reads it. FOR UPDATE additionally
// makes a concurrent renumbering (reorderInTx updates priority without the per-id lock)
// finish before this read, so a whole-row write-back never restores a stale priority.
async function readConnectionLocked(db, id) {
  await db.lock(`providerConnections:${id}`);
  const suffix = db.dialect === "postgres" ? " FOR UPDATE" : "";
  return db.get(`SELECT * FROM providerConnections WHERE id = ?${suffix}`, [id]);
}

// An existing OAuth row of the same account as an incoming login, or undefined.
function sameOauthAccount(c, data) {
  if (c.authType !== "oauth" || c.email !== data.email) return false;
  const incomingUsername = data.providerSpecificData?.username;
  const incomingWs = data.providerSpecificData?.chatgptAccountId;
  const existingWs = c.providerSpecificData?.chatgptAccountId;

  // Codex/OpenAI can issue multiple OAuth grants for the same email.
  // Refresh tokens are rotated single-use; collapsing a new login onto an
  // existing bare-email row overwrites the first account's token pair and
  // makes it look "invalid" after adding a second account. Only update an
  // existing Codex row when both rows expose the same ChatGPT account ID.
  if (data.provider === "codex") return !!incomingWs && !!existingWs && incomingWs === existingWs;

  // Workspace providers use workspace ID when both sides have it; one side only is a different account.
  if (incomingWs || existingWs) return !!incomingWs && !!existingWs && incomingWs === existingWs;

  // Non-workspace providers: match on (email + username) so cross-IdP
  // accounts don't overwrite each other. Require username on both sides
  // — if only one side has it, treat as a distinct identity rather than
  // collapsing onto the bare-email fallback (which would re-introduce
  // the cross-IdP overwrite).
  const existingUsername = c.providerSpecificData?.username;
  if (incomingUsername && existingUsername) return incomingUsername === existingUsername;
  return !incomingUsername && !existingUsername;
}

// access_token: never dedup — user manages duplicates manually
function findExistingConnection(all, data) {
  if (data.authType === "oauth" && data.email) return all.find((c) => sameOauthAccount(c, data));
  if (data.authType === "apikey" && data.name) return all.find((c) => c.authType === "apikey" && c.name === data.name);
  return undefined;
}

function needsDerivedName(data) {
  return data.authType === "oauth" || data.authType === "access_token";
}

// MAX(priority)+1 in SQL rather than a reduce over the loaded pool: the
// apikey path no longer has the whole pool in memory, and the aggregate
// is served by the index instead of a row scan. #4311
async function nextPriority(db, provider) {
  const maxRow = await db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [provider]);
  return (maxRow?.m || 0) + 1;
}

function nameConflictError(existing, data) {
  const err = new Error(
    `A connection named "${existing.name}" already exists for provider "${data.provider}". ` +
    `Pass allowOverwrite: true to replace it.`
  );
  err.code = "PROVIDER_NAME_CONFLICT";
  err.existingId = existing.id;
  err.existingName = existing.name;
  return err;
}

function buildNewConnection(data, name, priority, now) {
  const conn = {
    id: uuidv4(),
    provider: data.provider,
    authType: data.authType || "oauth",
    name,
    priority,
    isActive: data.isActive === undefined ? true : data.isActive,
    createdAt: now,
    updatedAt: now,
  };
  for (const f of OPTIONAL_FIELDS) {
    if (data[f] !== undefined && data[f] !== null) conn[f] = data[f];
  }
  if (data.providerSpecificData && Object.keys(data.providerSpecificData).length > 0) {
    conn.providerSpecificData = data.providerSpecificData;
  }
  if (data.email !== undefined) conn.email = data.email;
  return conn;
}

export async function createProviderConnection(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  let result;

  await db.transaction(async () => {
    await db.lock("providerConnections");
    // apikey connections are deduped by name and need only the current max
    // priority, so query for those directly instead of loading the whole pool
    // (O(pool) per key — the other half of the import cost in #4311). The oauth
    // branch below still scans, because its identity rules compare fields
    // inside providerSpecificData and have no single-column equivalent.
    const isApikey = data.authType === "apikey" && !!data.name;
    const all = isApikey
      ? (await db.all(
          `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`,
          [data.provider, "apikey", data.name]
        )).map(rowToConn)
      : (await db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [data.provider])).map(rowToConn);
    const poolSize = isApikey
      ? (await db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider]))?.n ?? all.length
      : all.length;

    const existing = findExistingConnection(all, data);
    // access_token: never dedup — user manages duplicates manually

    if (existing) {
      // Name collision on an apikey connection used to silently replace the
      // stored apiKey, so a script that reused names ("Key 1", "Key 2", …)
      // destroyed existing pool entries with no 409 and no warning. Callers that
      // genuinely mean "update this one" pass allowOverwrite; everyone else gets
      // a typed error naming the row that would have been replaced. #4311
      if (data.allowOverwrite === false) throw nameConflictError(existing, data);
      const fresh = await readConnectionLocked(db, existing.id);
      const base = fresh ? rowToConn(fresh) : existing;
      const normalized = resetHealthStateOnActivation(base, data);
      const merged = { ...base, ...normalized, updatedAt: now };
      await upsert(db, merged);
      result = merged;
      return;
    }

    const connectionName = data.name || (needsDerivedName(data) ? deriveConnectionName(data, data.email || `Account ${poolSize + 1}`) : null);
    const connectionPriority = data.priority || await nextPriority(db, data.provider);

    const conn = buildNewConnection(data, connectionName, connectionPriority, now);

    await upsert(db, conn);
    // No reorderInTx here. `conn.priority` is already MAX(priority)+1, so the
    // row sorts last and the resulting order is what reorderInTx would have
    // produced anyway. The rewrite cost ~2N statements per insert — O(pool) —
    // which made a 5k-key import O(n*m): ~25M statements at a 5k pool, and it
    // serialized every parallel writer on the same transaction. #4311
    result = conn;
  });

  return result;
}

// Critical: OAuth refresh token race — atomic merge inside transaction
export async function updateProviderConnection(id, data) {
  const db = await getAdapter();
  let result;
  await db.transaction(async () => {
    // Token refresh and usage marks go through here on the request path: lock only this
    // connection. A priority change renumbers the whole provider, so it also takes the
    // pool-wide lock, always first (same order as delete/reorder: no deadlock).
    if (data.priority !== undefined) await db.lock("providerConnections");
    const row = await readConnectionLocked(db, id);
    if (!row) { result = null; return; }
    const existing = rowToConn(row);
    const normalized = resetHealthStateOnActivation(existing, data);
    const merged = { ...existing, ...normalized, updatedAt: new Date().toISOString() };
    await upsert(db, merged);
    if (data.priority !== undefined) await reorderInTx(db, existing.provider);
    result = merged;
  });
  return result;
}

export async function deleteProviderConnection(id) {
  const db = await getAdapter();
  let ok = false;
  await db.transaction(async () => {
    await db.lock("providerConnections");
    await db.lock(`providerConnections:${id}`);
    const row = await db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
    if (!row) return;
    await db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
    await reorderInTx(db, row.provider);
    ok = true;
  });
  return ok;
}

export async function deleteProviderConnectionsByProvider(providerId) {
  const db = await getAdapter();
  const before = await db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  await db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
  return before?.n || 0;
}

export async function reorderProviderConnections(providerId) {
  const db = await getAdapter();
  await db.transaction(async () => {
    await db.lock("providerConnections");
    await reorderInTx(db, providerId);
  });
}

export async function cleanupProviderConnections() {
  const db = await getAdapter();
  const fieldsToCheck = [
    "displayName", "email", "globalPriority", "defaultModel",
    "accessToken", "refreshToken", "expiresAt", "tokenType",
    "scope", "projectId", "apiKey", "testStatus",
    "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn",
    "consecutiveUseCount",
  ];
  let cleaned = 0;
  // One transaction per row, under that connection's own lock: the cleanup rewrites the
  // whole row, so it must not overwrite a token refresh that landed in between, and it
  // must not hold one lock per connection for the duration of a large pool.
  const ids = (await db.all(`SELECT id FROM providerConnections`)).map((r) => r.id);
  await eachSerial(ids, (id) => db.transaction(async () => {
      const row = await readConnectionLocked(db, id);
      if (!row) return;
      const conn = rowToConn(row);
      let dirty = false;
      for (const f of fieldsToCheck) {
        if (conn[f] === null || conn[f] === undefined) {
          if (f in conn) { delete conn[f]; cleaned++; dirty = true; }
        }
      }
      if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
        delete conn.providerSpecificData;
        cleaned++;
        dirty = true;
      }
      if (dirty) await upsert(db, conn);
    }));
  return cleaned;
}
