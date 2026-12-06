# Key and team limits

Every API key, and every team, can carry limits. They are checked **before a request is dispatched** and counted **after it finishes**, in the database, so any number of instances behind one PostgreSQL apply the same numbers.

## Limits

| Limit | Key | Team | Resets |
| --- | --- | --- | --- |
| Tokens per day | yes | yes (all keys of the team together) | 00:00 UTC |
| Tokens per month | yes | yes | 1st of the month, 00:00 UTC |
| Tokens in total | yes | yes | never |
| Requests per minute | yes | yes | every minute (fixed window) |
| Streams open at the same time | yes | yes | when a stream ends |
| Expiry date | yes | - | - |
| Enabled flag | yes (the existing on/off switch) | - | - |

Empty = no limit. A key with no limit and no team costs no extra database work.

**What is a token here.** `input + output + cache creation`. Cache reads are counted and shown next to the budget but not charged, unless the setting `quotaChargeCacheRead` is `true`. (Claude reports input without cache; OpenAI includes cache in the prompt: both are normalised first, `open-sse/utils/usageTracking.js`.)

## What happens at the limit

HTTP **429** (expired key: **401**) before any upstream account is touched, with the caller's own error shape and headers:

| Endpoint | Body |
| --- | --- |
| `/v1/messages` | `{"type":"error","error":{"type":"rate_limit_error","message":"..."}}` |
| `/v1beta/...` | `{"error":{"code":429,"message":"...","status":"RESOURCE_EXHAUSTED"}}` |
| everything else (`/v1/chat/completions`, `/v1/responses`, ...) | `{"error":{"message":"...","type":"insufficient_quota"\|"rate_limit_error","param":null,"code":"insufficient_quota"\|"rate_limit_exceeded"}}` |

`Retry-After` (seconds to the reset), `X-Gateway-Limit` (`dailyTokens`, `monthlyTokens`, `totalTokens`, `rpm`, `maxConcurrent`), `X-Gateway-Limit-Scope` (`key` or `team`), `X-Gateway-Limit-Reset` (ISO time). The message names the limit and the key or team: `API key "laptop" reached its daily token limit (1,000,000 of 1,000,000 tokens used). It resets at 2026-12-07T00:00:00.000Z.`

## How it stays correct across instances

| Limit | Mechanism |
| --- | --- |
| Requests per minute | `UPDATE quotaCounters SET requests = requests + 1 WHERE ... AND requests < ?` and a changed-rows check: exactly `limit` of any number of parallel requests are admitted |
| Tokens | `INSERT ... ON CONFLICT DO UPDATE SET tokens = tokens + excluded.tokens`, under a per-scope advisory lock so the 80 % / 100 % crossing is seen by exactly one writer |
| Open streams | one `quotaLeases` row per stream, counted under the same lock; released when the response body ends, fails or the client disconnects; a lease expires by itself after 30 minutes (`QUOTA_LEASE_SECONDS`) if its instance died |

Token budgets are checked against what has been **recorded so far**: the tokens of a request are not known until it ends, so requests that are already in flight when the budget runs out can carry it somewhat past the limit (by at most the in-flight requests). A request that is refused is never counted.

## Notifications

When a counter passes 80 % and 100 % of a token limit, `quota.threshold` is emitted on the in-process event hub (`src/lib/notify/events.js`) exactly once cluster-wide; the notification webhook (key requests feature) delivers it.

## Dashboard

* Endpoint page (admin): *Limits* on every key (editor with usage so far).
* Teams page (admin): a budget card.
* My keys & usage (user): what is left of each key and of the team.

## Migration

New columns on `apiKeys` and `teams` (all NULL = unlimited), tables `quotaCounters` and `quotaLeases`. Existing keys are unaffected.
