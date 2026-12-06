// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup — it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 8;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      // Per-key access control. Additive columns, picked up by
      // syncSchemaFromTables() on boot; existing rows read as unrestricted (0).
      accessRestricted: "INTEGER DEFAULT 0",
      accessAllow: "TEXT",
      // Owner of the key (users.id). NULL = created by an administrator for the
      // installation as a whole (every key that existed before multi-user).
      ownerUserId: "TEXT",
      // 1 = switched off by an administrator; its owner cannot switch it back on.
      disabledByAdmin: "INTEGER DEFAULT 0",
      // Earlier key strings of a rotated key. Not valid for authentication; kept so
      // usage rows recorded under them stay attributed.
      retiredKeys: "TEXT",
      // Team the key belongs to (teams.id). A key with a team can use only that team's
      // provider connections (and the ones marked shared). NULL = no team.
      teamId: "TEXT",
      // Limits; NULL = unlimited. Tokens = input + output + cache creation (cache reads
      // are counted and shown, and charged only when the setting says so).
      limitDaily: "INTEGER",
      limitMonthly: "INTEGER",
      limitTotal: "INTEGER",
      limitRpm: "INTEGER",
      limitConcurrent: "INTEGER",
      // ISO time after which the key is refused (the key stays listed).
      expiresAt: "TEXT",
      // Set when the "expires in 7 days" notice went out, so it goes out once.
      expiryNotifiedAt: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)",
      "CREATE INDEX IF NOT EXISTS idx_ak_owner ON apiKeys(ownerUserId)",
      "CREATE INDEX IF NOT EXISTS idx_ak_team ON apiKeys(teamId)",
    ],
  },
  // A team owns provider connections (the connection carries teamId in its data) and has
  // members; its keys can reach only its own connections.
  teams: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      description: "TEXT",
      // Optional identity-provider group whose members are kept in the team at sign-in.
      idpGroup: "TEXT",
      createdAt: "TEXT NOT NULL",
      // Limits; NULL = unlimited. Tokens = input + output + cache creation (cache reads
      // are counted and shown, and charged only when the setting says so).
      limitDaily: "INTEGER",
      limitMonthly: "INTEGER",
      limitTotal: "INTEGER",
      limitRpm: "INTEGER",
      limitConcurrent: "INTEGER",
    },
  },
  // A person asks for a key; an administrator edits and approves or rejects it.
  keyRequests: {
    columns: {
      id: "TEXT PRIMARY KEY",
      userId: "TEXT NOT NULL",
      teamId: "TEXT",
      name: "TEXT NOT NULL",
      purpose: "TEXT",
      // What was asked for / what is granted: JSON { models: [], limits: {...}, expiresAt }
      wanted: "TEXT NOT NULL",
      granted: "TEXT",
      // pending | approved | rejected | cancelled
      status: "TEXT NOT NULL DEFAULT 'pending'",
      createdAt: "TEXT NOT NULL",
      decidedAt: "TEXT",
      decidedBy: "TEXT",
      decisionReason: "TEXT",
      keyId: "TEXT",
      // The key string is handed over once (claim); this is when.
      claimedAt: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_kr_status ON keyRequests(status, createdAt)",
      "CREATE INDEX IF NOT EXISTS idx_kr_user ON keyRequests(userId)",
    ],
  },
  // Usage counters, one row per (scope, id, period). scope: "key" | "team".
  // period: "d:YYYY-MM-DD" and "m:YYYY-MM" (UTC), "t" (total), "r:YYYY-MM-DDTHH:MM"
  // (requests admitted in that minute). Updated with atomic upserts, so every
  // instance sees the same numbers.
  quotaCounters: {
    columns: {
      scope: "TEXT NOT NULL",
      scopeId: "TEXT NOT NULL",
      period: "TEXT NOT NULL",
      tokens: "INTEGER NOT NULL DEFAULT 0",
      cacheRead: "INTEGER NOT NULL DEFAULT 0",
      requests: "INTEGER NOT NULL DEFAULT 0",
    },
    primaryKey: "PRIMARY KEY (scope, scopeId, period)",
  },
  // Open streams (max concurrent). A lease expires on its own if the instance that
  // took it dies before releasing it.
  quotaLeases: {
    columns: {
      id: "TEXT PRIMARY KEY",
      scope: "TEXT NOT NULL",
      scopeId: "TEXT NOT NULL",
      expiresAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ql_scope ON quotaLeases(scope, scopeId)"],
  },
  teamMembers: {
    columns: {
      teamId: "TEXT NOT NULL",
      userId: "TEXT NOT NULL",
      // "manual" (added by an administrator) or "idp" (follows the linked group)
      source: "TEXT NOT NULL DEFAULT 'manual'",
      createdAt: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (teamId, userId)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_tm_user ON teamMembers(userId)"],
  },
  // People who signed in through OIDC or SAML. The password login is not a user:
  // it stays the installation's break-glass administrator.
  users: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      subject: "TEXT NOT NULL",
      username: "TEXT",
      email: "TEXT",
      // 1 = the identity provider vouched for the address (OIDC email_verified). Only a
      // verified address can match an administrator rule.
      emailVerified: "INTEGER DEFAULT 0",
      name: "TEXT",
      role: "TEXT NOT NULL DEFAULT 'user'",
      // 1 = role was set by an administrator and is not recomputed from config.
      roleLocked: "INTEGER DEFAULT 0",
      disabled: "INTEGER DEFAULT 0",
      idpGroups: "TEXT",
      createdAt: "TEXT NOT NULL",
      lastLoginAt: "TEXT",
    },
    indexes: [
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_subject ON users(provider, subject)",
      "CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)",
    ],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
      // Who made the request (resolved from the API key when the row is saved).
      keyId: "TEXT",
      userId: "TEXT",
      teamId: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_user ON usageHistory(userId)",
      "CREATE INDEX IF NOT EXISTS idx_uh_team ON usageHistory(teamId)",
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
      // Request log metadata (additive; rows written before read as NULL and fall back
      // to `data`). Bodies live in `data` (bodyStore = 'db') or in an object store.
      apiKeyId: "TEXT",
      apiKeyName: "TEXT",
      ownerUserId: "TEXT",
      requestedModel: "TEXT",
      endpoint: "TEXT",
      httpStatus: "INTEGER",
      inputTokens: "INTEGER",
      outputTokens: "INTEGER",
      cachedTokens: "INTEGER",
      cacheCreationTokens: "INTEGER",
      reasoningTokens: "INTEGER",
      latencyMs: "INTEGER",
      ttftMs: "INTEGER",
      clientIp: "TEXT",
      userAgent: "TEXT",
      bodyStore: "TEXT",
      bodyKey: "TEXT",
      bodyBytes: "INTEGER",
      // Team of the key at the time of the request (apiKeys.teamId); NULL = no team.
      teamId: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_key_ts ON requestDetails(apiKeyId, timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_owner_ts ON requestDetails(ownerUserId, timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_team_ts ON requestDetails(teamId, timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
    ],
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}
