// Users, key ownership and the key routes, on every supported storage backend.
// SQLite always; PostgreSQL too when TEST_DATABASE_URL is set (each run uses its own schema).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const PG_URL = process.env.TEST_DATABASE_URL;
const backends = [{ name: "sqlite" }, ...(PG_URL ? [{ name: "postgres" }] : [])];
const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };

const sessions = {};
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async (token) => sessions[token] || null,
  verifyDashboardAuthToken: async (token) => !!sessions[token],
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "0123456789abcdef" }));

async function withSchema(fn) {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  try { return await fn(admin); } finally { await admin.end(); }
}

function req(token, { method = "GET", body, url = "http://localhost/api/x" } = {}) {
  const r = new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } });
  // Route handlers get a NextRequest; the cookie jar is all they use here.
  return Object.assign(r, { cookies: { get: (n) => (n === "auth_token" && token ? { value: token } : undefined) } });
}

describe.each(backends)("users and keys on $name", ({ name }) => {
  let tempDir, schema, adapter, db, repo, keysRoute, keyRoute, rotateRoute, meRoute, usersRoute, userRoute;
  let alice, bob, admin;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-users-"));
    process.env.DATA_DIR = tempDir;
    if (name === "postgres") {
      schema = `t_${randomBytes(4).toString("hex")}`;
      await withSchema((c) => c.query(`CREATE SCHEMA ${schema}`));
      const url = new URL(PG_URL);
      url.searchParams.set("options", `-c search_path=${schema}`);
      process.env.DATABASE_URL = url.toString();
    } else {
      delete process.env.DATABASE_URL;
    }
    delete global._dbAdapter;
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    repo = await import("@/lib/db/repos/usersRepo.js");
    adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    keysRoute = await import("@/app/api/keys/route.js");
    keyRoute = await import("@/app/api/keys/[id]/route.js");
    rotateRoute = await import("@/app/api/keys/[id]/rotate/route.js");
    meRoute = await import("@/app/api/me/route.js");
    usersRoute = await import("@/app/api/users/route.js");
    userRoute = await import("@/app/api/users/[id]/route.js");
    await db.updateSettings({ requireLogin: true, adminUsers: "boss" });
  });

  afterAll(async () => {
    try { await adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    if (name === "postgres") await withSchema((c) => c.query(`DROP SCHEMA ${schema} CASCADE`));
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("creates the users table and the new columns", async () => {
    expect((await adapter.tableColumns("users")).map((c) => c.toLowerCase())).toEqual(
      expect.arrayContaining(["id", "provider", "subject", "role", "rolelocked", "disabled", "idpgroups", "lastloginat"]));
    expect((await adapter.tableColumns("apiKeys")).map((c) => c.toLowerCase())).toEqual(expect.arrayContaining(["owneruserid", "retiredkeys"]));
    expect((await adapter.tableColumns("usageHistory")).map((c) => c.toLowerCase())).toEqual(expect.arrayContaining(["keyid", "userid"]));
  });

  it("provisions a user once, even when the same person signs in many times at once", async () => {
    const ident = { provider: "oidc", subject: "sub-alice", username: "alice", email: "alice@example.com", name: "Alice", groups: ["/eng"] };
    const results = await Promise.all(Array.from({ length: 12 }, () => repo.upsertSsoUser(ident)));
    expect(new Set(results.map((u) => u.id)).size).toBe(1);
    expect(await repo.countUsers()).toBe(1);
    alice = results[0];
    expect(alice).toMatchObject({ username: "alice", role: "user", roleLocked: false, disabled: false, groups: ["/eng"] });
    // A later sign-in refreshes the profile but keeps the id and the role decisions.
    await repo.updateUser(alice.id, { role: "user" });
    const again = await repo.upsertSsoUser({ ...ident, name: "Alice B", groups: ["/eng", "/ops"] });
    expect(again.id).toBe(alice.id);
    expect(again).toMatchObject({ name: "Alice B", roleLocked: true, groups: ["/eng", "/ops"] });
    await repo.updateUser(alice.id, { role: null });
    expect((await repo.getUserById(alice.id)).roleLocked).toBe(false);
    bob = await repo.upsertSsoUser({ provider: "oidc", subject: "sub-bob", username: "bob", email: "bob@example.com", name: "Bob", groups: [] });
    admin = await repo.upsertSsoUser({ provider: "oidc", subject: "sub-boss", username: "boss", email: "boss@example.com", name: "Boss", groups: [] });
    sessions["t-alice"] = { userId: alice.id, oidc: true };
    sessions["t-bob"] = { userId: bob.id, oidc: true };
    sessions["t-boss"] = { userId: admin.id, oidc: true };
    sessions["t-password"] = { authenticated: true };
  });

  it("users create keys for themselves and see only their own; admins see all", async () => {
    const a1 = await (await keysRoute.POST(req("t-alice", { method: "POST", body: { name: "alice laptop" } }))).json();
    await keysRoute.POST(req("t-bob", { method: "POST", body: { name: "bob laptop" } }));
    await keysRoute.POST(req("t-password", { method: "POST", body: { name: "shared ci" } }));
    const mine = await (await keysRoute.GET(req("t-alice"))).json();
    expect(mine.keys.map((k) => k.name)).toEqual(["alice laptop"]);
    expect(mine.keys[0].ownerUserId).toBe(alice.id);
    const all = await (await keysRoute.GET(req("t-boss"))).json();
    expect(all.keys.map((k) => k.name).sort()).toEqual(["alice laptop", "bob laptop", "shared ci"]);
    expect((await (await keysRoute.GET(req("t-password"))).json()).keys).toHaveLength(3);
    alice.keyId = a1.id;
    alice.key = a1.key;
  });

  it("a user cannot read, change, rotate or delete somebody else's key (404, as if it did not exist)", async () => {
    const bobKey = (await db.getApiKeys({ ownerUserId: bob.id }))[0];
    const params = { params: Promise.resolve({ id: bobKey.id }) };
    expect((await keyRoute.GET(req("t-alice"), params)).status).toBe(404);
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: false } }), params)).status).toBe(404);
    expect((await keyRoute.DELETE(req("t-alice", { method: "DELETE" }), params)).status).toBe(404);
    expect((await rotateRoute.POST(req("t-alice", { method: "POST" }), params)).status).toBe(404);
    expect((await db.getApiKeyById(bobKey.id)).isActive).toBe(true);
  });

  it("a user may switch their own key off, but not touch its allow-list or owner", async () => {
    const params = { params: Promise.resolve({ id: alice.keyId }) };
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { access: { restricted: true, allow: ["x/y"] } } }), params)).status).toBe(403);
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { ownerUserId: bob.id } }), params)).status).toBe(403);
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: false } }), params)).status).toBe(200);
    expect(await db.validateApiKey(alice.key)).toBe(false);
    await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: true } }), params);
    // An administrator can reassign it.
    expect((await keyRoute.PUT(req("t-boss", { method: "PUT", body: { ownerUserId: alice.id } }), params)).status).toBe(200);
  });

  it("self-service can be switched off: users can no longer create keys", async () => {
    await db.updateSettings({ userKeySelfService: false });
    expect((await keysRoute.POST(req("t-alice", { method: "POST", body: { name: "nope" } }))).status).toBe(403);
    expect((await keysRoute.POST(req("t-boss", { method: "POST", body: { name: "by admin" } }))).status).toBe(201);
    await db.updateSettings({ userKeySelfService: true });
  });

  it("rotation: the new string works, the old one is dead, history stays attributed", async () => {
    const res = await rotateRoute.POST(req("t-alice", { method: "POST" }), { params: Promise.resolve({ id: alice.keyId }) });
    const fresh = await res.json();
    expect(fresh.key).not.toBe(alice.key);
    expect(await db.validateApiKey(fresh.key)).toBe(true);
    expect(await db.validateApiKey(alice.key)).toBe(false);
    expect(await db.getKeyStringsOf(alice.id)).toEqual(expect.arrayContaining([fresh.key, alice.key]));
    expect(await db.resolveKeyIdentity(fresh.key)).toMatchObject({ keyId: alice.keyId, userId: alice.id, teamId: null });
    expect(await db.resolveKeyIdentity("sk-unknown")).toBeNull();
    alice.key = fresh.key;
  });

  it("usage is attributed to the key's owner and /api/me reports it", async () => {
    const tokens = { prompt_tokens: 100, completion_tokens: 40 };
    await db.saveRequestUsage({ provider: "claude", model: "claude-sonnet", apiKey: alice.key, endpoint: "/v1/messages", tokens, connectionId: "c1", timestamp: new Date().toISOString() });
    await db.saveRequestUsage({ provider: "claude", model: "claude-sonnet", apiKey: alice.key, endpoint: "/v1/messages", tokens, connectionId: "c1", timestamp: new Date(Date.now() + 1000).toISOString() });
    const bobKey = (await db.getApiKeys({ ownerUserId: bob.id }))[0];
    await db.saveRequestUsage({ provider: "claude", model: "claude-opus", apiKey: bobKey.key, endpoint: "/v1/messages", tokens, connectionId: "c1", timestamp: new Date().toISOString() });
    const me = await (await meRoute.GET(req("t-alice"))).json();
    expect(me.role).toBe("user");
    expect(me.usage.totals).toEqual({ requests: 2, promptTokens: 200, completionTokens: 80 });
    expect(Object.keys(me.usage.byModel)).toEqual(["claude-sonnet"]);
    const bobMe = await (await meRoute.GET(req("t-bob"))).json();
    expect(bobMe.usage.totals.requests).toBe(1);
    expect(bobMe.keys.map((k) => k.name)).toEqual(["bob laptop"]);
  });

  it("/api/me for the password login is an administrator without a user", async () => {
    const me = await (await meRoute.GET(req("t-password"))).json();
    expect(me).toMatchObject({ role: "admin", user: null, keys: [] });
    expect((await meRoute.GET(req(null))).status).toBe(401);
  });

  it("admin user management: list, change role, disable; effective role follows the rules", async () => {
    const list = await (await usersRoute.GET()).json();
    const byName = Object.fromEntries(list.users.map((u) => [u.username, u]));
    expect(byName.boss).toMatchObject({ effectiveRole: "admin", roleSource: "config" });
    expect(byName.alice).toMatchObject({ effectiveRole: "user", keyCount: 1 });
    const p = { params: Promise.resolve({ id: bob.id }) };
    const patched = await (await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: "admin" } }), p)).json();
    expect(patched.user).toMatchObject({ role: "admin", roleLocked: true });
    expect((await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: "root" } }), p)).status).toBe(400);
    const bobKey = (await db.getApiKeys({ ownerUserId: bob.id }))[0];
    expect(await db.validateApiKey(bobKey.key)).toBe(true);
    await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: null, disabled: true } }), p);
    expect(await repo.getUserById(bob.id)).toMatchObject({ roleLocked: false, disabled: true });
    // The keys of a disabled person stop working; they work again when the person is enabled.
    expect(await db.validateApiKey(bobKey.key)).toBe(false);
    await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { disabled: false } }), p);
    expect(await db.validateApiKey(bobKey.key)).toBe(true);
    await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { disabled: true } }), p);
    expect((await userRoute.GET(req("t-boss"), { params: Promise.resolve({ id: "nope" }) })).status).toBe(404);
    const detail = await (await userRoute.GET(req("t-boss"), { params: Promise.resolve({ id: alice.id }) })).json();
    expect(detail.keys).toHaveLength(1);
    expect(detail.usage.totals.requests).toBe(2);
  });

  it("a key an administrator switched off stays off: its owner cannot switch it back on", async () => {
    const k = (await db.getApiKeys({ ownerUserId: alice.id }))[0];
    const params = { params: Promise.resolve({ id: k.id }) };
    // isActive must be a real boolean ("false" is a truthy string)
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: "false" } }), params)).status).toBe(400);
    expect((await keyRoute.PUT(req("t-boss", { method: "PUT", body: { isActive: false } }), params)).status).toBe(200);
    expect((await db.getApiKeyById(k.id)).disabledByAdmin).toBe(true);
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: true } }), params)).status).toBe(403);
    expect(await db.validateApiKey(k.key)).toBe(false);
    expect((await keyRoute.PUT(req("t-boss", { method: "PUT", body: { isActive: true } }), params)).status).toBe(200);
    expect((await db.getApiKeyById(k.id)).disabledByAdmin).toBe(false);
    // the owner's own switch-off is theirs to undo
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: false } }), params)).status).toBe(200);
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: true } }), params)).status).toBe(200);
  });

  it("the last administrator who can sign in cannot be demoted or disabled", async () => {
    const before = await db.getSettings();
    await db.updateSettings({
      authMode: "oidc", oidcIssuerUrl: "https://idp.example", oidcClientId: "c", oidcClientSecret: "s",
      passwordLoginDisabled: true, adminUsers: "boss",
    });
    try {
      const boss = { params: Promise.resolve({ id: admin.id }) };
      const demote = await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: "user" } }), boss);
      expect(demote.status).toBe(409);
      expect((await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { disabled: true } }), boss)).status).toBe(409);
      expect((await repo.getUserById(admin.id))).toMatchObject({ disabled: false, roleLocked: false });
      // With a second enabled administrator the first may step down.
      const second = { params: Promise.resolve({ id: alice.id }) };
      expect((await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: "admin" } }), second)).status).toBe(200);
      expect((await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: "user" } }), boss)).status).toBe(200);
      await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: null } }), boss);
      await userRoute.PATCH(req("t-boss", { method: "PATCH", body: { role: null } }), second);
    } finally {
      await db.updateSettings({
        authMode: before.authMode ?? "password", oidcIssuerUrl: before.oidcIssuerUrl ?? "", oidcClientId: before.oidcClientId ?? "",
        oidcClientSecret: before.oidcClientSecret ?? "", passwordLoginDisabled: before.passwordLoginDisabled ?? false, adminUsers: "boss",
      });
    }
  });

  it("an unverified e-mail address cannot claim an administrator rule (end to end through sign-in provisioning)", async () => {
    const { identityFromOidc, provisionSsoUser } = await import("@/lib/auth/ssoUsers.js");
    const settings = { adminUsers: "ceo@corp.com" };
    const fake = await provisionSsoUser(identityFromOidc({ sub: "m-1", preferred_username: "mallory", email: "ceo@corp.com", email_verified: false }, settings, {}), settings, {});
    expect(fake.role).toBe("user");
    const real = await provisionSsoUser(identityFromOidc({ sub: "c-1", preferred_username: "carol", email: "ceo@corp.com", email_verified: true }, settings, {}), settings, {});
    expect(real.role).toBe("admin");
    // a failed userinfo call must not wipe the stored groups
    await provisionSsoUser(identityFromOidc({ sub: "g-1", preferred_username: "gina", groups: ["/ops"] }, settings, {}), settings, {});
    const kept = await provisionSsoUser(identityFromOidc({ sub: "g-1", preferred_username: "gina" }, settings, {}, { groupsKnown: false }), settings, {});
    expect(kept.user.groups).toEqual(["/ops"]);
    const cleared = await provisionSsoUser(identityFromOidc({ sub: "g-1", preferred_username: "gina" }, settings, {}), settings, {});
    expect(cleared.user.groups).toEqual([]);
  });
});
