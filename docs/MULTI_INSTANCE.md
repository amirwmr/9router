# Running several instances

9Router can run as several identical instances (replicas, pods) behind a load balancer **when they share one PostgreSQL database** (`DATABASE_URL`, see the README). With SQLite there is exactly one instance and nothing below changes: every helper in `src/lib/cluster/` collapses to a local no-op.

This page lists what each instance keeps in its own memory, what that does when a second instance exists, and what was done about it.

## Quick checklist

| Setting | Why |
| --- | --- |
| `DATABASE_URL=postgres://...` | Shared state. PostgreSQL 12+, session-mode connection (a transaction-pooling proxy such as PgBouncer in transaction mode breaks advisory locks and LISTEN/NOTIFY; use a session-mode port). |
| `JWT_SECRET` (recommended) | Dashboard cookie key. If unset, a key is generated once and stored in the database, so it is shared anyway; set it to keep the key out of the database. |
| `INITIAL_PASSWORD` | Used until a password is saved in the database. |
| `TRUST_PROXY=true` | Behind a load balancer that overwrites `X-Forwarded-For`. Without it every client shares one login-lockout bucket (`unknown`). |
| `INSTANCE_ID` (optional) | Name in logs and `/api/health/ready`, e.g. the pod name. Cache-invalidation events are tagged with a separate random per-process token, so replicas that share one literal id still hear each other. |
| `LEADER_RETRY_MS` (optional, 5000) | How often a non-leader tries to take over. |
| `DISABLE_SELF_UPDATE` | Already the default inside a container (see below). |
| Probes | Liveness `GET /api/health` (never touches the database). Readiness `GET /api/health/ready` (503 when the database is unreachable). |

Optional load-balancer affinity (client IP or API key) improves upstream prompt-cache hits and is required only for the interactive provider logins listed below; nothing else needs it.

## What is shared and what was added

- **Everything persistent is in the database**: settings, API keys, combos, provider connections (including OAuth tokens and model/account cooldowns, which are stored on the connection), usage, request details. Reads go to the database on every request, so a change on one instance is visible on the others at once. Writes that read-modify-write take a transaction-scoped lock (`db.lock`, see `docs/DATABASE.md`).
- `src/lib/cluster/` (new):
  - `leader.js`: leader election on a session-level advisory lock held by a dedicated connection. If the leader dies its connection closes and PostgreSQL frees the lock immediately; the others retry every `LEADER_RETRY_MS`. Jobs register with `registerLeaderJob(name, { start, stop })`.
  - `events.js`: `publish(type)` / `subscribe(type, fn)` over `LISTEN/NOTIFY`, for cache invalidation. Handlers get `null` after the listener had to reconnect (events may have been missed).
  - `refreshCoordinator.js`: cluster-wide lock around OAuth token refresh.
- The migration runner takes the advisory lock `schema-migration`, so instances started together do not run `CREATE TABLE` at the same time.
- `GET /api/health/ready`: `200 {ok, instance, db, leader}` or `503 {ok:false}`; no connection details in the body.
- The dashboard "Update" button (`/api/version/update`) is refused, and no update is advertised, inside a container or with `DISABLE_SELF_UPDATE=true`. `DISABLE_SELF_UPDATE=false` re-enables it in a container.

## Audit of in-process state

Risk is what goes wrong with two or more instances behind a load balancer. "Fixed" means the change is in this branch; "Acceptable" means by design, with the reason.

| State | Where | Risk with N instances | Verdict |
| --- | --- | --- | --- |
| Schema creation and migration at start | `db/migrate.js` | Two instances start together: concurrent `CREATE TABLE` / `ALTER TABLE` / version stamping, double legacy-JSON import. | **Fixed**: runs under advisory lock `schema-migration`; later instances find the schema current. |
| OAuth token refresh (`refreshLocks` map, `dedupRefresh` cache) | `open-sse/services/oauthCredentialManager.js`, `tokenRefresh/dedup.js` | The locks are per process. Two instances refresh the same connection at once, or one refreshes from a stale snapshot; providers with single-use refresh tokens (OpenAI/Codex) then revoke the session. | **Fixed**: cluster-wide lock per connection, the stored connection is re-read after acquiring it and its tokens are adopted if another instance already refreshed, and the new tokens are written before the lock is released. Lock timeout gives up (returns no credentials) instead of refreshing blind. The engine keeps a storage-agnostic hook (`setRefreshCoordinator`). |
| Background token pre-refresh timer | `sse/services/backgroundTokenRefresh.js` (also started from `custom-server.js`) | Every instance runs the same sweep: duplicate upstream calls, concurrent refresh attempts. | **Fixed**: leader-only (`registerLeaderJob`), fails over. |
| Quota auto-ping scheduler | `shared/services/quotaAutoPing.js` | Every instance pings the same accounts. | **Fixed**: leader-only. |
| Tunnel, Tailscale, MITM auto-start and watchdogs | `shared/services/initializeApp.js`, `lib/tunnel`, `mitm` | They are bound to the host (processes, hosts file, DNS) but their on/off flags are shared settings, so every instance would start them. | **Fixed (limited)**: auto-start only on the leader. They do not fit containers; leave them off in a cluster. |
| Dashboard login cookie key | `lib/auth/dashboardSession.js` | Without `JWT_SECRET` each instance generated its own key in its own `DATA_DIR`: a login on one is rejected by the next. | **Fixed**: with a shared database and no `JWT_SECRET`, the key is generated once (under lock) and stored in `_meta`. |
| Login lockout counters | `lib/auth/loginLimiter.js` | Per-instance map: the brute-force allowance is multiplied by N. | **Fixed**: counters in the database (`kv` scope `loginAttempts`, updated by compare-and-set per client: no lock and no connection outside the pool, so a flood of failed logins cannot exhaust connections; expired entries are swept) when shared. |
| Pricing cache (5 s TTL) | `db/repos/pricingRepo.js` | A price edit on one instance is stale on the others for up to 5 s. | **Fixed**: invalidated on every instance through `events`. |
| Observability config cache (5 s TTL) | `db/repos/requestDetailsRepo.js` | Same, for the request-log switch. | **Fixed**: invalidated by the `settings` event. |
| Dashboard live stats (`statsEmitter`, SSE) | `db/repos/usageRepo.js`, `api/usage/stream` | A dashboard connected to instance A never hears about requests served by B. | **Fixed**: the coalesced `update` event is relayed (`usage` event), the dashboard then reads the shared database. |
| Settings, API keys, combos, connections, aliases | repos | No cache; read from the database per request. | OK, nothing to do. |
| Account/model cooldowns after 429/5xx (`modelLock_*`, `rateLimitedUntil`, `backoffLevel`) | stored on the connection | Shared by design. | OK. |
| Account selection mutex and round-robin counters | `sse/services/auth.js` (`selectionMutex`; `lastUsedAt`/`consecutiveUseCount` stored on the connection) | The mutex is per process: two instances can pick the same "least recently used" account for simultaneous requests; sticky counters can undercount. | **Acceptable**: the choice is still valid, only the balance is approximate for a few requests; the stored counters themselves are written under the connection lock. |
| Combo round-robin position | `open-sse/services/combo.js` (`comboRotationState`) | Each instance rotates separately. | **Acceptable**: long-run fairness unchanged, short-run order differs. |
| Proxy-pool rotation index | `lib/network/connectionProxy.js` | Same. | **Acceptable**. |
| Antigravity quota cache and strike blocks | `sse/services/antigravityQuota.js` | An exhausted model is learned per instance (one extra upstream 429 per instance per window). | **Acceptable** (Antigravity only); a shared store is a follow-up. |
| Codex quota-recovery probe throttle, Claude usage cooldown/cache | `sse/services/codexQuotaRecovery.js`, `open-sse/services/usage/claude.js` | Probes are throttled per instance. | **Acceptable**: a few extra read-only calls. |
| Session ids used for upstream prompt caching (`deriveSessionId`, assistant-text hashes, continuation ids) | `open-sse/utils/sessionManager.js`, executor session maps | Random per process: when a client sends no session id, successive requests of one conversation may reach instances that use different ids, so upstream prompt-cache hits drop. Correctness is unaffected. Clients that send their own session header (Claude Code does) are deterministic. | **Acceptable**; load-balancer affinity (client IP) restores cache locality. |
| Provider identity caches (Claude account uuid, project ids, model catalogs, executor token caches) | `open-sse/utils/claudeCloaking.js`, `services/projectId.js`, `*Models.js` | Derived from upstream and cached per instance; every instance computes the same value. | OK. |
| Interactive provider logins that hold a server-side session between two requests (xAI manual code, Codex/Windsurf/Trae/Zed local-callback proxies, Kimchi, web-login profiles) | `lib/oauth/utils/server.js`, `lib/oauth/services/kimchi.js`, `open-sse/services/webLogin.js`, `lib/mimoLoginSession.js` | The callback or the next step can land on a different instance and not find the session. The standard authorise/exchange flows carry their state in the browser and are unaffected. | **Documented**: use load-balancer affinity for `/api/oauth/*`, or do these logins against a single instance. |
| Request-details write buffer | `db/repos/requestDetailsRepo.js` | A killed instance loses up to one flush interval (5 s) of observability rows; a graceful stop flushes. | **Acceptable**. |
| Active ("pending") requests panel, recent-request ring, console log buffer | `usageRepo.js`, `lib/consoleLogBuffer.js` | Show only what the instance serving the dashboard handled. | **Acceptable**: usage history and totals come from the database. |
| Model catalog sync (daily models.dev download to a local file) | `lib/modelCatalog/sync.js` | The file is per instance, so each instance downloads once a day. | **Acceptable**: idempotent, ~4 MB. |
| `cleanupProviderConnections()` at start | `initializeApp.js` | Runs on each instance. | OK: idempotent, runs under the connections lock. |
| Per-process HTTP dispatcher / DNS / certificate caches | `open-sse/utils/proxyFetch.js`, `src/mitm` | Local performance caches. | OK. |
| Machine id and CLI token (`DATA_DIR/machine-id`, `auth/cli-secret`) | `shared/utils/machineId.js` | Different per instance. Used for the machine part of generated API keys (validation is by database lookup) and for the dashboard's calls to its own instance. | **Acceptable**. |
| Self-update (`/api/version/update`, `/shutdown`) | `lib/appUpdater.js`, `lib/updater` | Reinstalls the npm package and exits: meaningless for a container, and a replica must not replace itself. | **Fixed**: refused in containers or with `DISABLE_SELF_UPDATE=true`, no update banner. |

## Failure behaviour

- Database down: `/api/health/ready` returns 503 (take the instance out of rotation); `/api/health` stays 200. Requests that need the database fail; nothing falls back to local state.
- Leader dies or loses its database connection: the lock is released with the connection; another instance becomes leader within `LEADER_RETRY_MS` and starts the jobs. Jobs stop on the instance that lost the role.
- Event listener connection lost: it keeps retrying with a capped backoff (also when the server is down for longer than the first retries) and tells subscribers to drop their caches once it is back.

## Testing it

`tests/unit/cluster-coordination.test.js` (set `TEST_DATABASE_URL`) opens several independent adapters on one schema, like separate pods: lock exclusion and timeout, six instances migrating at once, leader failover after the leader's backend is terminated, LISTEN/NOTIFY fan-out and reconnect, the token-refresh race with a fake provider that revokes reused refresh tokens (one provider call, both instances end with the same tokens), shared login lockout and shared cookie key. `tests/unit/health-ready.test.js` covers the readiness endpoint.
