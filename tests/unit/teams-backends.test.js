// Teams: membership, team-owned connections, key creation rules, and - the point of the
// feature - isolation in the account-selection loop (plain, fallback and combos).
// SQLite always; PostgreSQL too when TEST_DATABASE_URL is set.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const PG_URL = process.env.TEST_DATABASE_URL;
const backends = [{ name: "sqlite" }, ...(PG_URL ? [{ name: "postgres" }] : [])];
const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };

const sessions = {};
const chatCore = vi.hoisted(() => ({ fn: vi.fn(), failFirst: new Set() }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async (token) => sessions[token] || null,
  verifyDashboardAuthToken: async (token) => !!sessions[token],
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "0123456789abcdef" }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: (args) => chatCore.fn(args) }));

async function withSchema(fn) {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  try { return await fn(admin); } finally { await admin.end(); }
}

function req(token, { method = "GET", body, url = "http://localhost/api/x" } = {}) {
  const r = new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } });
  return Object.assign(r, { cookies: { get: (n) => (n === "auth_token" && token ? { value: token } : undefined) } });
}
const chatReq = (key, body) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
  body: JSON.stringify(body),
});

describe.each(backends)("teams on $name", ({ name }) => {
  let tempDir, schema, adapter, db, repo, handleChat, getProviderCredentials, wrapped;
  let teamsRoute, teamRoute, membersRoute, memberRoute, connTeamRoute, keysRoute, keyRoute, meRoute;
  const t = {}; // fixtures
  let alice, bob, carol;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-teams-"));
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
    const ctx = await import("@/sse/services/requestContext.js");
    handleChat = ctx.withRequestContext((await import("@/sse/handlers/chat.js")).handleChat);
    ({ getProviderCredentials } = await import("@/sse/services/auth.js"));
    // Runs `fn(excludeSet)` as the key would, inside the request context.
    wrapped = (key) => ctx.withRequestContext(async (_r, fn) => fn())(chatReq(key, {}), async () => null);
    teamsRoute = await import("@/app/api/teams/route.js");
    teamRoute = await import("@/app/api/teams/[id]/route.js");
    membersRoute = await import("@/app/api/teams/[id]/members/route.js");
    memberRoute = await import("@/app/api/teams/[id]/members/[userId]/route.js");
    connTeamRoute = await import("@/app/api/providers/[id]/team/route.js");
    keysRoute = await import("@/app/api/keys/route.js");
    keyRoute = await import("@/app/api/keys/[id]/route.js");
    meRoute = await import("@/app/api/me/route.js");
    await db.updateSettings({ requireLogin: true, adminUsers: "boss", comboStrategy: "fallback", fallbackStrategy: "fill-first" });
  }, 180000);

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

  const params = (o) => ({ params: Promise.resolve(o) });

  it("creates teams (unique names) and members; the admin routes work", async () => {
    const mk = async (body) => teamsRoute.POST(req("t-password", { method: "POST", body }));
    const a = await (await mk({ name: "Team A", idpGroup: "/teams/a" })).json();
    const b = await (await mk({ name: "Team B" })).json();
    t.A = a.team.id; t.B = b.team.id;
    expect((await mk({ name: "Team A" })).status).toBe(400);
    expect((await mk({ name: " " })).status).toBe(400);

    for (const [id, u] of [["alice", "alice"], ["bob", "bob"], ["carol", "carol"], ["boss", "boss"]]) {
      const user = await repo.upsertSsoUser({ provider: "oidc", subject: `sub-${id}`, username: u, email: `${u}@x.io`, name: u, groups: [] });
      sessions[`t-${id}`] = { userId: user.id, oidc: true };
      if (u === "alice") alice = user; if (u === "bob") bob = user; if (u === "carol") carol = user;
    }
    sessions["t-password"] = { authenticated: true };
    expect((await membersRoute.POST(req("t-password", { method: "POST", body: { userId: alice.id } }), params({ id: t.A }))).status).toBe(201);
    await membersRoute.POST(req("t-password", { method: "POST", body: { userId: bob.id } }), params({ id: t.B }));
    expect((await membersRoute.POST(req("t-password", { method: "POST", body: { userId: "nobody" } }), params({ id: t.A }))).status).toBe(404);
    const list = await (await teamsRoute.GET()).json();
    expect(list.teams.map((x) => [x.name, x.memberCount])).toEqual([["Team A", 1], ["Team B", 1]]);
  });

  it("a connection belongs to at most one team, or is shared on purpose", async () => {
    const mkConn = (nameStr) => db.createProviderConnection({ provider: "openai", authType: "apikey", name: nameStr, apiKey: `sk-${nameStr}`, isActive: true });
    t.cA = (await mkConn("acct-a")).id; t.cB = (await mkConn("acct-b")).id; t.cS = (await mkConn("acct-shared")).id; t.cN = (await mkConn("acct-none")).id;
    const put = (id, body) => connTeamRoute.PUT(req("t-password", { method: "PUT", body }), params({ id }));
    expect((await put(t.cA, { teamId: t.A })).status).toBe(200);
    expect((await put(t.cB, { teamId: t.B })).status).toBe(200);
    expect(await (await put(t.cS, { shared: true })).json()).toMatchObject({ teamId: null, shared: true });
    expect((await put(t.cA, { teamId: "missing" })).status).toBe(400);
    expect((await put("missing", { teamId: t.A })).status).toBe(404);
    // moving A's account to B takes it away from A: never two teams
    await put(t.cN, { teamId: t.A });
    await put(t.cN, { teamId: t.B });
    expect((await db.getProviderConnectionById(t.cN)).teamId).toBe(t.B);
    await put(t.cN, { teamId: null });
    const a = await db.getProviderConnectionById(t.cA);
    expect(a).toMatchObject({ teamId: t.A, teamShared: false });
  });

  it("key creation: a user needs a team once teams exist; one team is picked, several must be chosen", async () => {
    const create = (token, body) => keysRoute.POST(req(token, { method: "POST", body }));
    // carol is in no team: refused
    expect((await create("t-carol", { name: "c" })).status).toBe(403);
    // alice has one team: picked automatically
    const ak = await (await create("t-alice", { name: "alice key" })).json();
    expect(ak.teamId).toBe(t.A);
    // she cannot pick a team she is not in
    expect((await create("t-alice", { name: "x", teamId: t.B })).status).toBe(400);
    // two teams: must choose
    await membersRoute.POST(req("t-password", { method: "POST", body: { userId: alice.id } }), params({ id: t.B }));
    expect((await create("t-alice", { name: "ambiguous" })).status).toBe(400);
    const both = await (await create("t-alice", { name: "alice B key", teamId: t.B })).json();
    expect(both.teamId).toBe(t.B);
    await memberRoute.DELETE(req("t-password", { method: "DELETE" }), params({ id: t.B, userId: alice.id }));
    // removing her from B switched off her B key and she cannot switch it back on
    expect((await db.getApiKeyById(both.id)).isActive).toBe(false);
    expect((await keyRoute.PUT(req("t-alice", { method: "PUT", body: { isActive: true } }), params({ id: both.id }))).status).toBe(403);
    // admin creates keys for any team, or none
    const bk = await (await create("t-password", { name: "team B key", teamId: t.B })).json();
    const fk = await (await create("t-password", { name: "installation key" })).json();
    expect((await create("t-password", { name: "bad", teamId: "missing" })).status).toBe(400);
    t.keyA = ak.key; t.keyB = bk.key; t.keyNone = fk.key; t.keyAid = ak.id;
  });

  it("a team key reaches only its team's accounts and the shared ones, never another team's, also when falling back", async () => {
    const pickAll = async (key, provider = "openai", model = "gpt-x") => wrapped(key).then(async () => {
      const ctx = await import("@/sse/services/requestContext.js");
      return ctx.withRequestContext(async () => {
        const seen = [];
        const exclude = new Set();
        for (let i = 0; i < 10; i++) {
          const c = await getProviderCredentials(provider, exclude, model);
          if (!c || c.allRateLimited) break;
          seen.push(c.connectionId);
          exclude.add(c.connectionId);
        }
        return seen;
      })(chatReq(key, {}));
    });
    expect((await pickAll(t.keyA)).sort()).toEqual([t.cA, t.cS].sort());
    expect((await pickAll(t.keyB)).sort()).toEqual([t.cB, t.cS].sort());
    // installation key (no team): the unassigned and the shared accounts, none that a team owns
    expect((await pickAll(t.keyNone)).sort()).toEqual([t.cN, t.cS].sort());
    // no key at all behaves like the installation key
    expect((await pickAll(null)).sort()).toEqual([t.cN, t.cS].sort());
  });

  it("through the chat handler: plain request, account fallback and combos stay inside the team", async () => {
    const used = [];
    chatCore.fn.mockImplementation(async ({ connectionId }) => {
      used.push(connectionId);
      // the first account tried always fails with a rate limit, forcing a fallback
      if (used.length % 2 === 1) {
        return { success: false, status: 429, error: "rate limited", response: new Response(JSON.stringify({ error: "rate" }), { status: 429 }) };
      }
      return { success: true, response: new Response(JSON.stringify({ via: connectionId }), { status: 200 }) };
    });
    await db.createCombo({ name: "mix", models: ["openai/gpt-x", "openai/gpt-y"] });

    const run = async (key, model) => {
      used.length = 0;
      const res = await handleChat(chatReq(key, { model, messages: [{ role: "user", content: "hi" }] }));
      return { status: res.status, used: [...used], text: await res.text() };
    };

    const r1 = await run(t.keyA, "openai/gpt-x");
    expect(r1.status).toBe(200);
    expect(r1.used.every((id) => id === t.cA || id === t.cS)).toBe(true);
    expect(r1.used).toHaveLength(2); // one rate-limited account, then the other of its two

    const r2 = await run(t.keyB, "mix"); // combo
    expect(r2.used.every((id) => id === t.cB || id === t.cS)).toBe(true);
    expect(r2.used).not.toContain(t.cA);

    // when the team's own accounts are all rate limited the request fails; it never borrows team A's
    chatCore.fn.mockImplementation(async ({ connectionId }) => {
      used.push(connectionId);
      return { success: false, status: 429, error: "rate limited", response: new Response("{}", { status: 429 }) };
    });
    const r3 = await run(t.keyB, "openai/gpt-x");
    expect(r3.status).not.toBe(200);
    expect(r3.used.length).toBeGreaterThan(0);
    expect(r3.used.every((id) => id === t.cB || id === t.cS)).toBe(true);
  });

  it("a team without an account for the provider gets a clear 403", async () => {
    const team = await (await teamsRoute.POST(req("t-password", { method: "POST", body: { name: "Team Empty" } }))).json();
    const k = await (await keysRoute.POST(req("t-password", { method: "POST", body: { name: "empty team key", teamId: team.team.id } }))).json();
    chatCore.fn.mockClear();
    const res = await handleChat(chatReq(k.key, { model: "openai/gpt-x", messages: [{ role: "user", content: "hi" }] }));
    // the shared account is still there for it
    expect([200, 429, 503]).toContain(res.status);
    await connTeamRoute.PUT(req("t-password", { method: "PUT", body: { teamId: t.A } }), params({ id: t.cS }));
    chatCore.fn.mockClear();
    const res2 = await handleChat(chatReq(k.key, { model: "openai/gpt-x", messages: [{ role: "user", content: "hi" }] }));
    expect(res2.status).toBe(403);
    expect((await res2.json()).error.message).toMatch(/Team Empty.*no openai account/);
    expect(chatCore.fn).not.toHaveBeenCalled();
    await connTeamRoute.PUT(req("t-password", { method: "PUT", body: { shared: true } }), params({ id: t.cS }));
  });

  it("usage is recorded per team; /api/me shows a person their own teams only", async () => {
    const tokens = { prompt_tokens: 10, completion_tokens: 5 };
    await db.saveRequestUsage({ provider: "openai", model: "gpt-x", apiKey: t.keyA, endpoint: "/v1/chat/completions", tokens, connectionId: t.cA, timestamp: new Date().toISOString() });
    await db.saveRequestUsage({ provider: "openai", model: "gpt-x", apiKey: t.keyB, endpoint: "/v1/chat/completions", tokens, connectionId: t.cB, timestamp: new Date().toISOString() });
    const me = await (await meRoute.GET(req("t-alice"))).json();
    expect(me.teams.map((x) => x.name)).toEqual(["Team A"]);
    expect(me.teams[0].usage.totals.requests).toBe(1);
    expect(me.teams[0].providers).toEqual({ openai: 1 });
    expect(JSON.stringify(me)).not.toMatch(/acct-/); // account names are not exposed
    const detail = await (await teamRoute.GET(req("t-password"), params({ id: t.B }))).json();
    expect(detail.usage.totals.requests).toBe(1);
    expect(detail.connections.map((c) => c.id)).toEqual([t.cB]);
  });

  it("IdP group sync adds and removes only what it added", async () => {
    // team A follows the group "/teams/a"
    const signIn = (groups) => repo.upsertSsoUser({ provider: "oidc", subject: "sub-carol", username: "carol", email: "carol@x.io", name: "carol", groups });
    const { syncIdpMemberships } = db;
    await syncIdpMemberships(await signIn(["/teams/a"]));
    expect((await db.listMembers(t.A)).find((m) => m.userId === carol.id)).toMatchObject({ source: "idp" });
    await db.addMember(t.B, carol.id, "manual");
    await syncIdpMemberships(await signIn(["/other"]));
    expect(await db.isMember(t.A, carol.id)).toBe(false);   // followed the group out
    expect(await db.isMember(t.B, carol.id)).toBe(true);    // manual: kept
    // an administrator making an idp member permanent survives the group
    await syncIdpMemberships(await signIn(["teams/a"]));    // leading slash optional
    expect(await db.isMember(t.A, carol.id)).toBe(true);
    await db.addMember(t.A, carol.id, "manual");
    await syncIdpMemberships(await signIn([]));
    expect(await db.isMember(t.A, carol.id)).toBe(true);
  });

  it("a failed groups lookup (groups unknown) keeps IdP memberships; an empty list removes them", async () => {
    const { provisionSsoUser } = await import("@/lib/auth/ssoUsers.js");
    const ident = (groups) => ({ provider: "oidc", subject: "sub-dave", username: "dave", email: "dave@x.io", emailVerified: true, name: "dave", groups });
    const joined = await provisionSsoUser(ident(["/teams/a"]), {}, {});
    expect(await db.isMember(t.A, joined.user.id)).toBe(true);
    await provisionSsoUser(ident(null), {}, {});             // userinfo was down this time
    expect(await db.isMember(t.A, joined.user.id)).toBe(true);
    expect((await repo.getUserById(joined.user.id)).groups).toEqual(["/teams/a"]);
    await provisionSsoUser(ident([]), {}, {});               // really no groups any more
    expect(await db.isMember(t.A, joined.user.id)).toBe(false);
  });

  it("a switched-off key does not pick its team's accounts (also where key validation is skipped)", async () => {
    const ctx = await import("@/sse/services/requestContext.js");
    const teamOf = async (key) => ctx.withRequestContext(async () => ctx.getRequestContext().teamId)(chatReq(key, {}));
    expect(await teamOf(t.keyA)).toBe(t.A);
    await db.updateApiKey(t.keyAid, { isActive: false });
    expect(await teamOf(t.keyA)).toBeNull();
    await db.updateApiKey(t.keyAid, { isActive: true });
    expect(await teamOf(t.keyA)).toBe(t.A);
  });

  it("deleting a team switches its keys off and releases its accounts", async () => {
    expect((await teamRoute.DELETE(req("t-password", { method: "DELETE" }), params({ id: t.A }))).status).toBe(200);
    expect(await db.validateApiKey(t.keyA)).toBe(false);
    expect((await db.getApiKeyById(t.keyAid)).teamId).toBe(t.A); // still tied to the dead team, not "no team"
    expect((await db.getProviderConnectionById(t.cA)).teamId).toBeNull();
    expect((await teamRoute.GET(req("t-password"), params({ id: t.A }))).status).toBe(404);
  });
});
