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
