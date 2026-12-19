# Knowledge Login: OIDC Discovery Allow-List Implementation Plan

Created: 2026-12-19
Status: IN_PROGRESS
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature

## Summary

**Goal:** Let `sentinal knowledge login` work with identity providers whose OAuth endpoints are on
another host than the issuer, through an explicit per-server allow-list of exact hosts. This closes
the last discovery follow-up of the distributed knowledge server. Providers that also require a
client secret for the device grant (Google may be one) still cannot log in. That is recorded as a
new follow-up, and the docs do not present any such provider as working.

**Architecture:** A login server's `oidc` block gains `endpointHosts: string[]` (exact hosts,
optional port). One shared helper decides whether an endpoint may receive tokens: it must be https
(http only on loopback) and its host must be the issuer's host or one of `endpointHosts`. Discovery
(login and logout) and the refresh job both use that helper. Refresh re-checks the token endpoint
saved at login against the **current** config, so removing a host stops refreshes there.

**Tech Stack:** Bun, TypeScript, zod 4.

## Scope

### In Scope

- `oidc.endpointHosts` in the user config (`login-config.ts`): validated and normalized
  (lowercase, default port 443 dropped, no scheme, path, userinfo or wildcard).
- `discover()` accepts endpoints on an allowed host; the error message names `endpointHosts`.
- The refresh job re-checks the saved `tokenEndpoint` against the server's current oidc config.
  It refuses, with a warning that names the reason and asks for a new login, when:
  - the config's issuer differs from the saved one;
  - the server's oidc config is invalid or missing (the warning says the config is invalid, not
    that a host was refused);
  - the endpoint's host is not allowed.
  A refresh with no oidc lookup at all (the deps omit it) keeps login's own rule: only the saved
  issuer's host.
- Docs: `docs/knowledge-server.md` (server keys, the login section, removing the Limit),
  `docs/plans/2026-12-18-distributed-knowledge-server.md` (follow-up done),
  `.sentinal/rules/sentinal-knowledge-server.md` (client gotcha).

### Out of Scope

- Wildcard or suffix hosts (user decision 2026-12-19: exact hosts only).
- Client secrets or other provider-specific extras of the device grant. Sentinal sends only
  `client_id`, as today. Recorded as a new Deferred follow-up in the master plan (Task 4).
- IPv6 literals and non-ASCII host names in `endpointHosts`: IDN hosts must be written in
  punycode, and IPv6 is rejected by the schema.
- The server's own discovery (`src/knowledge/auth/discovery.ts`). It already accepts a `jwks_uri`
  on any https host, and it sends no tokens to the IdP's token endpoint.
- Backward compatibility (no deployed users; the new key is optional anyway).

## Context for Implementer

- **Key files:**
  - `src/knowledge/client/login-config.ts`: `OidcSchema` (:18), `OidcConfig` (:28), `oidcFor(d,
name)` (:75), which reads the raw user config (`$SENTINAL_HOME/knowledge.json` or
    `SENTINAL_KNOWLEDGE_CONFIG`), never a project file.
  - `src/knowledge/client/login.ts`: `discover(fetch, issuer)` (:115) is the host check at :156-162
    (D8: "tokens go to the configured issuer only"). `deviceLogin` (:262) and `logout` (:346) call
    it. The `LoginStore` (:44) saves `tokenEndpoint` and `issuer`.
  - `src/knowledge/client/login-refresh.ts`: `refreshOne` (:43) checks only `isAllowedServerUrl`
    (:56) before POSTing the refresh token. Its callers are `refreshLogins` (CLI,
    `src/cli/commands/knowledge/context.ts:76`) and `createLoginRefresher` (sidecar,
    `src/knowledge/client/index.ts:268`). Both have `env` / `readFile` / `homedir` available.
- **Patterns:** `isAllowedServerUrl` (`protocol/client-config.ts`) for https/loopback;
  `hostOf()` (`login.ts:104`) compares `URL.host` lowercased. `new URL("https://" + entry).host`
  canonicalizes an entry (lowercase, `:443` dropped).
- **Gotchas:**
  - A refresh failure must stay a warning naming the server only, never a secret and never a throw
    (`login-refresh.ts` header).
  - Never move the oidc config into project files (D10: a project file must not carry credentials
    or redirect tokens). The docs warn that `SENTINAL_KNOWLEDGE_CONFIG` decides which hosts receive
    refresh tokens, so it must never point at a file inside a repository.
  - The match is exact on `host[:port]`: listing `h` does not allow `h:8443`.
- **Domain context (D8):** a refresh token goes to the token endpoint on every refresh, so every
  allowed host is a host trusted with long-lived credentials. That is why the hosts are exact and
  opt-in.

## Assumptions

- `URL.host` omits the default https port and lowercases the host, so normalized entries compare
  equal to `new URL(endpoint).host` (WHATWG URL) — Tasks 1–3.
- The refresh callers can build `LoginConfigDeps` (`env`, `readFile`, `homedir`):
  `context.ts:70-73`, `index.ts:96-97` — Task 3.

## Testing Strategy

- Unit: `login-config.test.ts` (schema, normalization), `login.test.ts` (a fake IdP with endpoints
  on another host, allowed and refused, also for logout's revocation), `login-refresh.test.ts`
  (re-check: allowed, refused after the host is removed, fallback without config).
- Full `bun test`, typecheck, plugin typecheck, eslint and prettier before the PR.

## Risks and Mitigations

| Risk                                                          | Likelihood | Impact | Mitigation                                                                          |
| ------------------------------------------------------------- | ---------- | ------ | ----------------------------------------------------------------------------------- |
| An entry like `https://host/` or `*.x` is silently mis-read     | Medium     | High   | Strict schema: a bare host with optional port only; invalid → `oidcFor` error       |
| Refresh keeps sending tokens to a removed host                | Low        | High   | Refresh re-checks against the current config (test: remove the host → refused)     |
| A config error looks like a refused host                      | Medium     | Low    | Refresh names the config error; test a malformed entry                              |
| A changed issuer keeps refreshing at the old endpoint         | Low        | High   | Refresh refuses when the config issuer ≠ the saved issuer; test it                  |

## Pre-Mortem

1. **The port mismatch** (Task 1) → Trigger: a test with `endpointHosts: ["oauth2.example:443"]`
   and an endpoint `https://oauth2.example/token` is refused.
2. **Refresh silently stops for normal logins** (Task 3) → Trigger: the existing
   `login-refresh.test.ts` "should refresh a token near expiry" fails once the re-check is added.

## Execution Waves

**Wave 1**: config and helper (`login-config.ts`).
**Wave 2** (parallel): discovery (`login.ts`) and refresh (`login-refresh.ts` plus its two
callers). Each uses Task 1's helper, and they touch disjoint files.
**Wave 3**: docs.

## Goal Verification

### Truths

1. `src/knowledge/client/login-config.ts` contains `endpointHosts` and exports
   `endpointAllowed`.
2. With `endpointHosts: ["oauth2.example"]`, a discovery document whose token, device and
   revocation endpoints are on `https://oauth2.example` logs in (`login.test.ts`); without the
   entry the same document is refused with a message naming `endpointHosts`.
3. `src/knowledge/client/login-refresh.ts` calls `endpointAllowed` before the refresh POST; a
   saved token endpoint whose host was removed from `endpointHosts` is refused with a warning,
   and no request is sent (`login-refresh.test.ts`).
4. `docs/knowledge-server.md` no longer lists the "endpoints on another host" Limit and documents
   `endpointHosts`.

### Artifacts

| Artifact                                  | Provides                         | Exports                           |
| ----------------------------------------- | -------------------------------- | --------------------------------- |
| `src/knowledge/client/login-config.ts`    | allow-list config + check        | `endpointAllowed`, `OidcConfig`   |
| `src/knowledge/client/login.ts`           | discovery honours the allow-list | `discover`, `deviceLogin`, `logout` |
| `src/knowledge/client/login-refresh.ts`   | refresh re-check                 | `refreshLogins`, `createLoginRefresher` |

### Key Links

| From                                   | To                  | Via          | Pattern              |
| -------------------------------------- | ------------------- | ------------ | -------------------- |
| `src/knowledge/client/login.ts`        | `login-config.ts`   | host check   | `endpointAllowed\(`  |
| `src/knowledge/client/login-refresh.ts`| `login-config.ts`   | re-check     | `endpointAllowed\(`  |
| `src/cli/commands/knowledge/context.ts`| `login-refresh.ts`  | oidc lookup  | `oidc:`              |
| `src/knowledge/client/index.ts`        | `login-refresh.ts`  | oidc lookup  | `oidc:`              |

## Progress Tracking

- [x] Task 1: `oidc.endpointHosts` + `endpointAllowed` (Wave 1)
- [x] Task 2: Discovery honours the allow-list (Wave 2)
- [x] Task 3: Refresh re-checks the token endpoint (Wave 2)
- [ ] Task 4: Docs (Wave 3)
      **Total Tasks:** 4 | **Completed:** 3 | **Remaining:** 1

## Implementation Tasks

### Task 1: `oidc.endpointHosts` + `endpointAllowed`

**Objective:** Parse the allow-list and provide the one shared decision.
**Dependencies:** None
**Wave:** 1

**Files:**

- Modify: `src/knowledge/client/login-config.ts`
- Test: `src/knowledge/client/login-config.test.ts`

**Key Decisions / Notes:**

- Schema: `endpointHosts: z.array(z.string()).max(10)`, optional. Each entry must match
  `/^[A-Za-z0-9.-]+(:\d{1,5})?$/`, and is normalized inside the schema (refine/transform with a
  try/catch) via `new URL("https://" + e).host`, so an entry that does not parse (e.g. `x:99999`)
  is a validation error and `oidcFor` never throws. Duplicates are removed.
  `OidcConfig.endpointHosts: string[]` defaults to `[]`; the existing `toEqual` at
  `login-config.test.ts:23` gains it.
- `endpointAllowed(url, issuer, endpointHosts): boolean` = `isAllowedServerUrl(url)` and
  `host(url) ∈ {host(issuer)} ∪ endpointHosts`. A malformed url → false.

**Definition of Done:**

- [ ] `oidcFor` returns normalized hosts (`OAuth2.Example:443` → `oauth2.example`)
- [ ] `https://x`, `*.x`, `x/path`, `user@x`, `x:99999`, `[::1]` → `oidcFor` error (no throw)
- [ ] `endpointAllowed` refuses `h:8443` when only `h` is listed
- [ ] `endpointAllowed` accepts the issuer host and listed hosts, and refuses others and http

**Verify:** `bun test src/knowledge/client/login-config.test.ts`

### Task 2: Discovery honours the allow-list

**Objective:** Login and logout accept endpoints on allowed hosts.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Modify: `src/knowledge/client/login.ts`
- Test: `src/knowledge/client/login.test.ts`

**Key Decisions / Notes:**

- `discover(fetch, issuer, endpointHosts = [])`, replacing the https and host checks (:150-162)
  with `endpointAllowed`. Keep two messages: not https, and "not on the issuer's host or in
  oidc.endpointHosts". `deviceLogin` and `logout` pass `o.oidc.endpointHosts`.
- Update the header comment (D8 plus the allow-list).

**Definition of Done:**

- [ ] Login succeeds against a fake IdP with all three endpoints on an allowed other host
- [ ] The existing "another host" test still refuses when the host is not listed
- [ ] Logout revokes at an allowed other host

**Verify:** `bun test src/knowledge/client/login.test.ts`

### Task 3: Refresh re-checks the token endpoint

**Objective:** Never send a refresh token to an endpoint the current config no longer allows.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Modify: `src/knowledge/client/login-refresh.ts`, `src/cli/commands/knowledge/context.ts`,
  `src/knowledge/client/index.ts`
- Test: `src/knowledge/client/login-refresh.test.ts`

**Key Decisions / Notes:**

- `RefreshDeps.oidc?: (name) => ReturnType<typeof oidcFor>`. In `refreshOne`, before any request:
  - lookup present and `!ok` → `failed`, "oidc config is invalid (<error>)";
  - `ok` but `trim(oidc.issuer) !== trim(store.issuer)` → `failed`, "the configured issuer changed
    since login";
  - otherwise `endpointAllowed(store.tokenEndpoint, oidc.issuer, oidc.endpointHosts)`; no lookup
    → `endpointAllowed(store.tokenEndpoint, store.issuer, [])`. Refused → `failed`, "token
    endpoint is not allowed (issuer host or oidc.endpointHosts)".
  - Every failure keeps the existing warning, which asks for a new login, and sends no request.
- Callers pass `oidc: (n) => oidcFor({ env, readFile, homedir }, n)`.

**Definition of Done:**

- [ ] The existing refresh tests pass unchanged
- [ ] A saved token endpoint on `oauth2.example` refreshes while listed, and is refused (no fetch
      call) after removal
- [ ] A malformed `endpointHosts` entry → warning names the invalid config; no fetch
- [ ] A changed issuer → refused; no fetch
- [ ] With no lookup, an endpoint off the saved issuer's host is refused

**Verify:** `bun test src/knowledge/client/login-refresh.test.ts src/cli/commands/knowledge/`

### Task 4: Docs

**Objective:** Document the key and close the follow-up.
**Dependencies:** Task 2, Task 3
**Wave:** 3

**Files:**

- Modify: `docs/knowledge-server.md`, `docs/plans/2026-12-18-distributed-knowledge-server.md`,
  `.sentinal/rules/sentinal-knowledge-server.md`

**Key Decisions / Notes:**

- Add to the login section an `oidc.endpointHosts` example with a placeholder provider
  (`auth.example.com` / `tokens.example.net`) and these warnings:
  - every listed host receives your refresh token;
  - the match is exact on `host[:port]`, IDN hosts go in punycode, and IPv6 is not supported;
  - `SENTINAL_KNOWLEDGE_CONFIG` must not point inside a repository.
- Replace the Limit bullet with "providers that require a client secret for the device grant
  cannot log in yet". In the master plan, mark the follow-up done and add the client-secret item
  as a new follow-up.

**Definition of Done:**

- [ ] No doc still says such providers cannot be used
- [ ] Full `bun test`, typecheck, plugin typecheck, eslint and prettier clean

**Verify:** `bun test`; `bun run typecheck && bun run typecheck:plugin`
