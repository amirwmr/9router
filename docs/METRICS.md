# Prometheus metrics

9Router can expose request, token, latency, error and provider-pool metrics in the
Prometheus text format at `GET /api/metrics`. It is **off by default**.

## Enable

| Variable | Default | Effect |
| --- | --- | --- |
| `METRICS_ENABLED` | unset | `true` turns on collection and the endpoint. Otherwise `/api/metrics` is `404`, every hook is a no-op, and `prom-client` is never loaded. When enabled it is loaded when the server starts (`instrumentation.js`); a process that skipped that (a custom embedding) loads it on the first request or scrape, and that first request is not counted. |
| `METRICS_TOKEN` | unset | When set, `/api/metrics` requires `Authorization: Bearer <token>` from any client. When unset, only loopback clients may scrape (so a published container port is never open by accident). |
| `METRICS_KEY_LABELS` | unset | `true` adds a `key` label (the API key's **name**, `none` for unauthenticated, `unknown` for a key not in the database) and a `team` label (the key's team **name**, `none` for a key without a team) to `ninerouter_requests_total` and `ninerouter_tokens_total`. The key secret never appears. Off by default to keep cardinality and exposure down. |

The endpoint authenticates itself and is **not** behind the dashboard login cookie, so
Prometheus needs no session.

```bash
METRICS_ENABLED=true METRICS_TOKEN=$(openssl rand -hex 24) npm run start
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:20128/api/metrics
```

## Prometheus scrape config

```yaml
scrape_configs:
  - job_name: 9router
    metrics_path: /api/metrics
    scrape_interval: 15s
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/9router.token   # or `credentials: <token>`
    static_configs:
      - targets: ["9router:20128"]
```

Docker: add `-e METRICS_ENABLED=true -e METRICS_TOKEN=...` to `docker run` (see `DOCKER.md`).

## Metrics

| Metric | Type | Labels | Notes |
| --- | --- | --- | --- |
| `ninerouter_requests_total` | counter | `endpoint`, `provider`, `model`, `status_class` (+`key`) | One per **upstream attempt**: a combo or account fallback counts each attempt, so failed attempts show up with their own status class. |
| `ninerouter_request_duration_seconds` | histogram | `provider`, `model`, `stream` | Start to completion; for streams, until the stream ends. |
| `ninerouter_time_to_first_byte_seconds` | histogram | `provider`, `model` | Successful streams only. |
| `ninerouter_tokens_total` | counter | `provider`, `model`, `type` (+`key`) | `type` is `input` (non-cached), `output`, `cache_read`, `cache_creation`. |
| `ninerouter_upstream_errors_total` | counter | `provider`, `kind` | `kind`: `rate_limited` (429), `auth` (401/403), `timeout` (408/504 or a timeout message), `other`. Client aborts and local translation failures are not counted. |
| `ninerouter_rejected_requests_total` | counter | `endpoint`, `reason` | Requests refused before any upstream was called. `reason`: `auth` (missing, invalid or expired key), `key_access` (model not allowed for the key), `team` (the key's team has no account for the provider), `quota` (a key or team limit). |
| `ninerouter_quota_rejections_total` | counter | `limit`, `scope` | The `quota` refusals by limit kind: `dailyTokens`, `monthlyTokens`, `totalTokens`, `rpm`, `maxConcurrent`; `scope` is `key` or `team`. |
| `ninerouter_request_logs_total` | counter | `result` | Request log records: `written`, `dropped` (queue full), `failed` (database write), `body_failed` (body store write). Only moves with request logging on. |
| `ninerouter_fallbacks_total` | counter | `type` | `account` (the next account of the same provider was selected after a failure) or `combo` (the combo moved on to its next model). A failure with nothing left to fall back to (the last member of a combo, the last account) is not a fallback; it shows in `ninerouter_requests_total` with its status class. |
| `ninerouter_active_streams` | gauge | none | Streaming responses currently open. |
| `ninerouter_provider_connections` | gauge | `provider`, `state` | Read at scrape time: `active`, `disabled`, `cooling_down` (rate limited until a future time). |
| `ninerouter_token_saver_saved_bytes_total` | counter | `saver` (`rtk`) | Request bytes removed by RTK. |
| `ninerouter_token_saver_saved_tokens_total` | counter | `saver` (`headroom`) | Prompt tokens Headroom reported saved. |
| `process_*`, `nodejs_*` | various | | Default `prom-client` process metrics: CPU, RSS, heap, event-loop lag, GC, handles. |

`endpoint` is one of `messages`, `chat_completions`, `responses`, `embeddings`, `images`,
`audio`, `gemini`, `other`.

## Cardinality

- Every label is drawn from a closed or configuration-bounded set: `endpoint` is a fixed
  list, `status_class` is `1xx`..`5xx`, `provider` is a provider id, `kind`/`state`/`type`
  are enums.
- `model` is lower-cased and truncated to 64 characters. A name becomes a label value only
  after a request for it **succeeded**, and each provider admits at most 100 such names per
  process; everything else (a made-up model that fails upstream, a 101st model of one
  provider) is reported as `other`. Failed requests never take a slot, so a client cannot
  fill the list with junk and hide a real model, and the series count stays bounded. A
  provider that accepts any model name and answers 200 can still be made to use its 100 slots.
- API keys, prompts, emails, account names and connection ids are never labels. The
  optional `key` label carries the key *name* only, and only when `METRICS_KEY_LABELS=true`.

## Several instances

Counters and histograms are per process: scrape every instance and `sum()` them. `ninerouter_provider_connections` is read from the shared database at scrape time, so every instance reports the same numbers: use `max by (provider, state)` (or one target), not `sum`, or the pool is counted once per instance. `ninerouter_active_streams` is per instance and can be summed.
