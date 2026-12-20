# Knowledge Login: Client Secret, id_token Bearer and Google Implementation Plan

Created: 2026-12-20
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature

## Summary

**Goal:** Make `sentinal knowledge login` work end to end with Google, and with any provider that
needs a client secret for the device grant or issues access tokens the server cannot verify.
This closes the master plan's "device grant with a client secret" follow-up.

**Architecture:** Three client-side additions to a login server's `oidc` block, all in the user
config only:

- `clientSecretEnv` / `clientSecretFile`: a client secret sent (form body, `client_secret_post`)
  to the token endpoint when polling, on refresh and on revocation. Inside the client it is held
  in a `Secret` wrapper whose `toString`, `toJSON` and `inspect` all print `[redacted]`.
- `bearer: "id_token"`: the client stores and sends the **id_token** instead of the opaque access
  token, and refreshes it. A refresh must return the same `issuer|sub|tenant` identity.
- The device response may name `verification_url` (Google) instead of RFC 8628's
  `verification_uri`.

There is one small server addition: `SENTINAL_KNOWLEDGE_SERVER_OIDC_ISSUER_ALIASES`, extra `iss`
values that the JWT check also accepts. Google documents both `https://accounts.google.com` and
`accounts.google.com` as id_token issuers, but `auth/jws.ts:205` compares `iss` exactly against
the discovered issuer. Otherwise the server already verifies JWTs with `typ: JWT` against
`OIDC_AUDIENCE`, and grants come from `OIDC_SUBJECT_GRANTS_FILE`.

**Tech Stack:** Bun, TypeScript, zod 4.

**Stacked on** PR #30 (`feat/knowledge-oidc-discovery-allowlist`): `oidc.endpointHosts` is what
lets Google's `oauth2.googleapis.com` endpoints through.

## Verified facts (Google, 2026-12-20)

From Google's "OAuth 2.0 for TV and Limited-Input Device Applications" guide and
`https://accounts.google.com/.well-known/openid-configuration`:

- Device code: `POST https://oauth2.googleapis.com/device/code` with `client_id` + `scope` (no
  secret). The response carries **`verification_url`** (not `verification_uri`).
- Polling: `POST https://oauth2.googleapis.com/token` requires `client_id`, **`client_secret`**,
  `device_code` and `grant_type`. Pending is HTTP 428 `authorization_pending`; slow_down and
  access_denied are 403. The poll loop branches on the `error` field, not the status, so these
  already work.
- Refresh: `client_secret` is "optional"; refresh tokens are always returned for devices.
- Allowed scopes for this flow: `openid`, `email`, `profile` (plus a few Drive/YouTube scopes).
  `offline_access`, Sentinal's default scope, is **not** in the list, so Google needs
  `scope: "openid email"`.
- Discovery: issuer `https://accounts.google.com`; device, token and revocation endpoints on
  `oauth2.googleapis.com`; `jwks_uri` on `www.googleapis.com` (server discovery only requires
  https for it); `token_endpoint_auth_methods_supported` `client_secret_post`,
  `client_secret_basic`.
- Google's guide says such apps "cannot keep secrets": the secret is not truly confidential, but it
  must still stay out of repositories and logs.

**Unverified (stated as such in the docs):**

- Whether Google's refresh response includes a new `id_token`. The guide's example shows none.
  The design does not depend on it: a refresh without an `id_token` fails with a clear warning,
  and the login stays valid until the id_token's own `exp` (about 1 hour).
- Which `iss` form a device-flow id_token carries. Handled by `OIDC_ISSUER_ALIASES` either way.
- Whether `hd` is present with scope `openid email` (Google documents `hd` for Workspace accounts
  without tying it to a scope).

## Scope

### In Scope

- `login-config.ts`: `clientSecretEnv` | `clientSecretFile` (at most one), resolved by `oidcFor`
  into a `Secret`. A missing variable or file, or an empty value, is an `oidcFor` error that names
  the variable or path, never the value. Also `bearer: "access_token" | "id_token"` (default
  `access_token`). `OidcConfig` gains `clientSecret?: Secret` and `bearer`.
- `login.ts`:
  - send `client_secret` when configured on device-grant polling and revocation (RFC 7009 §2.1:
    a confidential client authenticates to the revocation endpoint; Google ignores it, and it goes
    only to an endpoint that passed `endpointAllowed`);
  - accept `verification_url` as a fallback for `verification_uri`;
  - `bearer: "id_token"`: the store's `accessToken` is the id_token and `expiresAt` its `exp`;
    a response without an id_token is a login error;
  - `LoginStore.bearer` is recorded.
- `login-refresh.ts`:
  - send `client_secret` from the current oidc config;
  - an unresolvable secret (e.g. the sidecar lacks the shell's variable) makes `oidcFor` fail, so
    refresh is **refused** with a warning naming the server and the variable, and no request is
    sent (the PR #30 rule for an invalid config);
  - keep the store's bearer mode, and refuse when the config's `bearer` differs from the saved
    one (like a changed issuer);
  - in id_token mode: a response without an id_token fails with a warning; an id_token whose
    `issuer|sub|tenant` differs from the stored identity is refused and the store stays unchanged;
  - never log a secret.
- Server: `OIDC_ISSUER_ALIASES` (comma list, each a non-empty string) in `auth/config.ts`, passed
  through `auth/authenticate.ts` to `verifyJwt`, which accepts `iss` equal to the issuer or any
  alias. Introspection is unchanged.
- Tests that a Workspace user from an unmapped domain or subject authenticates but gets no grants:
  their data requests are `404 PROJECT_NOT_FOUND` and they create no rows.
- Docs: `docs/knowledge-server.md` (the keys, a Google example with placeholders, a recommendation
  for `clientSecretFile` because the sidecar may not see shell variables, removing the Limit);
  `docs/knowledge-server-operations.md` (a "Google (OIDC)" section: client type, server env,
  `OIDC_ISSUER_ALIASES=accounts.google.com`, that any Workspace account can authenticate so the
  grants file is the only gate, that personal accounts without `hd` are refused, and what is
  unverified); the master plan follow-up; `.sentinal/rules/sentinal-knowledge-server.md`.

### Out of Scope

- `client_secret_basic` (Google accepts `client_secret_post`; RFC 6749 lets clients use either).
  Can be added as `oidc.clientAuth` later.
- An inline `clientSecret` (user decision 2026-12-20: env or file only).
- A permission check on `clientSecretFile`. `tokenFile` has none either, and the client reads
  files through an injected reader without `stat`. The docs say to keep the file at 0600.
- A server-side tenant allow-list. Grants already fail closed for unmapped subjects; documented
  instead.
- A live test against Google. That needs a real client and a person to approve; tests use the fake
  IdP. If the user provides a client, a manual run is added to verification.

## Context for Implementer

- **Key files:**
  - `src/knowledge/client/login-config.ts`: `OidcSchema`, `oidcFor`, `endpointAllowed`
    (PR #30).
  - `src/knowledge/client/login.ts`: `deviceLogin` (device request ~:273, polling ~:297),
    `storeFromTokens` (:229), `logout` (revocation ~:350), `identityFromIdToken` (:173, decodes
    id_token claims, unverified; identity = `issuer|sub|tenant`).
  - `src/knowledge/client/login-refresh.ts`: `refreshOne` (`refusal()`, the POST, then
    `storeFromTokens`).
  - `src/knowledge/client/login-fixture.ts`: the fake IdP (`fakeIdp(script, disco, opts)`,
    `endpointBase`, `idToken()`).
  - `src/knowledge/client/token.ts`: `bearerFor` sends the store's `accessToken`, so id_token
    mode needs no change there.
  - `src/knowledge/auth/config.ts` (env table in the header), `auth/authenticate.ts`
    (`OidcSettings`), `auth/jws.ts:197-206` (`issuer` check).
  - `src/knowledge/server/subject-grants.ts` (+ test) for the unmapped-subject test.
- **Gotchas:**
  - Secrets and tokens are never logged or put in error messages. Leak tests cover warnings, login
    errors, printed lines, `knowledge servers` output, `JSON.stringify` / `Bun.inspect` of the
    resolved `OidcConfig`, and a fetch that throws an error.
  - `oidcFor` reads the env and files through `LoginConfigDeps` (`env`, `readFile`) and must
    never throw.
  - The refresh warning must name the server and the reason only.
  - id_token `exp` is seconds since the epoch; `expiresAt` is milliseconds.
- **Domain context:** the server's JWT verification (`auth/jws.ts`) accepts header `typ` `JWT`,
  `at+jwt` or `application/at+jwt`, requires `exp`, checks `iss` and `aud`, and the claims mapping
  requires the tenant claim and rejects subjects starting with `token:`. A Google id_token has
  `typ: JWT`, `aud` = the client id, a numeric `sub`, and `hd` only for Workspace accounts.

## Assumptions

- Google's token endpoint accepts `client_secret` in the form body (`client_secret_post` is listed
  in discovery, and the guide's example uses the body) — Tasks 3, 4.
- A Google id_token passes `verifyJwt` once its `iss` form is accepted — read from
  `auth/jws.ts:63,205,246`; Task 2 adds the alias.
- `identityFromIdToken` reads the tenant from `oidc.tenantClaim`, so `tenantClaim: "hd"` labels
  Google identities correctly — Task 3.

## Testing Strategy

- Unit: `login-config.test.ts` (secret from env/file, errors without the value, `Secret`
  redaction, `bearer`); `auth/jws.test.ts` + `auth/config.test.ts` (aliases);
  `subject-grants` / route test (an unmapped Workspace subject gets 404 and writes nothing);
  `login.test.ts` (secret in poll and revoke but not in the device request, `verification_url`,
  id_token bearer and expiry, a missing id_token, leak checks); `login-refresh.test.ts` (secret
  sent, unresolvable secret refused, id_token refresh, a missing id_token, an identity change, a
  bearer change, no secret in warnings).
- Full `bun test`, typecheck, plugin typecheck, eslint and prettier.

## Risks and Mitigations

| Risk                                                     | Likelihood | Impact | Mitigation                                                                         |
| -------------------------------------------------------- | ---------- | ------ | ---------------------------------------------------------------------------------- |
| The client secret leaks into a log, error or output      | Low        | Medium | `Secret` wrapper redacts on every conversion; leak tests over every output path      |
| The sidecar lacks the shell's secret variable            | Medium     | Low    | Refresh refused with a warning naming the variable; docs recommend `clientSecretFile` |
| Google's refresh omits the id_token → hourly re-login     | Medium     | Medium | A clear warning, documented as unverified; the login lasts until the id_token `exp`  |
| A refresh silently switches identity                     | Low        | High   | id_token identity compared with the stored one; mismatch refused                    |
| Any Workspace user authenticates                         | High       | Medium | Grants fail closed (tested); docs say the grants file is the only gate             |
| The secret goes to a non-allowed host                    | Low        | Medium | Sent only to endpoints that passed `endpointAllowed` (token, revocation)           |

## Pre-Mortem

1. **The secret is sent to the device-code endpoint** (Task 3) → Trigger: the fake IdP with
   `requireSecret` records `client_secret` on `/oauth/device`; the test asserts it is absent there.
2. **The id_token expiry is read in seconds as milliseconds** (Task 3) → Trigger: `bearerFor`
   reports "login token expired" immediately after login in the id_token test.
3. **Refresh in the sidecar runs without the secret** (Task 4) → Trigger: the refresh test with
   `clientSecretEnv` set but the variable missing from `env` sees a request reach the fake IdP.

## Execution Waves

**Wave 1**: client config (`login-config.ts`, fixture) ∥ server issuer aliases and the
unmapped-subject test (`auth/*`, `server/*`). No shared files.
**Wave 2**: login and logout (`login.ts`, fixture).
**Wave 3**: refresh (`login-refresh.ts`).
**Wave 4**: docs.

## Goal Verification

### Truths

1. `src/knowledge/client/login-config.ts` contains `clientSecretEnv`, `clientSecretFile` and
   `bearer`, and `JSON.stringify` of a resolved config does not contain the secret.
2. A fake IdP that requires `client_secret` on token polling completes `deviceLogin` with
   `clientSecretEnv` set; without it, login fails with `invalid_client`, and the secret value
   appears in no message (`login.test.ts`).
3. A device response with only `verification_url` prints that URL and logs in.
4. With `bearer: "id_token"`, the store's `accessToken` equals the issued id_token and
   `expiresAt` = `exp × 1000`. Refresh replaces it; a missing id_token or a different identity
   warns and leaves the store unchanged (`login-refresh.test.ts`).
5. `verifyJwt` accepts a token whose `iss` is a configured alias and rejects any other.
6. An authenticated subject without grants gets `404 PROJECT_NOT_FOUND` and writes no row.
7. `docs/knowledge-server-operations.md` has a "Google (OIDC)" section, and
   `docs/knowledge-server.md` no longer lists the client-secret Limit.

### Artifacts

| Artifact                                | Provides                                   | Exports                                    |
| --------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| `src/knowledge/client/login-config.ts`  | secret + bearer config                     | `oidcFor`, `OidcConfig`, `Secret`          |
| `src/knowledge/client/login.ts`         | secret, `verification_url`, id_token store | `deviceLogin`, `storeFromTokens`, `logout` |
| `src/knowledge/client/login-refresh.ts` | secret, id_token and identity on refresh   | `refreshLogins`                            |
| `src/knowledge/auth/jws.ts`             | issuer aliases                             | `verifyJwt`                                |

### Key Links

| From                                    | To                        | Via           | Pattern         |
| --------------------------------------- | ------------------------- | ------------- | --------------- |
| `src/knowledge/client/login.ts`         | `OidcConfig.clientSecret` | poll + revoke | `client_secret` |
| `src/knowledge/client/login-refresh.ts` | `OidcConfig.clientSecret` | refresh POST  | `client_secret` |
| `src/knowledge/client/login-refresh.ts` | `storeFromTokens`         | bearer mode   | `bearer`        |
| `src/knowledge/auth/config.ts`          | `verifyJwt`               | settings      | `issuerAliases` |

## Progress Tracking

- [x] Task 1: `clientSecretEnv` / `clientSecretFile` / `bearer` config (Wave 1)
- [x] Task 2: Server: `OIDC_ISSUER_ALIASES` + unmapped-subject test (Wave 1)
- [x] Task 3: Login + logout: secret, `verification_url`, id_token bearer (Wave 2)
- [x] Task 4: Refresh: secret, id_token, identity and bearer checks (Wave 3)
- [x] Task 5: Docs: Google setup (Wave 4)
      **Total Tasks:** 5 | **Completed:** 5 | **Remaining:** 0

## Implementation Notes

- Tests for Tasks 3 and 4 live in new files (`login-google.test.ts`,
  `login-refresh-google.test.ts`) rather than the existing suites.
- Task 2's unmapped-subject test passed on first run: the server already refused such subjects;
  the test pins it. It builds its own app (the shared `app-fixture.ts` has fixed users).
- Task 4's "unresolvable secret → refused" case passed on first run (PR #30's invalid-config
  refusal); pinned by test.
- `src/knowledge/client/login.ts` is 421 lines (over the 400 warning, under the 600 block).
- Files touched beyond the task lists: `auth/jws.ts` (named in Key files), `auth/integration.test.ts`,
  the master plan and the dev rule (both listed in Scope).

## Implementation Tasks

### Task 1: `clientSecretEnv` / `clientSecretFile` / `bearer` config

**Objective:** Resolve the secret and bearer mode from the user config without ever exposing the
secret.
**Dependencies:** None
**Wave:** 1

**Files:**

- Modify: `src/knowledge/client/login-config.ts`, `src/knowledge/client/login-fixture.ts`
  (`OIDC` gains `bearer: "access_token"`)
- Test: `src/knowledge/client/login-config.test.ts`

**Key Decisions / Notes:**

- Schema: `clientSecretEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)`,
  `clientSecretFile: z.string().min(1)`, refined to at most one;
  `bearer: z.enum(["access_token", "id_token"])`.
- `class Secret { #v; reveal(): string; toString/toJSON/[Symbol.for("nodejs.util.inspect.custom")]
→ "[redacted]" }`.
- `oidcFor` resolves the secret with `d.env[name]?.trim()` / `d.readFile(path)?.trim()` in a
  try/catch. Empty or missing → `{ok:false, error: "<server>: oidc.clientSecretEnv <VAR> is not
set"}` / `"… oidc.clientSecretFile <path> is missing or empty"`, never the value.

**Definition of Done:**

- [ ] Secret read from the env and from a file; both set → error; missing/empty → error naming the
      var/path, not containing any secret
- [ ] `JSON.stringify`, `String()` and `Bun.inspect` of the resolved config show `[redacted]`
- [ ] `bearer` defaults to `access_token`; an unknown value → error

**Verify:** `bun test src/knowledge/client/login-config.test.ts`

### Task 2: Server: `OIDC_ISSUER_ALIASES` + unmapped-subject test

**Objective:** The server accepts Google's bare issuer form, and an authenticated subject without
grants is proven to reach nothing.
**Dependencies:** None
**Wave:** 1

**Files:**

- Modify: `src/knowledge/auth/config.ts`, `src/knowledge/auth/authenticate.ts`,
  `src/knowledge/auth/jws.ts`
- Test: `src/knowledge/auth/jws.test.ts`, `src/knowledge/auth/config.test.ts`,
  `src/knowledge/server/subject-grants.test.ts` (or the nearest OIDC route test)

**Key Decisions / Notes:**

- `OidcSettings.issuerAliases?: string[]`; `verifyJwt` opts `issuerAliases`; the check is
  `iss === issuer || aliases.includes(iss)`. Empty entries in the env list are a config error.
- Introspection keeps its exact issuer check (Google has none; no other provider needs aliases).
- The unmapped test uses a fake-IdP JWT with a tenant claim and a subject absent from the grants
  file: a project read and an observation write both answer `404 PROJECT_NOT_FOUND`, and storage
  holds no new row.

**Definition of Done:**

- [ ] Alias accepted; an unrelated `iss` still "issuer mismatch"; default (no aliases) unchanged
- [ ] Unmapped subject: 404 on read and write, no row

**Verify:** `bun test src/knowledge/auth/ src/knowledge/server/subject-grants.test.ts`

### Task 3: Login + logout: secret, `verification_url`, id_token bearer

**Objective:** The device flow works against a Google-shaped provider.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Modify: `src/knowledge/client/login.ts`, `src/knowledge/client/login-fixture.ts`
- Test: `src/knowledge/client/login.test.ts`

**Key Decisions / Notes:**

- Polling and revocation add `client_secret: oidc.clientSecret.reveal()` when set. The device
  request never carries it.
- `const verify = str(auth.body.verification_uri) ?? str(auth.body.verification_url)`.
- `storeFromTokens(body, base, now, keep, bearer = "access_token")`. For `id_token`: take
  `id_token`, `expiresAt` = `exp * 1000` from its claims (decoded like `identityFromIdToken`); no
  id_token or no numeric `exp` → `null`; the store records `bearer: "id_token"`. Access-token mode
  keeps today's output and records no `bearer` key (absent = access_token).
- Login error for a missing id_token: "the token response has no id_token (oidc.bearer is
  id_token)".
- Fake IdP options: `requireSecret?: string` (the token endpoint answers `401 invalid_client`
  without the right secret; every endpoint records whether it received one),
  `verificationUrlKey?: "verification_url"`, `refreshIdToken?: boolean | (() => string)`.

**Definition of Done:**

- [ ] Login with the secret succeeds; without it, the login error names `invalid_client`; the
      secret appears in no printed line, error, or thrown-fetch error message
- [ ] The device request carries no `client_secret`; revocation does
- [ ] `verification_url`-only response works
- [ ] id_token mode stores the id_token with `expiresAt` from `exp`, and `bearerFor` returns it

**Verify:** `bun test src/knowledge/client/login.test.ts src/knowledge/client/token.test.ts`

### Task 4: Refresh: secret, id_token, identity and bearer checks

**Objective:** Refresh keeps a Google login alive when the provider allows it, and fails clearly
otherwise.
**Dependencies:** Task 3
**Wave:** 3

**Files:**

- Modify: `src/knowledge/client/login-refresh.ts`
- Test: `src/knowledge/client/login-refresh.test.ts`

**Key Decisions / Notes:**

- An `oidcFor` error (incl. an unresolvable secret) is already a refusal (PR #30); the test pins
  that the warning names the variable and no request is sent.
- `refusal()` also refuses `cfg.oidc.bearer !== (store.bearer ?? "access_token")` → "the
  configured bearer changed since login".
- The POST body adds `client_secret` when configured. Without an oidc lookup, no secret is sent.
- `storeFromTokens(..., store.bearer ?? "access_token")`. `null` in id_token mode → `failed`,
  "the provider returned no id_token on refresh; run sentinal knowledge login".
- id_token mode: `identityFromIdToken(new, tenantClaim) !== store.identity` → `failed`, "the
  refreshed id_token names a different identity; run sentinal knowledge login"; store unchanged.

**Definition of Done:**

- [ ] The refresh POST carries the secret when configured; warnings never contain it
- [ ] Unresolvable secret → refused, no request, warning names the variable
- [ ] id_token mode: a new id_token replaces the store; no id_token or another identity →
      warning, store unchanged
- [ ] A changed `bearer` → refused, no request

**Verify:** `bun test src/knowledge/client/login-refresh.test.ts src/cli/commands/knowledge/`

### Task 5: Docs: Google setup

**Objective:** A user and an operator can set up Google from the docs alone, without being told
more than was verified.
**Dependencies:** Task 4
**Wave:** 4

**Files:**

- Modify: `docs/knowledge-server.md`, `docs/knowledge-server-operations.md`,
  `docs/plans/2026-12-18-distributed-knowledge-server.md`,
  `.sentinal/rules/sentinal-knowledge-server.md`, `src/knowledge/auth/config.ts` header table
  (if not done in Task 2)
- Test: `deploy/tests/ops-doc.test.ts` (extend if it lists env variables or sections)

**Key Decisions / Notes:**

- The client example (placeholders only):

  ```json
  "oidc": {
    "issuer": "https://accounts.google.com",
    "clientId": "<client-id>.apps.googleusercontent.com",
    "clientSecretFile": "~/.config/sentinal/google-client-secret",
    "endpointHosts": ["oauth2.googleapis.com"],
    "scope": "openid email",
    "tenantClaim": "hd",
    "bearer": "id_token"
  }
  ```

- Operations: create a "TVs and Limited Input devices" client. Set
  `OIDC_ISSUER=https://accounts.google.com`, `OIDC_ISSUER_ALIASES=accounts.google.com`,
  `OIDC_AUDIENCE` = the client id, `OIDC_TENANT_CLAIM=hd`, and map subjects in
  `OIDC_SUBJECT_GRANTS_FILE` (tenant = the Workspace domain). Warn that **any** Workspace account
  can authenticate (the secret is not confidential), so the grants file is the only gate; personal
  accounts have no `hd` and are refused. List the three unverified points, and say refresh was
  tested only against a fake provider.
- Remove the client-secret Limit, and mark the master plan follow-up done.

**Definition of Done:**

- [ ] No doc says client-secret providers are unsupported; no doc claims a live Google test
- [ ] Full `bun test`, typecheck, plugin typecheck, eslint and prettier clean

**Verify:** `bun test`; `bun run typecheck && bun run typecheck:plugin`
