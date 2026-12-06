// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { upsertSql } from "./helpers/upsert.js";
import { eachSerial } from "./helpers/serial.js";
import { keyAccessFromColumns, keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

const KV_UPSERT = upsertSql("kv", ["scope", "key", "value"]);

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey,
  rotateApiKey, getKeyStringsOf, resolveKeyIdentity, claimExpiringKeys,
} from "./repos/apiKeysRepo.js";

// Users (OIDC/SAML sign-ins)
export {
  getUserById, getUserBySubject, listUsers, countUsers, upsertSsoUser, updateUser,
} from "./repos/usersRepo.js";

// Key requests
export {
  createKeyRequest, getKeyRequest, listKeyRequests, countPendingKeyRequests, cancelKeyRequest,
  approveKeyRequest, rejectKeyRequest, editKeyRequest, claimKeyRequest,
} from "./repos/keyRequestsRepo.js";

// Teams
export {
  listTeams, countTeams, getTeamById, createTeam, updateTeam, deleteTeam,
  listMembers, getTeamsOfUser, isMember, addMember, removeMember, syncIdpMemberships,
  assignConnection, listTeamConnections,
} from "./repos/teamsRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData,
  appendRequestLog, getRecentLogs,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
  getDistinctApiKeys, getDistinctModels, getRequestLogStats, registerRequestLogObserver, flushRequestLogs,
} from "./repos/requestDetailsRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: (await db.all(`SELECT * FROM providerConnections`)).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    providerNodes: (await db.all(`SELECT * FROM providerNodes`)).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: (await db.all(`SELECT * FROM proxyPools`)).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: (await db.all(`SELECT * FROM apiKeys`)).map((r) => ({ id: r.id, key: r.key, name: r.name, machineId: r.machineId, isActive: r.isActive === 1, createdAt: r.createdAt, access: keyAccessFromColumns(r.accessRestricted, r.accessAllow) })),
    combos: (await db.all(`SELECT * FROM combos`)).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
  };

  for (const r of await db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of await db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of await db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of await db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

const WIPE_STATEMENTS = [
  `DELETE FROM settings`,
  `DELETE FROM providerConnections`,
  `DELETE FROM providerNodes`,
  `DELETE FROM proxyPools`,
  `DELETE FROM apiKeys`,
  `DELETE FROM combos`,
  `DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing')`,
];

const stamp = (v) => v || new Date().toISOString();
const SETTINGS_UPSERT = `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`;
const CONNECTION_UPSERT = upsertSql("providerConnections", ["id", "provider", "authType", "name", "email", "priority", "isActive", "data", "createdAt", "updatedAt"]);
const NODE_UPSERT = upsertSql("providerNodes", ["id", "type", "name", "data", "createdAt", "updatedAt"]);
const POOL_UPSERT = upsertSql("proxyPools", ["id", "isActive", "testStatus", "data", "createdAt", "updatedAt"]);
const KEY_UPSERT = upsertSql("apiKeys", ["id", "key", "name", "machineId", "isActive", "createdAt", "accessRestricted", "accessAllow"]);
const COMBO_UPSERT = upsertSql("combos", ["id", "name", "kind", "models", "createdAt", "updatedAt"]);

function connectionRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  return [CONNECTION_UPSERT, [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), stamp(createdAt), stamp(updatedAt)]];
}

function nodeRow(n) {
  const { id, type, name, createdAt, updatedAt, ...rest } = n;
  return [NODE_UPSERT, [id, type || null, name || null, stringifyJson(rest), stamp(createdAt), stamp(updatedAt)]];
}

function poolRow(p) {
  const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
  return [POOL_UPSERT, [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), stamp(createdAt), stamp(updatedAt)]];
}

function apiKeyRow(k) {
  // Per-key access: a backup without `access` (older version) restores
  // unrestricted, exactly as before; a malformed `access` is refused.
  let access = KEY_ACCESS_UNRESTRICTED;
  if (k.access !== undefined) {
    const checked = validateKeyAccessInput(k.access);
    if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
    access = checked.value;
  }
  const cols = keyAccessToColumns(access);
  return [KEY_UPSERT, [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, stamp(k.createdAt), cols.accessRestricted, cols.accessAllow]];
}

function comboRow(c) {
  return [COMBO_UPSERT, [c.id, c.name, c.kind || null, stringifyJson(c.models || []), stamp(c.createdAt), stamp(c.updatedAt)]];
}

const kvRow = (scope, key, value) => [KV_UPSERT, [scope, key, stringifyJson(value)]];

/** Every statement an import runs after the wipe, validated up front (a bad payload throws before anything is written). */
function planImport(payload) {
  return [
    ...(payload.settings ? [[SETTINGS_UPSERT, [stringifyJson(payload.settings)]]] : []),
    ...(payload.providerConnections || []).map(connectionRow),
    ...(payload.providerNodes || []).map(nodeRow),
    ...(payload.proxyPools || []).map(poolRow),
    ...(payload.apiKeys || []).map(apiKeyRow),
    ...(payload.combos || []).map(comboRow),
    ...Object.entries(payload.modelAliases || {}).map(([a, m]) => kvRow("modelAliases", a, m)),
    ...(payload.customModels || []).map((m) => kvRow("customModels", `${m.providerAlias}|${m.id}|${m.type || "llm"}`, m)),
    ...Object.entries(payload.mitmAlias || {}).map(([tool, mappings]) => kvRow("mitmAlias", tool, mappings || {})),
    ...Object.entries(payload.pricing || {}).map(([provider, models]) => kvRow("pricing", provider, models || {})),
  ];
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const plan = planImport(payload);
  const db = await getAdapter();

  // One transaction: wipe all tables (keep _meta), then the rows, in order.
  await db.transaction(async () => {
    await eachSerial(WIPE_STATEMENTS, (sql) => db.run(sql));
    await eachSerial(plan, ([sql, params]) => db.run(sql, params));
  });

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
