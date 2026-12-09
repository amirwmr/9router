// The PostgreSQL adapter against a scripted stand-in for node-postgres: pool, transactions,
// savepoints, advisory locks, leadership, LISTEN/NOTIFY and its reconnect. The real server is
// covered by the cluster tests that run when DATABASE_URL points at one.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const state = vi.hoisted(() => ({ clients: [], pools: [], script: null, connectError: null, typesParser: vi.fn(() => "default") }));

vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeClient extends EventEmitter {
    constructor(config) {
      super();
      this.config = config;
      this.queries = [];
      this.ended = false;
      this.released = null;
      state.clients.push(this);
    }
    async connect() { if (state.connectError) throw state.connectError; }
    async query(q, values) {
      const text = typeof q === "string" ? q : q.text;
      this.queries.push({ text, values: values ?? q.values });
      return state.script ? state.script(text, this) : { rows: [], rowCount: 0 };
    }
    async end() { this.ended = true; this.emit("end"); }
    release(broken) { this.released = broken; }
  }
  class FakePool extends EventEmitter {
    constructor(config) { super(); this.config = config; this.queries = []; this.ended = false; this.clients = []; state.pools.push(this); }
    async query(q, values) {
      const text = typeof q === "string" ? q : q.text;
      this.queries.push({ text, values: values ?? q.values });
      return state.script ? state.script(text, this) : { rows: [], rowCount: 0 };
    }
    async connect() { const c = new FakeClient(this.config); this.clients.push(c); return c; }
    async end() { this.ended = true; }
  }
  return { default: { Pool: FakePool, Client: FakeClient, types: { getTypeParser: state.typesParser } } };
});

const { createPostgresAdapter, LockTimeoutError } = await import("@/lib/db/adapters/postgresAdapter.js");

const URL_ = "postgres://u:secret@db.example:5432/app";
let opened = [];
async function open(url = URL_) {
  const adapter = await createPostgresAdapter(url);
  opened.push(adapter);
  return adapter;
}

beforeEach(() => {
  state.clients.length = 0;
  state.pools.length = 0;
  state.script = null;
  state.connectError = null;
  opened = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  for (const a of opened) await a.close().catch(() => {});
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.DATABASE_POOL_MAX;
  delete process.env.PGSSLROOTCERT;
  delete process.env.PGSSLMODE;
  delete process.env.DATABASE_APPLICATION_NAME;
});

describe("pool configuration and start", () => {
  it("reads the pool size and application name from the environment", async () => {
    process.env.DATABASE_POOL_MAX = "7";
    process.env.DATABASE_APPLICATION_NAME = "gateway-a";
    await open();
    expect(state.pools[0].config).toMatchObject({ connectionString: URL_, max: 7, application_name: "gateway-a" });
  });

  it("falls back to the defaults for a missing or bad number", async () => {
    process.env.DATABASE_POOL_MAX = "zero";
    await open();
    expect(state.pools[0].config.max).toBe(10);
    expect(state.pools[0].config.application_name).toBe("9router");
  });

  it("parses BIGINT and NUMERIC as numbers and leaves other types to node-postgres", async () => {
    await open();
    const { types } = state.pools[0].config;
    expect(types.getTypeParser(20)("42")).toBe(42);
    expect(types.getTypeParser(1700)("1.5")).toBe(1.5);
    types.getTypeParser(25, "text");
    expect(state.typesParser).toHaveBeenCalledWith(25, "text");
  });

  it("passes the CA bundle of PGSSLROOTCERT in the URL unless TLS is switched off", async () => {
    // node-postgres lets the parsed URL override an ssl object, so the CA travels as sslrootcert.
    const file = "/etc/pg-ca/ca.crt";
    process.env.PGSSLROOTCERT = file;
    await open(`${URL_}?sslmode=require`);
    expect(state.pools[0].config.connectionString)
      .toBe(`${URL_}?sslmode=require&sslrootcert=${encodeURIComponent(file)}`);
    expect(state.pools[0].config.ssl).toBeUndefined();
    await open(`${URL_}?sslmode=disable`);
    expect(state.pools[1].config.connectionString).toBe(`${URL_}?sslmode=disable`);
    process.env.PGSSLMODE = "disable";
    await open();
    expect(state.pools[2].config.connectionString).toBe(URL_);
  });

  it("fails fast with the password left out of the message", async () => {
    state.script = () => { throw new Error("connection refused"); };
    await expect(createPostgresAdapter(URL_)).rejects.toThrow(/cannot connect to .*connection refused/);
    await expect(createPostgresAdapter(URL_)).rejects.not.toThrow(/secret/);
    expect(state.pools[0].ended).toBe(true);
  });

  it("logs an error of an idle pooled client instead of crashing", async () => {
    await open();
    state.pools[0].emit("error", new Error("terminated"));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("idle PostgreSQL client error: terminated"));
  });
});

describe("statements", () => {
  it("maps lower-case result columns back to the declared names", async () => {
    const a = await open();
    state.script = (text) => (text.startsWith("SELECT 1") ? { rows: [], rowCount: 0 } : { rows: [{ id: "a", providerid: "p", other: 1 }, { id: "b" }], rowCount: 2 });
    const one = await a.get("SELECT * FROM providerConnections WHERE id = ?", ["a"]);
    expect(one.id).toBe("a");
    const rows = await a.all("SELECT * FROM providerConnections");
    expect(rows).toHaveLength(2);
    expect(await a.get("SELECT * FROM nothing")).toBeDefined();
    expect(a.driver).toBe("postgres");
    expect(a.dialect).toBe("postgres");
  });

  it("reports the number of changed rows and skips statements the dialect drops", async () => {
    const a = await open();
    state.script = () => ({ rows: [], rowCount: 3 });
    expect(await a.run("UPDATE settings SET data = ?", ["x"])).toEqual({ changes: 3 });
    state.script = () => ({ rows: [] });
    expect(await a.run("DELETE FROM settings")).toEqual({ changes: 0 });
    const before = state.pools[0].queries.length;
    expect(await a.run("PRAGMA journal_mode = WAL")).toEqual({ changes: 0 });
    expect(state.pools[0].queries.length).toBe(before);
  });

  it("runs a script through the dialect and ignores an empty one", async () => {
    const a = await open();
    await a.exec("CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY);");
    expect(state.pools[0].queries.at(-1).text).toContain("CREATE TABLE");
    const n = state.pools[0].queries.length;
    await a.exec("PRAGMA journal_mode = WAL;");
    expect(state.pools[0].queries.length).toBe(n);
  });

  it("answers ping and lists the columns of a table in lower case", async () => {
    const a = await open();
    state.script = (text) => (text.includes("information_schema") ? { rows: [{ column_name: "id" }, { column_name: "name" }] } : { rows: [] });
    expect(await a.ping()).toBe(true);
    expect(await a.tableColumns("MyTable")).toEqual(["id", "name"]);
    expect(state.pools[0].queries.at(-1).values).toEqual(["mytable"]);
  });
});

describe("transactions", () => {
  it("commits, and routes statements inside the callback to its own connection", async () => {
    const a = await open();
    const result = await a.transaction(async () => {
      await a.run("INSERT INTO settings (data) VALUES (?)", ["x"]);
      return "ok";
    });
    expect(result).toBe("ok");
    const client = state.pools[0].clients[0];
    expect(client.queries.map((q) => q.text.split(" ")[0])).toEqual(["BEGIN", "INSERT", "COMMIT"]);
    expect(client.released).toBe(false);
  });

  it("rolls back and rethrows; a failing rollback discards the connection", async () => {
    const a = await open();
    await expect(a.transaction(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(state.pools[0].clients[0].queries.at(-1).text).toBe("ROLLBACK");
    expect(state.pools[0].clients[0].released).toBe(false);

    state.script = (text) => { if (text === "ROLLBACK") throw new Error("gone"); return { rows: [] }; };
    await expect(a.transaction(async () => { throw new Error("again"); })).rejects.toThrow("again");
    expect(state.pools[0].clients[1].released).toBe(true);
  });

  it("guards a checked-out client against an unhandled error event", async () => {
    const a = await open();
    await a.transaction(async () => {
      state.pools[0].clients[0].emit("error", new Error("killed"));
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("PostgreSQL client error: killed"));
  });

  it("uses a savepoint for a nested transaction and rolls back only that part", async () => {
    const a = await open();
    await a.transaction(async () => {
      await a.transaction(async () => "inner ok");
      await expect(a.transaction(async () => { throw new Error("inner"); })).rejects.toThrow("inner");
    });
    const texts = state.pools[0].clients[0].queries.map((q) => q.text);
    expect(texts).toContain("SAVEPOINT sp_1");
    expect(texts).toContain("RELEASE SAVEPOINT sp_1");
    expect(texts).toContain("ROLLBACK TO SAVEPOINT sp_2");
    expect(texts.at(-1)).toBe("COMMIT");
  });

  it("survives a savepoint rollback that fails", async () => {
    const a = await open();
    state.script = (text) => { if (text.startsWith("ROLLBACK TO")) throw new Error("dead"); return { rows: [] }; };
    await a.transaction(async () => {
      await expect(a.transaction(async () => { throw new Error("inner"); })).rejects.toThrow("inner");
    });
  });

  it("takes a transaction advisory lock only inside a transaction", async () => {
    const a = await open();
    await expect(a.lock("x")).rejects.toThrow(/inside transaction/);
    await a.transaction(async () => { await a.lock("x"); });
    const lock = state.pools[0].clients[0].queries.find((q) => q.text.includes("pg_advisory_xact_lock"));
    expect(lock.values).toEqual(["9router:tx:x"]);
  });

  it("sends a notification inside the transaction's connection and checks the channel name", async () => {
    const a = await open();
    await expect(a.notify("Bad-Name", "x")).rejects.toThrow(/invalid channel/);
    await a.notify("changes", 5);
    expect(state.pools[0].queries.at(-1)).toMatchObject({ values: ["changes", "5"] });
    await a.transaction(async () => { await a.notify("changes"); });
    expect(state.pools[0].clients[0].queries.some((q) => q.text.includes("pg_notify"))).toBe(true);
  });
});

describe("advisory lock of the cluster", () => {
  it("runs the function while it holds the lock and gives the lock back", async () => {
    const a = await open();
    state.script = (text) => (text.includes("pg_try_advisory_lock") ? { rows: [{ ok: true }] } : { rows: [] });
    const out = await a.withAdvisoryLock("job", async () => "done");
    expect(out).toBe("done");
    const c = state.clients.at(-1);
    expect(c.queries.map((q) => q.text.match(/pg_\w+/)?.[0])).toEqual(["pg_try_advisory_lock", "pg_advisory_unlock"]);
    expect(c.ended).toBe(true);
  });

  it("polls until the holder lets go", async () => {
    const a = await open();
    let tries = 0;
    state.script = (text) => (text.includes("pg_try_advisory_lock") ? { rows: [{ ok: ++tries >= 3 }] } : { rows: [] });
    expect(await a.withAdvisoryLock("job", async () => "late", { pollMs: 1 })).toBe("late");
    expect(tries).toBe(3);
  });

  it("gives up with a timeout error and never unlocks a lock it did not take", async () => {
    const a = await open();
    state.script = (text) => (text.includes("pg_try_advisory_lock") ? { rows: [{ ok: false }] } : { rows: [] });
    const err = await a.withAdvisoryLock("busy", async () => {}, { timeoutMs: 5, pollMs: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(LockTimeoutError);
    expect(err.lockName).toBe("busy");
    expect(state.clients.at(-1).queries.some((q) => q.text.includes("pg_advisory_unlock"))).toBe(false);
  });

  it("still closes the connection when the unlock fails", async () => {
    const a = await open();
    state.script = (text) => {
      if (text.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
      if (text.includes("pg_advisory_unlock")) throw new Error("lost");
      return { rows: [] };
    };
    await a.withAdvisoryLock("job", async () => 1);
    expect(state.clients.at(-1).ended).toBe(true);
  });
});

describe("leadership", () => {
  it("hands out a handle that checks and releases the role", async () => {
    const a = await open();
    state.script = (text) => (text.includes("pg_try_advisory_lock") ? { rows: [{ ok: true }] } : { rows: [] });
    const onLost = vi.fn();
    const handle = await a.tryAcquireLeadership("main", onLost);
    expect(await handle.check()).toBe(true);
    await handle.release();
    expect(await handle.check()).toBe(false);
    await handle.release();
    expect(onLost).not.toHaveBeenCalled();
    expect(state.clients.at(-1).queries.filter((q) => q.text.includes("pg_advisory_unlock"))).toHaveLength(1);
  });

  it("returns null when someone else leads, without reporting a loss", async () => {
    const a = await open();
    state.script = (text) => (text.includes("pg_try_advisory_lock") ? { rows: [{ ok: false }] } : { rows: [] });
    const onLost = vi.fn();
    expect(await a.tryAcquireLeadership("main", onLost)).toBeNull();
    expect(onLost).not.toHaveBeenCalled();
    expect(state.clients.at(-1).ended).toBe(true);
  });

  it("rethrows a connection failure after closing the client", async () => {
    const a = await open();
    state.connectError = new Error("no route");
    await expect(a.tryAcquireLeadership("main")).rejects.toThrow("no route");
    expect(state.clients.at(-1).ended).toBe(true);
  });

  it("reports the loss once when the connection ends or a check fails", async () => {
    const a = await open();
    state.script = (text) => (text.includes("pg_try_advisory_lock") ? { rows: [{ ok: true }] } : { rows: [] });
    const onLost = vi.fn(() => { throw new Error("handler bug"); });
    const handle = await a.tryAcquireLeadership("main", onLost);
    const c = state.clients.at(-1);
    c.emit("error", new Error("reset"));
    c.emit("end");
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(await handle.check()).toBe(false);

    const second = await a.tryAcquireLeadership("other", () => {});
    state.script = () => { throw new Error("dead"); };
    expect(await second.check()).toBe(false);
  });
});

describe("LISTEN and NOTIFY", () => {
  const listenScript = (text) => (text.startsWith("SELECT") ? { rows: [{ ok: true }] } : { rows: [] });

  it("delivers notifications to every handler of a channel until it unsubscribes", async () => {
    const a = await open();
    state.script = listenScript;
    const got = [];
    const off = await a.listen("changes", (p) => got.push(["a", p]));
    await a.listen("changes", (p) => got.push(["b", p]));
    const listener = state.clients.at(-1);
    listener.emit("notification", { channel: "changes", payload: "x" });
    listener.emit("notification", { channel: "changes" });
    off();
    listener.emit("notification", { channel: "changes", payload: "y" });
    expect(got).toEqual([["a", "x"], ["b", "x"], ["a", ""], ["b", ""], ["b", "y"]]);
    expect(new Set(listener.queries.map((q) => q.text))).toEqual(new Set(["LISTEN changes"]));
  });

  it("keeps going when a handler throws and when the channel name is bad", async () => {
    const a = await open();
    state.script = listenScript;
    await expect(a.listen("Bad Name", () => {})).rejects.toThrow(/invalid channel/);
    const ok = vi.fn();
    await a.listen("changes", () => { throw new Error("handler"); });
    await a.listen("changes", ok);
    state.clients.at(-1).emit("notification", { channel: "changes", payload: "p" });
    expect(ok).toHaveBeenCalledWith("p");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("listener for changes failed"));
  });

  it("listens to a second channel on the same connection", async () => {
    const a = await open();
    state.script = listenScript;
    await a.listen("one", () => {});
    await a.listen("two", () => {});
    expect(state.clients.filter((c) => c.queries.some((q) => q.text.startsWith("LISTEN")))).toHaveLength(1);
    expect(new Set(state.clients.at(-1).queries.map((q) => q.text))).toEqual(new Set(["LISTEN one", "LISTEN two"]));
  });

  it("reconnects with a backoff after the connection drops and tells the subscribers to refresh", async () => {
    vi.useFakeTimers();
    const a = await open();
    state.script = listenScript;
    const got = [];
    await a.listen("changes", (p) => got.push(p));
    state.clients.at(-1).emit("end");
    await vi.advanceTimersByTimeAsync(300);
    expect(got).toEqual([null]);
    const fresh = state.clients.at(-1);
    fresh.emit("notification", { channel: "changes", payload: "after" });
    expect(got).toEqual([null, "after"]);
  });

  it("retries while the server is still down and gives up on close", async () => {
    vi.useFakeTimers();
    const a = await open();
    state.script = listenScript;
    const got = [];
    await a.listen("changes", (p) => got.push(p));
    state.connectError = new Error("down");
    state.clients.at(-1).emit("error", new Error("reset"));
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(600);
    expect(got).toEqual([]);
    state.connectError = null;
    await vi.advanceTimersByTimeAsync(1200);
    expect(got).toEqual([null]);
    await a.close();
    expect(state.clients.at(-1).ended).toBe(true);
  });

  it("a failed first connection rejects the subscription but keeps the handler for the retry", async () => {
    vi.useFakeTimers();
    const a = await open();
    state.script = listenScript;
    state.connectError = new Error("down");
    const got = [];
    await expect(a.listen("changes", (p) => got.push(p))).rejects.toThrow("down");
    state.connectError = null;
    await vi.advanceTimersByTimeAsync(300);
    state.clients.at(-1).emit("notification", { channel: "changes", payload: "late" });
    expect(got).toContain("late");
  });

  it("does not reconnect after close", async () => {
    vi.useFakeTimers();
    const a = await open();
    state.script = listenScript;
    await a.listen("changes", () => {});
    const count = state.clients.length;
    await a.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.clients.length).toBe(count);
  });
});
