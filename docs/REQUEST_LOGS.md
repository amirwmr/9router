# Request logs

9Router can keep a full record of every proxied request: who sent it, where it went, what it cost, and the (redacted) request and response. Bodies can stay in the database (default) or go to an S3-compatible bucket, and old logs can be deleted automatically.

Logging is switched on and off exactly as before: `ENABLE_REQUEST_LOGS=true|false` (environment, wins when set) or the Observability switch in Settings. Nothing below changes behaviour until you set a variable.

## What is recorded

| Field | Notes |
| --- | --- |
| time, status, HTTP status | `status` is `success` or `error`; `httpStatus` is the upstream status for errors, 200 otherwise |
| API key id and name, owner user id | resolved from the presented key when the log is written. `ownerUserId` is read from `apiKeys.ownerUserId` when that column exists (multi-user feature) and is empty otherwise |
| provider, connection id | the account that served the request |
| model requested / model resolved | requested is what the client asked for (a combo name, an alias), resolved is `model` |
| endpoint, client IP, user agent | client IP follows `TRUST_PROXY` like the login limiter; unknown stays empty |
| tokens by type | input (cache included), output, cache read, cache creation, reasoning |
| latency, time to first byte | milliseconds |
| request and response bodies | see "Streams". Request headers are kept (redacted) |

### Streams

A streamed response is not stored as events. The proxy assembles the final answer while it passes through: text, thinking, tool calls (name, id, parsed input), the finish reason and the usage. It understands OpenAI Chat, Claude, OpenAI Responses and Gemini streams. Assembly is capped at 1 M characters per field.

### Redaction

Done before anything is stored (`open-sse/utils/redact.js`):

- headers: `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, and any header whose name contains `api-key`, `token`, `secret`, `password`, `credential`, `session` or `signature`;
- body fields named like credentials (`api_key`, `access_token`, `refresh_token`, `client_secret`, `password`, `credentials`, ...), at any depth. A tool schema that merely has a property called `password` is kept;
- credential-looking values inside free text: `Bearer ...`, `sk-...` keys, Google `AIza...`, GitHub, Slack and AWS key ids, JWTs. Set `REQUEST_LOG_REDACT_VALUES=false` to keep prompts verbatim apart from the first two rules.

The raw key used for the request is never stored: only its id and name. The debug files written under `./logs` when `ENABLE_REQUEST_LOGS=true` are redacted the same way: header values, bodies, URLs (credential query parameters such as Gemini's `?key=` are replaced), provider response headers (`set-cookie`), error text and streamed chunks. Streamed chunks are scanned one at a time, so a key split across two chunks of the stream can survive in `5_res_provider.txt`; keep those files off shared disks. `REQUEST_LOG_FILES_RAW=true` writes everything raw, for debugging a provider on a developer machine only. Strings longer than 2 MB are scanned in pieces, all of them.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `REQUEST_LOG_BODY_STORE` | `db` | `db`: bodies inside the `requestDetails` row (as before). `s3`: bodies in an object store, the row keeps metadata and the object key |
| `REQUEST_LOG_S3_ENDPOINT` | AWS | e.g. `https://minio.internal:9000`. Empty means AWS S3 in `REQUEST_LOG_S3_REGION` |
| `REQUEST_LOG_S3_BUCKET` | | required for `s3` |
| `REQUEST_LOG_S3_PREFIX` | `request-logs` | objects are `<prefix>/YYYY/MM/DD/<id>.json.gz` (UTC date of the request) |
| `REQUEST_LOG_S3_REGION` | `AWS_REGION` or `us-east-1` | |
| `REQUEST_LOG_S3_PATH_STYLE` | true with a custom endpoint | `https://host/bucket/key` instead of `https://bucket.host/key` |
| `REQUEST_LOG_S3_CA_FILE` | | PEM bundle to trust for an internal CA |
| `REQUEST_LOG_S3_TIMEOUT_MS` | `15000` | |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | | credentials |
| `REQUEST_LOG_MAX_BODY_KB` | `4096` | a body larger than this is replaced by a marker that keeps its head (s3 mode). In `db` mode the Observability "max JSON size" setting (5 KB by default) still applies, so raise it if you want full bodies in the database |
| `REQUEST_LOG_QUEUE_MAX` | `1000` | records waiting to be written; more are dropped and counted |
| `REQUEST_LOG_QUEUE_MAX_MB` | `64` | approximate size of the records waiting (their bodies, before redaction and truncation); a record that does not fit is dropped and counted, so a slow database or bucket with image payloads cannot hold gigabytes. A single record larger than this is never logged |
| `REQUEST_LOG_RETENTION_DAYS` | `0` (keep forever) | delete logs and their objects older than this |
| `REQUEST_LOG_RETENTION_BATCH` | `500` | rows per deletion batch |
| `REQUEST_LOG_RETENTION_INTERVAL_MS` | one day | |

The old row cap (`observabilityMaxRecords`, 200) still trims the database store when no retention period is set. With a retention period, or with the S3 store, there is no count cap.

## Writes never slow the request

`saveRequestDetail` only puts the record in a bounded in-memory queue. A background writer redacts it (yielding to other requests between records), uploads the body, and inserts the rows in batches. If the database or the bucket is down the batch is dropped and counted, the request is unaffected. When the queue is full the new record is dropped and counted.

`GET /api/usage/request-details/stats` (admin) shows `enqueued`, `written`, `dropped`, `failed`, `bodyFailed`, `depth` for this instance. `registerRequestLogObserver(fn)` in `src/lib/db/repos/requestDetailsRepo.js` calls `fn(event, n)` for `dropped`, `written`, `failed` and `bodyFailed`: connect your metrics module there (this branch has none). A streamed request is saved twice (started, finished) under one id; a waiting duplicate is replaced, not queued twice. A crash loses what is still in the queue (at most `flushIntervalMs`, 5 s by default).

If the body store cannot be written the metadata row is still stored with `bodyError: "store_failed"`; bodies are never copied into the database as a fallback. If an object cannot be read when a log is opened, the log shows `bodyError` (`fetch_failed` or `object_missing`).

## Retention

With `REQUEST_LOG_RETENTION_DAYS` set, a leader-only job (one instance in a cluster, see `docs/MULTI_INSTANCE.md`) runs a minute after start and then daily. It deletes in batches: the objects first, then the rows. A row whose object could not be deleted (for example the key may not `DeleteObject`) is kept for the next run, and one summary line per run says so. When the object store is not configured at all any more (back to `db`, bucket setting removed), the rows are deleted anyway so the retention period is honoured, and their objects are reported as orphaned in the log: delete them from the bucket by hand. An S3 lifecycle rule on the bucket as a second safety net is harmless.

## API and dashboard

All under the dashboard login.

- `GET /api/usage/request-details` lists summaries (no bodies). Filters: `startDate`, `endDate`, `apiKeyId`, `apiKeyName`, `ownerUserId`, `model` (requested or resolved), `provider`, `connectionId`, `status`, `httpStatus`, `endpoint`, `q` (case-insensitive text over id, provider, model, requested model, endpoint, key name, client IP, user agent), `page`, `pageSize` (1 to 100).
- `GET /api/usage/request-details/<id>` returns one log with its redacted request, headers, provider request and response and client response, fetched from the bucket when needed. `?download=1` makes it a JSON file (the "Export JSON" button).
- `GET /api/usage/request-details/filters` gives the drop-down values; `/stats` the counters.
- Dashboard: Usage, Request Details has the filters, key and status columns, and a detail drawer with the bodies.

### Who may see what

`src/lib/requestLog/access.js` is the only place that decides, from the dashboard session:

* **Administrators** (the password login, an administrator by role, the local CLI token) see every log and can filter by `teamId`.
* **A signed-in user** sees the logs of the keys they own (`ownerUserId` = their id): the list is restricted, the drop-down values come from their own logs, a detail they do not own answers 404, prompts and answers of their own logs are visible to them. **Being in the same team gives no access to another member's logs**; only the key's owner and administrators see what went through it. The queue/store counters (`/stats`) stay administrator-only.
* With "require login" switched off the viewer is anonymous: model, token counts, latency and status are listed as before, but prompts, answers, headers, client address, user agent, owner and key name are not returned. Rows written before this feature (they keep everything in one JSON column) are listed the same way for every viewer: their bodies are replaced by `{redacted:true}`; only the detail route, after its access check, returns a body.
* No usable session (signed out, disabled person) matches no log.

The three read routes (`/api/usage/request-details`, `/filters`, `/<id>`) are on the non-administrator allow-list of the dashboard guard (`src/lib/auth/apiAccess.js`); every other `/api/usage/*` route stays administrator-only. Each log records the key's owner and the key's team (`teamId`) at the time of the request.

## Storage layout and upgrade

`requestDetails` gained nullable columns (`apiKeyId`, `apiKeyName`, `ownerUserId`, `teamId`, `requestedModel`, `endpoint`, `httpStatus`, token and latency columns, `clientIp`, `userAgent`, `bodyStore`, `bodyKey`, `bodyBytes`) and indexes on `(apiKeyId, timestamp)` and `(ownerUserId, timestamp)`. They are added at start (schema version 3); existing rows keep working and are read from their `data` JSON. The table is excluded from database backups, as before; the bucket is not.

## S3 client

Request logs need three calls (PUT, GET, DELETE of one object), so `src/lib/requestLog/s3Client.js` signs them with AWS Signature V4 on `node:https` instead of adding the AWS SDK. It is checked against the AWS documentation's example signature and against a fake server that verifies every signature itself (`tests/helpers/fakeS3.js`). It retries 5xx, 429 and network errors twice. It works with AWS S3, MinIO, Ceph RGW and Garage; not with credentials that need a provider chain (instance profiles, web identity): pass them as environment variables.

## Behaviour changes to know before enabling

* **Observability is on by default** (unchanged setting), so after upgrading every existing installation starts storing client IP, user agent and the redacted request headers with each log row. Switch it off with `ENABLE_REQUEST_LOGS=false` / the Observability setting if that is not wanted.
* **With "require login" on, every signed-in dashboard session may open a log's full prompts and answers** (before this feature the list endpoint stripped them for everybody). Until a user feature narrows `resolveLogViewer`, treat dashboard access as access to all conversations.
