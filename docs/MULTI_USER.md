# Users and roles

9Router has always had one dashboard identity: whoever knows the password (or signs in through OIDC / SAML) can do everything. This page describes the multi-user mode: people who sign in through SSO become **users**, an **administrator** decides who else is an administrator, and everyone else only sees their own keys and usage.

With no SSO user in the database nothing changes: the password login is an administrator, as before.

## Roles

| Who | Role |
| --- | --- |
| The password login (`INITIAL_PASSWORD` / the saved password) | always **admin** (break-glass; not a user row) |
| `requireLogin` switched off | everybody is **admin** (as before) |
| A person who signed in through OIDC or SAML | a **user** row; **admin** or **user** by the rules below |

Rules, merged from the environment and Settings (a match in any is enough):

| | Environment | Settings (Dashboard, Users page) |
| --- | --- | --- |
| Admin people | `ADMIN_USERS` (login names or **verified** e-mails, comma list) | `adminUsers` |
| Admin groups | `ADMIN_GROUPS` | `adminGroups` |
| Claim holding the groups | `OIDC_GROUPS_CLAIM` (default `groups`) | `groupsClaim` |

* **Legacy mode**: no rule anywhere -> every SSO person is an administrator (the behaviour before this feature). The first rule switches to **strict mode**. The Users page says which mode you are in.
* An administrator can also promote or demote a person by hand; that choice is kept ("locked") until "Use rules" is clicked.
* The role is **recomputed on every request** from the stored person and the current rules; the cookie only carries the user id. Disabling a person or removing a rule applies at once. A cookie issued before this feature for an SSO login (no user behind it) is not accepted: the person signs in again.
* OIDC groups come from the id_token, or from the userinfo endpoint when the id_token has none (the id_token wins on conflicts). SAML groups come from the attribute named in `samlAttributeGroups` (default: the same claim name). Keycloak sends `/team/admins`; both `/team/admins` and `team/admins` match (the whole path: `/a/b/admins` is not `admins`). A groups claim sent as one string is split on commas only, never on spaces: a group named `Not Admins` is one group.
* **What may identify an administrator.** The login name (`preferred_username`, the SAML username attribute, else the verified e-mail, else the subject) and groups. An **e-mail address matches only when the OIDC provider says `email_verified: true`** (SAML attributes are covered by the assertion signature). If your provider lets people choose their own username, set `ADMIN_MATCH_USERNAME=false` and use verified e-mails or groups.
* A failed userinfo call (5 s timeout) means "groups unknown": the groups stored at the last sign-in are kept instead of being replaced by an empty list.
* People are keyed on (provider, subject), not on the issuer. After changing `oidcIssuerUrl` to a different identity provider, review the Users page: a new person with an old subject would inherit that row (role, keys, usage).

## What a user can reach

Everything under `/api` that is not public is **administrator-only** unless it is on the allow-list in `src/lib/auth/apiAccess.js`:

* `/api/me` (profile, own keys, own usage)
* `/api/keys`, `/api/keys/<id>`, `/api/keys/<id>/rotate`: only the caller's own keys are visible; somebody else's key answers 404. A user can create (unless `userKeySelfService` is `false` in Settings), enable/disable, rotate and delete their own keys. The per-key model allow-list and the owner can only be changed by an administrator.

Dashboard pages: a user is redirected to `/dashboard/my`; the sidebar shows only that page. `tests/unit/user-api-access.test.js` walks **every** `route.js` and fails when a route becomes reachable for a non-admin without being on the allow-list.

Administrators additionally get the **Users** page: people, role (with the reason), disable/enable, their keys and 30-day usage.

## Keys and usage

* `apiKeys.ownerUserId`: NULL for every key that existed before (installation-wide); keys created by an SSO administrator belong to that administrator.
* A disabled person's keys stop working at once (and work again when re-enabled).
* Rotation writes a new key string and keeps the old one in `retiredKeys` (not valid for authentication) so history stays attributed.
* `usageHistory.keyId` / `userId` are filled when a request's usage is saved (one indexed lookup by key). Per-user usage is aggregated in SQL (`/api/me`, `/api/users/<id>`). Rows from before this feature are not attributed.

## Password login

`authMode` `oidc` / `saml` / `sso` used to switch the password login off. That stays true **unless** admin rules are configured: then the password login stays available as break-glass (reach the form with `/login?password=1`). It is switched off for good by `passwordLoginDisabled` (Settings) or `DISABLE_PASSWORD_LOGIN=true`.

## Multi-instance

Nothing here keeps state in memory: users, roles and keys are read from the database per request, the user upsert is one atomic `INSERT ... ON CONFLICT`, and the role rules come from the shared settings. Several instances behind one PostgreSQL agree at once.

## Security notes

* The guard is deny-by-default for non-admins; there is no per-route opt-out to forget.
* The role is never read from the cookie.
* A user's `/api/keys` response contains their own keys' full strings (they are the owner). Other people's keys are never returned.
* Removing yourself from `ADMIN_USERS` while it is the only rule locks SSO administrators out: keep the break-glass password, or an administrator promoted by hand. The Users page refuses a role change or disabling that would leave no enabled administrator when the password login is off.
* A key an administrator switches off stays off: its owner can switch their own keys off and on, but not undo an administrator's switch.
* `/api/auth/oidc/test` and `/api/auth/saml/test` are administrator-only management routes (only the sign-in steps `start`, `callback`, `acs`, `metadata` are public). The stored client secret is used only for the issuer and client it was saved for.
* New keys created by a person are unrestricted (every provider account and model on the gateway) until teams or key limits restrict them.
* The id_token's nonce is compared with the one stored for the sign-in, and only asymmetric signature algorithms are accepted.

# Teams

A **team** has members and its **own provider accounts**. Every key belongs to one user and (once teams exist) one team, and a request made with a team's key can only be served by that team's accounts. Use it so that each team runs its own Claude Code accounts and nobody ends up on somebody else's subscription.

## Model

| | |
| --- | --- |
| Team | name (unique), description, optional **IdP group** |
| Members | people (`source` `manual` or `idp`); a person can be in several teams |
| Connection | `teamId` (at most one team) or `teamShared: true` (every team), stored with the connection; neither = unassigned |
| Key | `apiKeys.teamId`; `usageHistory.teamId` is filled from the key when usage is saved |

## Who can use which account

| Caller | Sees |
| --- | --- |
| key of team T | connections of T + connections marked **shared** |
| key without a team (installation keys, internal calls, no key) | connections that belong to **no team** + shared |

So team accounts are never reachable by installation keys either. With no team defined, no connection has a team and every key sees every account exactly as before.

Enforced in `getProviderCredentials` (`src/sse/services/auth.js`): the filter runs before availability, rate-limit locks, fallback and the round-robin choice, so a fallback, a retry or a combo member can never pick another team's account. The caller's team comes from `AsyncLocalStorage` set once per request by `withRequestContext` (`src/sse/services/requestContext.js`), wrapped around every `/v1` entry handler (chat, embeddings, images, TTS, STT, search, fetch, systemone, video, Gemini-native), so nothing has to be threaded through call chains and a code path that has no context behaves like an installation key (sees no team account) - it fails closed.

When a team has no account for the provider in the request: HTTP 403 `Your team "T" has no <provider> account. Ask an administrator to assign one to the team.` (and combos move on to the next member). When its accounts exist but are all rate-limited, the usual 503 with a reset time.

## Keys

* A user who is in a team gets that team for new keys (one team: automatic; several: `teamId` required; none while teams exist: refused). Administrators can create keys for any team or none, and move a key to another team.
* Removing a person from a team switches off the keys they had in it, and they cannot switch them back on. Deleting a team switches its keys off (they keep the dead team id, never "no team") and releases its accounts.
* A team linked to an **IdP group** gets members at sign-in (added when the group claim contains it, removed again when it no longer does). Only memberships created that way are ever removed; the ones an administrator added stay.

## Dashboard

* **Teams** (admin): create, link a group, members, assign accounts, usage per member, keys.
* **Provider connection editor** (admin): a Team select (no team / shared / a team).
* **My keys & usage** (user): their teams, the providers each team has, the team's 30-day usage (no other team, no per-member numbers).

## Not covered

* Membership and key revocation from an IdP group happen **at the person's next dashboard sign-in** (and a failed groups lookup keeps what is stored, it never removes anyone). A person removed from the group or offboarded at the IdP keeps working API keys until then; to cut access at once an administrator removes them from the team or disables them on the Users page.
* `/v1/models` lists what the key can use: its allow-list, and only providers it has an account for (its team's accounts and the shared ones; a key without a team sees the unassigned and shared ones). A combo is listed when at least one member can be served.
* Interactive provider logins add connections as unassigned; assign them afterwards.
* Budgets per team: see the quota feature (`MULTI_USER.md` is extended there).
