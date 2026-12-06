// Key requests: request -> edit -> approve/reject, the key handed over once, and the
// notification webhook. SQLite always; PostgreSQL too when TEST_DATABASE_URL is set.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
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
  return Object.assign(r, { cookies: { get: (n) => (n === "auth_token" && token ? { value: token } : undefined) } });
}
const p = (o) => ({ params: Promise.resolve(o) });

describe.each(backends)("key requests on $name", ({ name }) => {
  let tempDir, schema, adapter, db, repo, events;
  let mine, meRoute, keysRoute, adminList, adminOne, approveRoute, rejectRoute, claimRoute, withdrawRoute, settingsRoute, notifyTest;
  let alice, bob, team;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-kr-"));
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
    mine = await import("@/app/api/me/key-requests/route.js");
    withdrawRoute = await import("@/app/api/me/key-requests/[id]/route.js");
    claimRoute = await import("@/app/api/me/key-requests/[id]/claim/route.js");
    meRoute = await import("@/app/api/me/route.js");
    keysRoute = await import("@/app/api/keys/route.js");
    adminList = await import("@/app/api/key-requests/route.js");
    adminOne = await import("@/app/api/key-requests/[id]/route.js");
    approveRoute = await import("@/app/api/key-requests/[id]/approve/route.js");
    rejectRoute = await import("@/app/api/key-requests/[id]/reject/route.js");
    settingsRoute = await import("@/app/api/settings/route.js");
    notifyTest = await import("@/app/api/notify/test/route.js");
    const { onNotify } = await import("@/lib/notify/events.js");
    events = [];
    onNotify((e) => events.push(e));
    await db.updateSettings({ requireLogin: true, adminUsers: "boss" });
    const mk = async (u) => {
      const user = await repo.upsertSsoUser({ provider: "oidc", subject: `sub-${u}`, username: u, email: `${u}@x.io`, name: u.toUpperCase(), groups: [] });
      sessions[`t-${u}`] = { userId: user.id, oidc: true };
      return user;
    };
    alice = await mk("alice"); bob = await mk("bob"); await mk("boss");
    sessions["t-password"] = { authenticated: true };
    team = await db.createTeam({ name: "Platform" });
    await db.addMember(team.id, alice.id);
  }, 120000);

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

  const ask = (token, body) => mine.POST(req(token, { method: "POST", body }));
  const base = { name: "alice laptop", purpose: "Claude Code on my laptop", models: ["claude-sonnet"], limits: { dailyTokens: 500000, rpm: 30 }, expiresAt: "2099-01-01" };
  let reqId;

  it("validates a request and puts it in the requester's team", async () => {
    expect((await ask("t-alice", { ...base, name: "" })).status).toBe(400);
    expect((await ask("t-alice", { ...base, purpose: "x" })).status).toBe(400);
    expect((await ask("t-alice", { ...base, limits: { rpm: 0 } })).status).toBe(400);
    expect((await ask("t-alice", { ...base, expiresAt: "2001-01-01" })).status).toBe(400);
    expect((await ask("t-bob", base)).status).toBe(403);                       // bob is in no team yet
    expect((await ask("t-password", base)).status).toBe(400);                  // the password login is not a person
    expect((await ask(null, base)).status).toBe(401);
    events.length = 0;
    const res = await ask("t-alice", base);
    expect(res.status).toBe(201);
    const { request: created } = await res.json();
    reqId = created.id;
    expect(created).toMatchObject({ status: "pending", teamId: team.id, name: "alice laptop", userId: alice.id });
    expect(events.find((e) => e.type === "keyRequest.created")).toMatchObject({ userName: "ALICE", name: "alice laptop", teamId: team.id });
  });

  it("people see only their own requests; the queue is for administrators", async () => {
    const mineList = await (await mine.GET(req("t-alice"))).json();
    expect(mineList.requests.map((r) => r.id)).toEqual([reqId]);
    expect(mineList.requests[0].teamName).toBe("Platform");
    await db.addMember(team.id, bob.id);
    expect((await (await mine.GET(req("t-bob"))).json()).requests).toEqual([]);
    const queue = await (await adminList.GET(req("t-boss", { url: "http://localhost/api/key-requests?status=pending" }))).json();
    expect(queue.requests).toHaveLength(1);
    expect(queue.requests[0]).toMatchObject({ userName: "ALICE", teamName: "Platform" });
    // someone else cannot withdraw it; the owner can withdraw a second one
    expect((await withdrawRoute.DELETE(req("t-bob", { method: "DELETE" }), p({ id: reqId }))).status).toBe(404);
    const second = (await (await ask("t-alice", { ...base, name: "temp" })).json()).request;
    expect((await withdrawRoute.DELETE(req("t-alice", { method: "DELETE" }), p({ id: second.id }))).status).toBe(200);
    expect((await withdrawRoute.DELETE(req("t-alice", { method: "DELETE" }), p({ id: second.id }))).status).toBe(404);
  });

  it("an administrator edits the terms, then approves: the key belongs to the person and the team, with the granted limits", async () => {
    const edit = await adminOne.PATCH(req("t-boss", { method: "PATCH", body: { name: "alice laptop (approved)", limits: { dailyTokens: 200000 }, models: ["claude-sonnet", "claude-haiku"] } }), p({ id: reqId }));
    expect((await edit.json()).request.wanted.limits).toEqual({ dailyTokens: 200000, rpm: 30 });
    expect((await adminOne.PATCH(req("t-boss", { method: "PATCH", body: { limits: { rpm: -1 } } }), p({ id: reqId }))).status).toBe(400);
    events.length = 0;
    const res = await approveRoute.POST(req("t-boss", { method: "POST", body: {} }), p({ id: reqId }));
    expect(res.status).toBe(200);
    const approved = (await res.json()).request;
    expect(approved).toMatchObject({ status: "approved", decidedBy: "BOSS", claimed: false });
    const key = await db.getApiKeyById(approved.keyId);
    expect(key).toMatchObject({ name: "alice laptop (approved)", ownerUserId: alice.id, teamId: team.id, isActive: true });
    expect(key.limits).toMatchObject({ dailyTokens: 200000, rpm: 30 });
    expect(key.limits.expiresAt).toMatch(/^2099-01-01/);
    expect(key.access).toEqual({ restricted: true, allow: ["claude-sonnet", "claude-haiku"] });
    expect(events.find((e) => e.type === "keyRequest.approved")).toMatchObject({ userName: "ALICE", teamName: "Platform", decidedBy: "BOSS" });
    // a second approval is refused
    expect((await approveRoute.POST(req("t-boss", { method: "POST", body: {} }), p({ id: reqId }))).status).toBe(409);
    // the editor refuses a decided request too
    expect((await adminOne.PATCH(req("t-boss", { method: "PATCH", body: { name: "x" } }), p({ id: reqId }))).status).toBe(404);
  });

  it("the person gets the outcome in the dashboard and the key string once", async () => {
    const list = (await (await mine.GET(req("t-alice"))).json()).requests;
    expect(list.find((r) => r.id === reqId)).toMatchObject({ status: "approved", claimed: false });
    expect(JSON.stringify(list)).not.toMatch(/sk-/);               // never in the list
    expect((await claimRoute.POST(req("t-bob", { method: "POST" }), p({ id: reqId }))).status).toBe(404); // not bob's
    const first = await claimRoute.POST(req("t-alice", { method: "POST" }), p({ id: reqId }));
    expect(first.status).toBe(200);
    const { key } = await first.json();
    expect(key).toMatch(/^sk-/);
    expect(await db.validateApiKey(key)).toBe(true);
    expect((await claimRoute.POST(req("t-alice", { method: "POST" }), p({ id: reqId }))).status).toBe(404); // once
    // later lists show it masked
    const listed = await (await keysRoute.GET(req("t-alice"))).json();
    expect(listed.keys[0].key).not.toBe(key);
    expect(listed.keys[0]).toMatchObject({ masked: true });
    const me = await (await meRoute.GET(req("t-alice"))).json();
    expect(me.keys[0].key).toMatch(/…/);
    // an administrator still sees the real string
    expect((await (await keysRoute.GET(req("t-boss"))).json()).keys.find((k) => k.id === listed.keys[0].id).key).toBe(key);
  });

  it("two administrators approving at once create one key", async () => {
    const r = (await (await ask("t-alice", { ...base, name: "race" })).json()).request;
    const results = await Promise.all([1, 2, 3].map(() => approveRoute.POST(req("t-boss", { method: "POST", body: {} }), p({ id: r.id }))));
    expect(results.map((x) => x.status).sort()).toEqual([200, 409, 409]);
    expect((await db.getApiKeys({ ownerUserId: alice.id })).filter((k) => k.name === "race")).toHaveLength(1);
  });

  it("rejecting needs a reason, which the person reads; the pending cap protects the queue", async () => {
    const r = (await (await ask("t-bob", { ...base, name: "bob key" })).json()).request;
    expect((await rejectRoute.POST(req("t-boss", { method: "POST", body: {} }), p({ id: r.id }))).status).toBe(400);
    events.length = 0;
    const res = await rejectRoute.POST(req("t-boss", { method: "POST", body: { reason: "Use the team key instead" } }), p({ id: r.id }));
    expect((await res.json()).request).toMatchObject({ status: "rejected", decisionReason: "Use the team key instead" });
    expect(events.find((e) => e.type === "keyRequest.rejected")).toMatchObject({ reason: "Use the team key instead" });
    const theirs = (await (await mine.GET(req("t-bob"))).json()).requests[0];
    expect(theirs).toMatchObject({ status: "rejected", decisionReason: "Use the team key instead" });
    expect((await rejectRoute.POST(req("t-boss", { method: "POST", body: { reason: "again" } }), p({ id: r.id }))).status).toBe(409);
    expect((await approveRoute.POST(req("t-boss", { method: "POST", body: {} }), p({ id: r.id }))).status).toBe(409);
    expect((await rejectRoute.POST(req("t-boss", { method: "POST", body: { reason: "x" } }), p({ id: "nope" }))).status).toBe(404);
    for (let i = 0; i < 10; i++) await ask("t-bob", { ...base, name: `spam ${i}` });
    expect((await ask("t-bob", { ...base, name: "one too many" })).status).toBe(429);
    const history = await (await adminList.GET(req("t-boss", { url: "http://localhost/api/key-requests?status=rejected" }))).json();
    expect(history.requests.map((x) => x.name)).toEqual(["bob key"]);
  });

  it("approval refuses a requester who left the requested team, and withdrawing does not dodge the hourly cap", async () => {
    const carol = await repo.upsertSsoUser({ provider: "oidc", subject: "sub-carol", username: "carol", email: "carol@x.io", name: "CAROL", groups: [] });
    sessions["t-carol"] = { userId: carol.id, oidc: true };
    await db.addMember(team.id, carol.id);
    const r = (await (await ask("t-carol", { ...base, name: "carol key" })).json()).request;
    await db.removeMember(team.id, carol.id);
    const refused = await approveRoute.POST(req("t-boss", { method: "POST", body: {} }), p({ id: r.id }));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/no longer a member/);
    expect((await db.getApiKeys({ ownerUserId: carol.id })).filter((k) => k.name === "carol key")).toHaveLength(0);
    // an administrator who picks another team on purpose decides that
    const other = await db.createTeam({ name: "Other" });
    expect((await approveRoute.POST(req("t-boss", { method: "POST", body: { teamId: other.id } }), p({ id: r.id }))).status).toBe(200);

    // create-and-withdraw frees the pending slot each time but not the hourly cap
    await db.addMember(team.id, carol.id);
    let blocked = 0;
    for (let i = 0; i < 25; i++) {
      const res = await ask("t-carol", { ...base, name: `flap ${i}` });
      if (res.status === 429) { blocked++; continue; }
      const id = (await res.json()).request.id;
      await withdrawRoute.DELETE(req("t-carol", { method: "DELETE" }), p({ id }));
    }
    expect(blocked).toBeGreaterThan(0);
  });

  it("keys that expire within a week are announced once, and again after the date is changed", async () => {
    const { announceExpiringKeys } = await import("@/lib/notify/index.js");
    const soon = await db.createApiKey("expiring", "0123456789abcdef", { ownerUserId: alice.id, teamId: team.id });
    const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();
    await db.updateApiKey(soon.id, { limits: { expiresAt: inDays(3) } });
    const far = await db.createApiKey("far", "0123456789abcdef");
    await db.updateApiKey(far.id, { limits: { expiresAt: inDays(60) } });
    events.length = 0;
    expect(await announceExpiringKeys()).toBe(1);
    expect(events.filter((e) => e.type === "key.expiring")).toHaveLength(1);
    expect(events.find((e) => e.type === "key.expiring")).toMatchObject({ keyName: "expiring", ownerUserId: alice.id, teamId: team.id });
    expect(await announceExpiringKeys()).toBe(0);                          // once
    // The limits form sends the whole set on every save: an unchanged date must not re-arm the notice.
    const sameDate = (await db.getApiKeyById(soon.id)).limits.expiresAt;
    await db.updateApiKey(soon.id, { limits: { dailyTokens: 5000, expiresAt: sameDate } });
    expect(await announceExpiringKeys()).toBe(0);
    await db.updateApiKey(soon.id, { limits: { expiresAt: inDays(5) } });  // new date: announce again
    expect(await announceExpiringKeys()).toBe(1);
    // parallel sweeps (two instances) still announce a key once
    const other = await db.createApiKey("race-expiry", "0123456789abcdef");
    await db.updateApiKey(other.id, { limits: { expiresAt: inDays(2) } });
    const counts = await Promise.all([1, 2, 3, 4].map(() => announceExpiringKeys()));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("the webhook receives a {text} message for the events, and the setting is validated", async () => {
    const got = [];
    const server = http.createServer((rq, rs) => {
      let b = "";
      rq.on("data", (c) => (b += c));
      rq.on("end", () => { got.push({ method: rq.method, type: rq.headers["content-type"], body: JSON.parse(b) }); rs.end("ok"); });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}/hooks/abc`;
    try {
      expect((await settingsRoute.PATCH(req("t-boss", { method: "PATCH", body: { notifyWebhookUrl: "ftp://nope" } }))).status).toBe(400);
      expect((await settingsRoute.PATCH(req("t-boss", { method: "PATCH", body: { notifyWebhookUrl: url } }))).status).toBe(200);
      const { startWebhookTransport } = await import("@/lib/notify/webhook.js");
      const { emit } = await import("@/lib/notify/events.js");
      startWebhookTransport();
      emit({ type: "keyRequest.created", userName: "ALICE", teamName: "Platform", name: "laptop", purpose: "Claude Code", models: ["claude-sonnet"], limits: { dailyTokens: 1000 } });
      emit({ type: "quota.threshold", percent: 80, label: "daily token limit", scope: "key", scopeName: "laptop", used: 800, limit: 1000, resetAt: "2026-12-07T00:00:00.000Z" });
      await vi.waitFor(() => expect(got.length).toBe(2), { timeout: 5000 });
      expect(got.every((g) => g.method === "POST" && /json/.test(g.type))).toBe(true);
      const texts = got.map((g) => g.body.text).sort();
      expect(texts.some((t) => /New key request from `ALICE` \(team `Platform`\): `laptop`/.test(t) && /Wants:.*1,000 tokens\/day/.test(t))).toBe(true);
      expect(texts.some((t) => /Key `laptop` is at 80% of its `daily token limit` \(800 of 1,000 tokens\)/.test(t))).toBe(true);
      expect((await notifyTest.POST()).status).toBe(200);
      await vi.waitFor(() => expect(got.length).toBe(3));
    } finally {
      await settingsRoute.PATCH(req("t-boss", { method: "PATCH", body: { notifyWebhookUrl: "" } }));
      await new Promise((r) => server.close(r));
    }
  });
});

describe("webhook text from people", () => {
  it("cannot notify channels, make links or fake lines", async () => {
    const { formatEvent, safeText } = await import("../../src/lib/notify/webhook.js");
    const text = formatEvent({
      type: "keyRequest.created",
      userName: "@all hello",
      name: "[click](http://evil.example) <!channel> <@U123> @here @channel",
      purpose: "line one\n:rotating_light: **fake alert** posted by the gateway\r\n> quote",
      teamName: "`team`",
      models: ["a|b"],
      limits: {},
    });
    expect(text).not.toMatch(/@(all|here|channel)(?!\u200b)/);
    expect(text).not.toContain("<!channel>");
    expect(text).not.toContain("<@U123>");
    expect(text.split("\n").filter((l) => l.startsWith(":rotating_light:") || l.startsWith(">"))).toEqual([]);
    expect(text.split("\n").length).toBe(3); // headline, Purpose, Wants
    // every typed value is inside a code span, so the link syntax does not render
    expect(text).toMatch(/: `\[click\]\(http:\/\/evil\.example\) \u2039!channel\u203a/);
    expect(safeText("a".repeat(500), 50).length).toBeLessThanOrEqual(52);
    expect(safeText("")).toBe("");
  });

  it("does not follow a redirect to another host", async () => {
    const { postWebhook } = await import("../../src/lib/notify/webhook.js");
    const f = vi.fn(async () => ({ ok: false, status: 302 }));
    const r = await postWebhook("http://x", "t", { fetchImpl: f, retries: 0 });
    expect(r.ok).toBe(false);
    expect(f.mock.calls[0][1].redirect).toBe("manual");
  });
});

describe("webhook delivery", () => {
  it("retries a server error, gives up on a client error, reports failure without throwing", async () => {
    const { postWebhook, formatEvent, isValidWebhookUrl } = await import("../../src/lib/notify/webhook.js");
    const calls = [];
    const flaky = vi.fn(async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: calls.length >= 3, status: calls.length >= 3 ? 200 : 503 }; });
    expect(await postWebhook("http://x", "hello", { fetchImpl: flaky })).toMatchObject({ ok: true });
    expect(calls).toEqual([{ text: "hello" }, { text: "hello" }, { text: "hello" }]);
    const forbidden = vi.fn(async () => ({ ok: false, status: 403 }));
    expect((await postWebhook("http://x", "t", { fetchImpl: forbidden })).ok).toBe(false);
    expect(forbidden).toHaveBeenCalledTimes(1);
    const down = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    expect(await postWebhook("http://x", "t", { fetchImpl: down, retries: 1 })).toEqual({ ok: false, error: "ECONNREFUSED" });
    expect(isValidWebhookUrl("https://chat.example.com/hooks/x")).toBe(true);
    expect(isValidWebhookUrl("javascript:alert(1)")).toBe(false);
    expect(formatEvent({ type: "keyRequest.rejected", name: "k", userName: "A", decidedBy: "B", reason: "no" })).toBe(':no_entry: Key request `k` from `A` rejected by `B`: `no`');
    expect(formatEvent({ type: "key.expiring", keyName: "k", expiresAt: "2026-12-13T00:00:00Z" })).toContain("`k`");
    expect(formatEvent({ type: "key.expiring", keyName: "k", expiresAt: "2026-12-13T00:00:00Z" }, { baseUrl: "https://gw.example.com/" })).toContain("https://gw.example.com/dashboard/endpoint");
  });
});
