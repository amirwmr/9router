# Key requests and notifications

People who signed in through SSO can **ask** for a key instead of creating one themselves; an administrator edits and approves or rejects; an incoming webhook tells the administrators (and the outcome shows in the requester's dashboard).

Turn self-service creation off with the setting `userKeySelfService: false` so that requests are the only way.

## Flow

1. **Request** (My keys & usage, "Request a key"): key name, what it is for (5 to 1000 characters), team (one of theirs; required once teams exist), models wanted (comma list, empty = all), limits (tokens per day / month, requests per minute), valid-until date. Up to 10 requests can wait per person, and at most 20 can be created per person per hour (withdrawing frees a waiting slot but not the hourly count).
2. **Queue** (Key requests, administrators): every pending request with who, team, purpose and what was asked. *Edit* opens the terms: name, team, models, limits, expiry. *Approve* grants them. *Reject* needs a reason (the requester reads it). Decided requests stay as history, with who decided, when, and what was granted.
3. **Approval** creates the key in one transaction: owner = the requester, team = the granted team, the model list becomes the key's allow-list (restricted), limits and expiry are set. Two administrators approving at once create one key; the second gets 409.
4. **Hand-over**: the requester sees `approved` (or `rejected` with the reason) on their page and presses **Show my key**. The key string is returned **once** (`POST /api/me/key-requests/<id>/claim`; the claim is a conditional UPDATE, so a double click or two instances never give it out twice). Afterwards lists show it masked (`sk-abcd…wxyz`); **Rotate** gives a new string. The same masking applies to every key list a non-administrator gets (`/api/keys`, `/api/me`).

## API

| | |
| --- | --- |
| `GET/POST /api/me/key-requests` | my requests / make one |
| `DELETE /api/me/key-requests/<id>` | withdraw a pending one |
| `POST /api/me/key-requests/<id>/claim` | the key string, once |
| `GET /api/key-requests?status=` | admin: queue and history |
| `PATCH /api/key-requests/<id>` | admin: edit the terms of a pending request |
| `POST /api/key-requests/<id>/approve` | admin: approve, optionally with last edits `{ name, teamId, models, limits, expiresAt }` |
| `POST /api/key-requests/<id>/reject` | admin: `{ reason }` |
| `POST /api/notify/test` | admin: send a test message to the webhook |

The `/api/me/...` routes are on the non-admin allow-list; everything else here is administrator-only.

## Notification webhook

Setting `notifyWebhookUrl` (Key requests page; any http(s) URL, saved after a syntax check): a Mattermost or Slack **incoming webhook**, or anything that accepts `POST {"text": "..."}`. Without it events are dropped silently. The URL is a bearer secret: it is shown in plain to administrators in the settings, redirects are not followed, and the test button reports only that the delivery failed.

Everything a person typed (key name, purpose, user and team names) is posted as a one-line code span with `@`, `<`, `>` and backticks neutralised, so a request cannot ping `@all`/`@here`/`@channel`, inject links or fake lines into the channel.

| Event | When |
| --- | --- |
| `keyRequest.created` | a person sent a request |
| `keyRequest.approved` / `keyRequest.rejected` | an administrator decided |
| `quota.threshold` | a key or team counter passes 80 % and 100 % of a token limit (once per crossing, whichever instance finished the request) |
| `key.expiring` | a key expires within 7 days (hourly sweep on the leader; once per key, again only if its date really changes: saving the limits form with the same date does not re-arm it) |

Delivery is best effort: 5 s timeout, two retries on network errors and 5xx/429, no retry on other 4xx; a failure is logged and never affects the request that caused the event. Set `BASE_URL` (or `NEXT_PUBLIC_BASE_URL`) to get dashboard links in the messages. The URL is entered by an administrator and may point at an internal host; it is not exposed to non-administrators.

## Multi-instance

Requests, decisions and the "claimed" flag are rows changed with conditional / locked statements. Events are emitted by the instance that performed the change (one per change cluster-wide), and every instance has the webhook transport, so each event is posted once. The expiry sweep runs on the leader only.

## Migration

Table `keyRequests`, column `apiKeys.expiryNotifiedAt`. Nothing changes for installs that do not use them. From this feature on, a non-administrator's key lists are masked (the previous behaviour returned the full string of their own keys).
