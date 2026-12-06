# Prometheus metrics

9Router can expose request, token, latency, error and provider-pool metrics in the
Prometheus text format at `GET /api/metrics`. It is **off by default**.

## Enable

| Variable | Default | Effect |
| --- | --- | --- |
| `METRICS_ENABLED` | unset | `true` turns on collection and the endpoint. Otherwise `/api/metrics` is `404` and every hook is a no-op. |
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
| `ninerouter_fallbacks_total` | counter | `type` | `account` (next account of the same provider) or `combo` (next model of a combo). |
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
- `model` is lower-cased, truncated to 64 characters, and limited to 500 distinct values
  per process; later new values are reported as `other`. A client cannot grow the series
  count without bound by sending arbitrary model names.
- API keys, prompts, emails, account names and connection ids are never labels. The
  optional `key` label carries the key *name* only, and only when `METRICS_KEY_LABELS=true`.
