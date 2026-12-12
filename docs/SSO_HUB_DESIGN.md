# PHPTer: Design (v1, draft)

| | |
|---|---|
| Status | Draft for review |
| Date | 2026-12-11 |
| Stack | **Angular** (browser UI) · **GraphQL** (webonyx/graphql-php) · **PHP 8.3** (Slim 4 for HTTP, PDO for SQLite or MySQL) |

---

## 1. Goal

One NFC tag signs a person in to every website that uses the hub. Websites never see tags, secrets or passwords. They redirect the browser to the hub, and the hub sends the browser back with a one-time code.

**In scope**
- Tap-to-sign-in on Android Chrome (Web NFC) and on iPhone via the tag's URL.
- QR sign-in: a desktop with no NFC shows a QR code. An Android phone scans it, taps its tag, and the desktop signs in automatically.
- A single hub session, so after one sign-in the hub redirects to other websites without asking for a tap again (until the session expires).
- Websites that are registered with the hub can create users and verify logins.

**Out of scope for v1**
- Multiple tags per user (one tag per user is decided, §11).
- iPhone approval of a QR request (iPhones cannot use Web NFC; see §6.3).
- Secret rotation, second factors, scoped tags.

---

## 2. Actors

| Actor | What it is |
|---|---|
| **Browser** | Any browser. Angular app served by the hub. |
| **Phone** | Android Chrome for tapping and QR approval. iPhone Safari for tapping only. |
| **Hub** | This service: Angular UI, PHP GraphQL API, database. |
| **Website** | A registered relying site (your other projects). Calls the hub from its server with its own credentials. |

---

## 3. Data model

Text IDs (random, 128-bit, base64url), epoch-millisecond timestamps, `STRICT` SQLite tables.

```sql
CREATE TABLE websites (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,                 -- shown on the phone and login pages
  secret_hash     TEXT NOT NULL,                 -- SHA-256 of the site's API secret
  return_urls     TEXT NOT NULL,                 -- JSON array of exact-match https URLs
  can_create_users INTEGER NOT NULL DEFAULT 0,   -- boolean
  created_at      INTEGER NOT NULL,
  deleted_at      INTEGER                        -- NULL = active
) STRICT;

CREATE TABLE users (
  id               TEXT PRIMARY KEY,
  username         TEXT NOT NULL,
  username_norm    TEXT NOT NULL UNIQUE,         -- NFKC, lower-cased
  website_id       TEXT NOT NULL REFERENCES websites(id),  -- the site that created the user
  -- information needed to verify the tag
  tag_format_version INTEGER NOT NULL,
  tag_model        TEXT NOT NULL CHECK (tag_model IN ('NTAG213','NTAG215','NTAG216')),
  tag_pepper_kid   TEXT NOT NULL,
  tag_secret_hash  TEXT NOT NULL UNIQUE,         -- HMAC-SHA-256 hex
  created_at       INTEGER NOT NULL,
  deleted_at       INTEGER                       -- NULL = active; set = disabled
) STRICT;

CREATE TABLE login_requests (
  id              TEXT PRIMARY KEY,
  website_id      TEXT NOT NULL REFERENCES websites(id),
  return_url      TEXT NOT NULL,                 -- validated against websites.return_urls
  state           TEXT NOT NULL,                 -- echoed back to the website
  method          TEXT NOT NULL CHECK (method IN ('nfc','qr')),
  poll_token_hash TEXT,                          -- QR only; held by the desktop
  status          TEXT NOT NULL CHECK (status IN ('pending','approved','used','expired')),
  user_id         TEXT REFERENCES users(id),     -- set on approval
  code_hash       TEXT,                          -- SHA-256 of the one-time code
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  completed_at    INTEGER
) STRICT;

CREATE TABLE hub_sessions (
  id_hash         TEXT PRIMARY KEY,              -- SHA-256 of the cookie token
  user_id         TEXT NOT NULL REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL               -- created_at + 1 day
) STRICT;
```

Rules:
- Every login checks `users.deleted_at IS NULL` and `websites.deleted_at IS NULL`.
- "Deleting" a user or website only sets `deleted_at`. Rows are never removed, so the audit trail stays intact.
- A deleted user's tag stops working immediately. A deleted username is not reused. `username_norm` is unique, and a deleted user is restored by clearing `deleted_at` (§11).

---

## 4. Keys and secrets

| Secret | Where it lives | Purpose |
|---|---|---|
| Tag pepper `kid` → 32 bytes | Server environment or secret store, never the database | HMAC of the tag secret |
| Website secret | Shown once when the website is registered; stored as SHA-256 | Website calls to the hub |
| Hub session cookie | Browser; SHA-256 stored | Single sign-on across websites |
| Login-request poll token | Desktop memory; SHA-256 stored | Lets only the desktop that showed the QR collect its code |

Website secrets are high-entropy random strings (32 bytes), so a fast hash is enough. Compare with `hash_equals`.

---

## 5. The tag

The tag holds format v1, with the hub's domain as the host:

```
https://sso.example.com/t/1{kid}#{secret}
```

- The tag points at the hub only. Websites never receive the secret.
- The hub domain is part of the tag. Changing the domain means rewriting every tag.
- Sizing and capacity: an NTAG 216 gives 591 secret bytes. Keep the 256-bit minimum.

---

## 6. Flows

### 6.1 Website starts a login (server to server)

```
Browser ── GET /protected ──▶ Website (no session)
Website ── createLoginRequest(returnUrl, state) ──▶ Hub   [site credentials]
Hub     ── { loginUrl: https://sso.example.com/login?r=<requestId> } ──▶ Website
Website ── 302 to loginUrl ──▶ Browser
```

- `returnUrl` must exactly match one entry in `websites.return_urls`, otherwise the hub refuses. This prevents open redirects.
- `state` is a random value the website keeps in its own session and checks on return. It defeats login CSRF.
- The request expires after 3 minutes.

### 6.2 Hub login, with a tag tap (Android in-page, or iPhone via the tag URL)

```
Browser ── GET /login?r=<id> ──▶ Hub
  if a valid hub session cookie exists:
      issue code ──▶ 302 to returnUrl?code=…&state=…      (no tap needed)
  else:
      show "Tap your tag" (Android) or "Scan QR" (desktop)
Android: Web NFC reads https://sso.example.com/t/1a7#secret
         ──▶ verifyTag(requestId, formatVersion, keyId, secret)
iPhone:  tag opens /t/1a7#secret in a new tab
         ──▶ the same verifyTag call, bound to the requestId via the pre-login cookie
Hub:     verify HMAC, check user and website are active,
         mark request approved, create hub session cookie,
         issue one-time code ──▶ browser redirected to returnUrl?code=…&state=…
```

Notes:
- The hub session cookie is `HttpOnly; Secure; SameSite=Lax`. Use **Lax, not Strict**. Strict cookies are not sent on the cross-site redirect from a website, so single sign-on would never work.
- The fragment is stripped with `history.replaceState` before the verify call.

### 6.3 QR sign-in for a desktop with no NFC

```
Desktop ── GET /login?r=<id> ──▶ Hub  (no session, no NFC)
Desktop: chooses "Scan QR". Hub returns pollToken to the desktop once,
         stores only its hash, and shows QR:  https://sso.example.com/a/<requestId>
Desktop: shows a 2-character check code (e.g. "K7") and polls
         qrStatus(requestId, pollToken) every 2 s.

Android: camera opens /a/<requestId>
         shows: "Sign in to <Website name> on your computer?  Check code: K7"
         user taps Approve, then taps their tag (Web NFC)
         ──▶ approveQrLogin(requestId, formatVersion, keyId, secret)
Hub:     approves the request, records user_id, issues the one-time code.

Desktop: qrStatus returns status=approved and redirectUrl = returnUrl?code=…&state=…
         Desktop navigates to redirectUrl automatically.
```

Why each control is there:
- **Only the desktop can collect the code.** The poll token stops someone who merely saw the QR from taking the sign-in.
- **Check code on both screens.** If an attacker starts a request and a victim approves it, the codes will not match the attacker's screen. The phone shows the website's name so the user can refuse a site they did not expect.
- **Two minutes, single use.** Expired and used requests return `FLOW_EXPIRED`.
- **Approval needs a tag tap.** Scanning a QR code alone signs nobody in.

iPhone approval of a QR request is not in v1. iPhones cannot use Web NFC, so the approval step would need a different path. Test later on a device if needed.

### 6.4 Website receives the user

```
Website ── GET returnUrl?code=…&state=…
  1. check state matches the session it stored
  2. exchangeCode(code)   [site credentials]  → { userId, username }
  3. create its own session for userId
```

- Codes are random, 60 seconds, single use, and bound to the website that asked. Another website's credentials cannot redeem the code.
- `exchangeCode` fails with `FLOW_EXPIRED` for any code that is used, expired or wrong.

### 6.5 Website creates a user

```
Website ── createUser(username) ──▶ Hub   [site with can_create_users = 1]
Hub     ── { registrationUrl: https://sso.example.com/register/<token> } ──▶ Website
User    ── opens registrationUrl on Android Chrome, writes the tag (with the overwrite dialog) ──▶ Hub
Hub     ── user row created with website_id = the calling website; token is single use, 24 h
```

- Only `can_create_users` websites may call `createUser`.
- Registration is the only time a tag is written. Verifying a tag never writes it.

---

## 7. GraphQL API

One endpoint, `POST /graphql`. The hub has two groups of operations, and both use the same schema.

**Browser operations** (Angular, cookies and CSRF header):

```graphql
type Query {
  me: User                                        # the hub session's user, or null
  loginRequest(id: ID!): LoginRequestInfo         # site name, status, check code
  qrStatus(requestId: ID!, pollToken: String!): QrStatus!
}
type Mutation {
  verifyTag(requestId: ID, input: TagProof!): LoginResult!    # NFC login
  approveQrLogin(requestId: ID!, input: TagProof!): Boolean!  # phone approves desktop
  logout: Boolean!
}
input TagProof { formatVersion: Int!  keyId: String!  secret: String! }
type LoginResult { redirectUrl: String }          # the returnUrl with code and state
type QrStatus { status: String!  redirectUrl: String }
```

**Website operations** (server to server, `Authorization: Bearer <siteId>.<secret>`):

```graphql
type Mutation {
  createLoginRequest(returnUrl: String!, state: String!): LoginRequest!   # loginUrl, requestId
  exchangeCode(code: String!): SiteUser!                                 # single use
  createUser(username: String!): RegistrationLink!                       # needs can_create_users
  getUser(userId: ID!): SiteUser                                         # null if deleted
}
type SiteUser { id: ID!  username: String! }
```

- `verifyTag` and `approveQrLogin` never return the user's details, only the redirect.
- Errors are uniform: `AUTH_FAILED` for any tag failure, `RATE_LIMITED` with `retryAfter`, `FLOW_EXPIRED`, and `BAD_USER_INPUT`.
- Introspection is off in production. Depth limit 8 and a 64 KB body limit.

---

## 8. Security summary

| Risk | Control |
|---|---|
| Open redirect | Exact match against `websites.return_urls`, checked at `createLoginRequest` and again at redirect |
| Login CSRF / session swap | `state` value, single-use codes bound to the website, check code on QR |
| Website impersonation | Website secret per site, hashed; `can_create_users` checked server-side |
| Tag cloning | Inherent. Revoke with `deleted_at`; a single tag per user limits what a stolen tag reaches. |
| Code interception | Single use, 60 s, sent only in the redirect query, never logged (the site must not log `code`) |
| Brute force | Rate limits per IP and per username; uniform errors |
| Desktop collects someone else's code | Poll token, held by the desktop only |
| SSO session theft | HttpOnly, Secure, Lax; expires 24 h after sign-in; logout clears it |
| Deleted accounts or sites | `deleted_at` checked on every use |

Log hygiene: the hub logs request IDs, website IDs and outcomes. It never logs secrets, tag fragments, codes, session tokens or website secrets.

---

## 9. Hub structure

```
sso-hub/
├─ public/index.php            Slim app: GraphQL route, /login, /a/:id, /t/:fmt, /register/:token, Angular assets
├─ src/
│  ├─ Graphql/                 schema (types, resolvers, uniform error mapping)
│  ├─ Auth/                    TagVerifier, SessionService, CodeService, SiteAuth
│  ├─ Flow/                    LoginRequestService (create, approve, poll, expire)
│  ├─ Db/                      PDO factory (sqlite / mysql), migrations
│  ├─ Cli/                     operator commands: add-website, disable-website, add-user (step 6)
│  └─ Http/                    cookie helpers, CSRF and Origin checks, rate limiter
├─ migrations/0001_init.sql
├─ web/                        Angular app: /login, /tap, /qr, /approve/:id, /register/:token
└─ client-php/                 small, copyable library for websites (no Composer path dependency)
```

**Dependencies:** `slim/slim`, `webonyx/graphql-php`, PHP `pdo`, `sodium` or `hash`. No others. Keep it copyable, as the repo rules require (no `file:` or submodule links).

**Config:** `SQLITE_PATH` (dev) or `MYSQL_DSN`, `TAG_PEPPERS` (kid → base64 key), `HUB_ORIGIN`, `SESSION_HOURS=24`, `LOGIN_REQUEST_MINUTES=3`, `QR_REQUEST_MINUTES=2`.

**Client library (`client-php/`)** has three functions: `createLoginRequest()` returns the redirect URL; `handleReturn($query, $sessionState)` checks state and calls `exchangeCode`; `getUser($id)` checks the account is still active.

---

## 10. Build order

1. **Schema and migration** (SQLite and MySQL), with the tag verifier ported with its test vectors.
2. **Hub login by tag**: `/login`, `verifyTag`, hub session, `/t/:fmt`. Test on Android and iPhone.
3. **Website integration**: `createLoginRequest`, `exchangeCode`, `client-php`, and a sample site. Test single sign-on: a second website skips the tap.
4. **QR sign-in**: `/a/:id`, `approveQrLogin`, `qrStatus` polling, check code. Test on a desktop with an Android phone.
5. **Website-created users**: `createUser` and the registration page.
6. **Admin**: register and disable websites (set `deleted_at`), set `can_create_users`. A CLI is enough for v1.

Acceptance for step 4: a desktop with no NFC is signed in and redirected to the original website within 5 seconds of the phone approving.

---

## 11. Decisions

**Decided**
1. **One tag per user.** The tag verification fields live on the `users` row. Several tags per account are dropped for v1, so no separate `tags` table is needed.
2. **The same user ID for every website.** The hub returns the same `user.id` to every website, so one tag gives the same identity everywhere. Websites can therefore link their accounts. Per-website IDs are not planned.

3. **Deleted usernames are not reused.** `username_norm` stays unique. A deleted user is restored by clearing `deleted_at`, never by creating a new row.
4. **Only you can register websites.** Websites are added through the operator CLI in step 6. No website can register itself or another site.
5. **Hub session lasts one day.** A single 24-hour expiry from sign-in, with no sliding idle timeout. After that, the next website redirect asks for a tap again.
