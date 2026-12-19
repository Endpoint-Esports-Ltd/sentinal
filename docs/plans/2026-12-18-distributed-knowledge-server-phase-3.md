# Auth & Tenancy Implementation Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 1

## Summary

**Goal:** Implement decisions D5 and D9 (namespace grants) of the master plan as a standalone,
dependency-free library under `src/knowledge/auth/` that turns an HTTP `Request` into the master
plan's `Principal` (or an `AuthFailure`) and answers `authorize(principal, action, namespace, projectId)`.
**Architecture:** Small single-purpose modules composed by `createAuthenticator(config)`: `none`
(loopback only), static `tokens` (sha256-hashed, zod-validated file, constant-time, hot reload) and
`oidc` (discovery → JWT/JWS verification against a rotating JWKS cache with WebCrypto, or RFC 7662
introspection for opaque tokens), followed by configurable claim mapping. All network I/O goes
through an injected `fetch`; all time through an injected `now()`.
**Tech Stack:** Bun 1.3.10, TypeScript strict, WebCrypto (`crypto.subtle`: RSASSA-PKCS1-v1_5,
ECDSA P-256, Ed25519 — verified working in Bun 1.3.10 during planning), `node:crypto`
(`timingSafeEqual`, `createHash`), `zod` 4 (already a dependency). **No new dependency.**

## Scope

### In Scope

- `Principal` / `AuthFailure` / `Scope` / `Action` types exactly as the master contract, plus one
  **additive** optional field `grants` (per-namespace scopes — see Deviations).
- `authenticate(req, ctx?)` composed from `none` / `tokens` / `oidc` (any comma-separated combination).
- `none`: allowed only when the bind address is loopback (`127.0.0.0/8`, `::1`, `localhost`) or a
  Unix socket path — refused at construction otherwise; when a `remoteAddress` is supplied in `ctx`
  it must also be loopback.
- Tokens file: zod schema (`.strict()`, rejects unknown keys), `hashToken`, `generateToken`,
  `tokens.example.json`, constant-time lookup, `expiresAt`, reload on change (stat-checked, throttled).
- OIDC: discovery (`/.well-known/openid-configuration`, issuer must match), JWS verification
  (RS256, ES256, EdDSA only; `alg: none`/HS* rejected; alg must match the JWK's `kty`/`crv`; `kid`
  selection), claim validation (iss, aud, exp, nbf, clock skew default 60 s), JWKS cache with TTL and
  refetch-on-unknown-`kid` (key rotation) with a cooldown and single-flight; RFC 7662 introspection
  with client credentials (HTTP Basic), TTL cache keyed by the token's **hash**, bounded by the token's
  `exp`, short negative cache, single-flight.
- Claim mapping: tenant claim (default `urn:zitadel:iam:user:resourceowner:id`), scopes from
  `scope` (space string) / `scp` (string or array) or a roles claim (Zitadel
  `urn:zitadel:iam:org:project:roles` object shape, or a string array), namespace grants from a
  claim or the role convention `knowledge:<namespace>:<read|write|admin>`, optional projects claim.
- `authorize(principal, action, namespace, projectId)` → ok, or a 403 denial naming the missing grant
  (`kind: "scope" | "namespace" | "project"`), plus `can(principal, action, namespace)` /
  `writableNamespaces(principal, candidates)` helpers Phase 2 needs for 409 `PROJECT_UNASSIGNED`.
- Error responses: `unauthorizedResponse(failure)` → 401 with RFC 6750 `WWW-Authenticate: Bearer`
  (`realm`, `error`, `error_description`); `forbiddenResponse(denial)` → 403 JSON naming the grant.
- Redaction: `redactAuthorization(headers)`, `redactSecrets(text)`; no module logs a token; a test
  greps every captured log line for the raw tokens.
- `loadAuthConfig(env)` for the `SENTINAL_KNOWLEDGE_SERVER_*` variables listed in the master plan.

### Out of Scope

- Wiring into routes, the `serve` command, `/v1` schemas, 404 mapping for project-scoped routes (Phase 2/4).
- Token creation CLI (`knowledge-server tokens create`, Phase 4 — it reuses `generateToken`/`hashToken`/schema from here).
- Client-side login / device flow (Phase 6), RLS (Phase 2).
- Any change outside `src/knowledge/auth/**` (no `package.json`, no `src/cli/index.ts`).

### Deviations from the master plan / stub

> **Approved by the coordinator (2026-12-18, `msg_93e7dc6aefe0`)** — all eight deviations, with
> these additions (binding):
> - A. `can(principal, action, namespace, projectId?)` is exported; docs say callers must never
>   read the flat `scopes`/`namespaces` fields directly (the coordinator updates the master contract
>   for `grants`).
> - B. The scope hierarchy never touches D11 visibility: admin still cannot read private
>   observations (enforced by storage, Phase 2). Documented in `authorize.ts`.
> - C. An invalid tokens-file reload logs one structured error (path + zod issue paths, never token
>   material) and the authenticator exposes `tokensFileState(): { ok, loadedAt, error? }` for
>   Phase 4's metric/readiness detail.
> - D. Claim mapping has a single `resolveGrants(claims, subject)` seam (injectable in
>   `ClaimMapping`) so Phase 4 can add a subject→grants fallback for Zitadel PATs later.

1. **`Principal.grants?: ReadonlyMap<string, ReadonlySet<Scope>>` (additive).** The flat contract
   (`scopes` + `namespaces`) cannot express the role convention the stub requires: roles
   `knowledge:endpoint:write` + `knowledge:hcd:read` would flatten to *write on hcd*. When `grants`
   is present, `authorize` uses it (per-namespace scopes, `"*"` key allowed). The flat fields
   **fail closed**: `scopes` holds only *global* scopes (from `scope`/`scp` or a global role
   `knowledge:write`), never the union of per-namespace ones, so a caller that checks
   `scopes` + `namespaces` without `authorize()` can never over-grant. Static tokens and `none`
   never set `grants`. Callers must use `authorize`/`can`.
6. **Subjects are namespaced by origin (D11 author safety):** static-token principals get
   `subject = "token:<subject>"`; an OIDC `sub` beginning with `token:` is rejected, so a token name
   can never collide with an SSO user and read that user's private observations.
7. **Project-scoped denials look like "not found" (D9):** `denialResponse(denial)` returns 403 naming
   the missing **scope** only for `kind: "scope"`; `kind: "namespace" | "project"` render the same
   404 `PROJECT_NOT_FOUND` body as an unknown project and never name the namespace.
   `forbiddenResponse` (403 naming the grant) remains for non-project routes (e.g. admin).
8. **`none` refuses proxied requests:** a request carrying `Forwarded` / `X-Forwarded-For` /
   `X-Real-IP` is rejected (401) in `none` mode, because a same-host reverse proxy makes every
   remote caller look like loopback.
2. **`authenticate(req, ctx?: { remoteAddress?: string })`** — an optional second parameter
   (defence in depth for `none`); the one-argument contract call still works.
3. **Scope hierarchy:** `knowledge:admin` ⊇ `knowledge:write` ⊇ `knowledge:read` (a write token can
   read). Alternative: exact scopes only.
4. **Tokens file reload on an invalid edit fails closed** (all static-token auth → 401 and one logged
   error until fixed) rather than keeping the last-good set, so a botched revocation never leaves a
   revoked token valid. An invalid file at startup throws.
5. Extra config variables beyond the master list (same prefix): `_OIDC_SCOPES_CLAIM`,
   `_OIDC_ROLES_CLAIM`, `_OIDC_NAMESPACES_CLAIM`, `_OIDC_PROJECTS_CLAIM`, `_OIDC_CLOCK_SKEW_SECONDS`,
   `_OIDC_JWKS_TTL_SECONDS`, `_OIDC_INTROSPECTION_TTL_SECONDS`; `_BIND` is read only to enforce `none`.

## Context for Implementer

- **Nothing exists yet under `src/knowledge/`.** This phase creates `src/knowledge/auth/`.
- **Patterns to follow:** zod `.strict()` to reject unknown keys (`src/analysis/reach.ts:214-225`
  explains why — zod strips silently otherwise). Tests use `bun:test`, colocated `*.test.ts`.
- **Conventions:** ESM `.js` import suffixes (`import { x } from "./principal.js"`), no default
  exports, never throw out of `authenticate` (return `AuthFailure`), 400-line warn / 600 block.
- **WebCrypto facts (verified in Bun 1.3.10 while planning):** `importKey("jwk", …)` +
  `verify` work for `{name:"RSASSA-PKCS1-v1_5", hash:"SHA-256"}`, `{name:"ECDSA", namedCurve:"P-256"}`
  (verify with `{name:"ECDSA", hash:"SHA-256"}`; JWS ES256 signatures are raw `r||s`, which is
  WebCrypto's native format — no DER conversion) and `{name:"Ed25519"}`.
- **Zitadel shapes:** tenant claim `urn:zitadel:iam:user:resourceowner:id` (string). Roles claim
  `urn:zitadel:iam:org:project:roles` = `{ "<role>": { "<orgId>": "<domain>" } }`. PATs are opaque →
  introspection; introspection responses carry the same claims plus `active`, `scope`, `exp`.
- **Gotchas:** never put a raw token in a cache key, a log line, an error message or an `AuthFailure`
  description. `aud` may be a string or an array. `exp`/`nbf` are seconds. Discovery `issuer` must
  equal the configured issuer exactly (trailing-slash normalised once).
- **Domain:** tenant = hard isolation boundary (IdP org, `default` for tokens-only); namespace = unit
  of access; project = portable id `^pid(1|1r|l)_[0-9a-f]{64}$`. The namespace given to `authorize`
  is the project's **assigned** namespace, resolved by the caller (D9); `displayName` is never an input.

## Implementation Notes

- **Extra file `fake-idp.ts` (+ test):** test support shared by every auth test and reusable by
  Phases 2/4 — signing keys, `signJwt`, and `startFakeIdp` (loopback Bun.serve discovery, JWKS,
  client-authenticated introspection). Not exported from `index.ts`.
- **Static-token fail-closed scope:** while the tokens file is invalid, only `skt_`-prefixed bearer
  values are refused; JWTs and IdP PATs still reach OIDC, so a tokens-file outage never takes SSO
  down. Unmatched `skt_` values are never sent to introspection.
- **Authorization order:** visibility (namespace, then project) is checked before the scope, so a
  write to a project the caller cannot read is a 404-kind denial, never a revealing 403. Allow/deny
  outcomes are identical to the stub's scope → namespace → project order; only the denial kind differs.

- **JWKS without `kid`:** when a token carries no `kid`, up to 8 signing keys of the set are tried
  (common JOSE practice); each must still match the header `alg` and key type.

## Verification (2026-12-18)

- **Runtime profile:** Minimal (library, no service) — build check = full `bunx tsc --noEmit` (0
  errors), `bun run typecheck:plugin` clean, `eslint` clean, `prettier --check` clean.
- **Tests:** `bun test src/knowledge/auth` → 192 pass / 0 fail (incl. the loopback fake-IdP
  integration test: RS256/ES256/EdDSA, rotation, Zitadel-shaped introspection, static tokens,
  outages → 503, "never logs tokens"). Full suite: 5253 pass / 1 fail — the failure is
  `src/sidecar/client.test.ts` (`SQLITE_BUSY: database is locked` under parallel load, outside this
  phase's files); the file passes 65/65 when re-run alone.
- **Scope:** `git diff 8e00080 --name-only` lists only `src/knowledge/auth/**` and this plan's
  files; no JOSE/JWT library import; no `package.json` change.
- **Code review** (`.spec-review.json`): 0 must_fix. Fixed: should_fix "no cooldown after a failed
  first discovery/JWKS fetch" (`failureCooldownMs`, JWKS cooldown on initial failure); suggestions
  "any 3-segment token is a JWT, never introspected", "missing introspection endpoint is a logged
  401 misconfiguration, not a 503", Truth 5 wording. Kept: multi-key try without `kid` (noted above).
  Localized fixes → no re-review (spec-verify 3.5).
- **Truths:** 7/7 verified (1 index exports — `index.test.ts`; 2 scope/no library — diff + rg;
  3 tests; 4 `alg none`/`HS256` tests in `jws.test.ts`; 5 strictObject + timingSafeEqual; 6
  `none.test.ts`/`authenticate.test.ts`; 7 `never logs tokens` in `integration.test.ts`).
- **Artifacts:** all exist and are substantive; wired through `authenticate.ts` and `index.ts`.
  Consumers (Phases 2/4) do not exist yet — wiring into routes is out of scope by design.
- **Not verified:** behaviour against a real Zitadel (PAT introspection claims) — no real IdP by
  design; accepted risk, fail-closed, `resolveGrants` seam in place.

## Assumptions

- Bun's `fetch` and `Bun.serve` are usable in tests for a fake IdP — supported by existing sidecar
  tests using `Bun.serve` — Task 8.
- `zod` 4 is a runtime dependency already (`package.json` dependencies) — Task 2, 8.
- Phase 2 will call `authenticate` per request and map namespace/project denials on project-scoped
  routes to 404 itself — master D9 — Task 1 documents it.

## Testing Strategy

- **Unit:** every module with injected `fetch`/`now`; keys generated per test run with `crypto.subtle`.
- **Integration (Task 8):** a fake IdP via `Bun.serve({ port: 0 })` serving discovery, JWKS (with a
  rotation step) and introspection; full `createAuthenticator` round trips for every mode.
- **Negative:** alg confusion (`none`, HS256 with the RSA key as secret, alg/kty mismatch), wrong
  iss/aud, expired, nbf in future, unknown kid after cooldown, tampered payload, inactive
  introspection, expired static token, unknown keys in tokens file, `none` on a non-loopback bind,
  token never in logs.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| JWKS fetch storm on bogus `kid`s | Med | Med | Refetch on unknown `kid` at most once per cooldown (default 30 s), single-flight |
| Introspection endpoint latency/outage | Med | High | TTL cache by token hash, single-flight, outage → 503 `temporarily_unavailable` failure, never cached, never a fallback to `none` |
| Zitadel PAT introspection lacks tenant/role claims (unverified without a real IdP) | Med | High | Fail closed: missing tenant claim → 401 `invalid_token` with a description naming the claim (not the token); claim names are configurable; documented in `config.ts` and flagged for Phase 7/8 to verify against a real Zitadel |
| Cross-org Zitadel role grants | Low | High | A role in the Zitadel object shape counts only if its org map contains the principal's tenant id |
| Token from another app at the same IdP | Med | High | `aud` required (JWT and introspection) when an audience is configured; ID tokens (`nonce` claim or non-access `typ`) rejected |
| Timing leak on static tokens | Low | High | Hash presented token, compare against **every** entry with `timingSafeEqual` (no early exit) |
| Contract drift with Phase 2 | Med | Med | Additive changes only; exact contract field names; types exported from `index.ts` |

## Pre-Mortem

1. **ES256 verification fails against real IdP tokens** (Task 4) → Trigger: a signature produced by
   `crypto.subtle.sign` ECDSA verifies but a fixture from a JOSE library does not — test with a
   hard-coded RFC 7515 A.3 ES256 example vector, not only self-signed tokens.
2. **The flat contract can't express role grants** (Task 7) → Trigger: a test where
   `knowledge:a:write` + `knowledge:b:read` lets the principal write `b` — covered by `grants`.
3. **Reload races leave a stale token set** (Task 2) → Trigger: a test that rewrites the file
   (same size, new mtime) and still authenticates the old token after the throttle window.

## Execution Waves

**Wave 1** — independent foundations (parallel): Task 1 (principal/authorize/responses) and Task 4
(JWS) share no file.
**Wave 2** — modes and mapping (parallel): Tasks 2, 3, 5, 6, 7 each own their files; they import
Task 1 types and (5) Task 4.
**Wave 3** — composition: Task 8 wires everything, adds config, barrel and the fake-IdP integration test.

## Goal Verification

### Truths

1. `src/knowledge/auth/index.ts` exports `createAuthenticator`, `authorize`, `Principal`, `AuthFailure`.
2. `rg -n "from \"(jose|jsonwebtoken|openid-client)" src/knowledge/auth` returns nothing and
   `git diff main --name-only` lists only `src/knowledge/auth/**` and this plan's files.
3. `bun test src/knowledge/auth` passes, including the fake-IdP integration test (JWT RS256/ES256/EdDSA,
   key rotation, introspection, static tokens, none).
4. `src/knowledge/auth/jws.ts` rejects `alg: "none"` and HS256 (test names contain `alg none` and `HS256`).
5. `src/knowledge/auth/tokens-file.ts` uses `z.strictObject` (zod 4's strict object — unknown keys rejected) and `src/knowledge/auth/tokens.ts` uses `timingSafeEqual`.
6. `createNoneAuthenticator({ bind: "0.0.0.0:8080" })` throws (test).
7. No test log capture contains a raw token (test `never logs tokens`).

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `src/knowledge/auth/principal.ts` | Contract types, local principal | `Principal`, `AuthFailure`, `Scope`, `Action`, `localPrincipal` |
| `src/knowledge/auth/authorize.ts` | Authorization | `authorize`, `can`, `writableNamespaces`, `AuthzDenial` |
| `src/knowledge/auth/responses.ts` | 401/403/404 + redaction | `unauthorizedResponse`, `forbiddenResponse`, `denialResponse`, `PROJECT_NOT_FOUND_BODY`, `redactAuthorization`, `redactSecrets` |
| `src/knowledge/auth/tokens-file.ts` | Tokens-file schema | `TokensFileSchema`, `parseTokensFile`, `hashToken`, `generateToken` |
| `src/knowledge/auth/tokens.ts` | Static token mode | `createTokenAuthenticator` |
| `src/knowledge/auth/none.ts` | Loopback mode | `createNoneAuthenticator`, `isLoopbackBind`, `isLoopbackAddress` |
| `src/knowledge/auth/jws.ts` | JWS/JWT verification | `verifyJwt`, `decodeJwt` |
| `src/knowledge/auth/jwks.ts` | JWKS cache | `createJwksCache` |
| `src/knowledge/auth/discovery.ts` | OIDC discovery | `discoverOidc` |
| `src/knowledge/auth/introspection.ts` | RFC 7662 | `createIntrospector` |
| `src/knowledge/auth/claims.ts` | Claim mapping | `mapClaims`, `DEFAULT_CLAIM_MAPPING` |
| `src/knowledge/auth/authenticate.ts` | Composition | `createAuthenticator` |
| `src/knowledge/auth/config.ts` | Env config | `loadAuthConfig` |
| `src/knowledge/auth/tokens.example.json` | Example | — |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `authenticate.ts` | `tokens.ts` | static mode | `createTokenAuthenticator` |
| `authenticate.ts` | `jws.ts` / `jwks.ts` | JWT mode | `verifyJwt\(` |
| `authenticate.ts` | `introspection.ts` | opaque mode | `createIntrospector` |
| `authenticate.ts` | `claims.ts` | principal mapping | `mapClaims\(` |
| `tokens.ts` | `tokens-file.ts` | schema | `parseTokensFile` |
| `index.ts` | all | barrel | `export .* from "./authenticate.js"` |

## Progress Tracking

- [x] Task 1: Principal types, authorize, responses, redaction (Wave 1)
- [x] Task 2: Tokens file schema + static token authenticator (Wave 2)
- [x] Task 3: `none` loopback authenticator (Wave 2)
- [x] Task 4: JWS/JWT verification with WebCrypto (Wave 1)
- [x] Task 5: OIDC discovery + JWKS cache with rotation (Wave 2)
- [x] Task 6: RFC 7662 introspection with TTL cache (Wave 2)
- [x] Task 7: Claim mapping (Wave 2)
- [x] Task 8: Composition, config, barrel, fake-IdP integration (Wave 3)

**Total Tasks:** 8 | **Completed:** 8 | **Remaining:** 0

## Implementation Tasks

### Task 1: Principal types, authorize, responses, redaction

**Objective:** The contract types and the authorization decision, plus 401/403 response builders and redaction helpers.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/auth/principal.ts`, `src/knowledge/auth/authorize.ts`, `src/knowledge/auth/responses.ts`
- Test: `src/knowledge/auth/authorize.test.ts`, `src/knowledge/auth/responses.test.ts`

**Key Decisions / Notes:**

- `Scope = "knowledge:read"|"knowledge:write"|"knowledge:admin"`, `Action = "read"|"write"|"admin"`.
- `AuthFailure = { ok: false; status: 401 | 503; error: "invalid_request"|"invalid_token"|"temporarily_unavailable"; description: string }` (description never contains the token).
- Hierarchy admin ⊇ write ⊇ read (`impliedScopes`).
- `authorize` order: scope → namespace grant → project allowlist; `grants` (if present) replaces the flat scope+namespace check for that namespace (`"*"` key = all namespaces).
- `localPrincipal()` = `{ tenantId: "default", subject: "local", scopes: all, namespaces: "*", projects: "*", via: "none" }`.
- `redactAuthorization(headers)` returns a plain object with `authorization: "Bearer [REDACTED]"`; `redactSecrets(text)` masks `Bearer x`, `skt_…` tokens and JWT-shaped strings.
- `denialResponse(denial)` (Deviation 7): scope → 403 naming the scope; namespace/project → 404 `{ error: "PROJECT_NOT_FOUND" }`, byte-identical to the unknown-project body (exported constant `PROJECT_NOT_FOUND_BODY` for Phase 2 to reuse). `forbiddenResponse` for non-project routes.
- `AuthFailure.status` 503 for IdP outage (`temporarily_unavailable`), 401 otherwise.

**Definition of Done:**

- [ ] `knowledge:a:write`-only grants deny write on `b`; admin implies write/read; project allowlist denies other ids with `kind: "project"`; a principal whose `grants` carry write but whose global `scopes` is empty fails a flat-field check (documented test).
- [ ] 401 has `WWW-Authenticate: Bearer realm="sentinal-knowledge", error="invalid_token"`; 403 JSON names the scope; namespace/project denial → 404 identical to unknown project, never containing the namespace name.

**Verify:** `bun test src/knowledge/auth/authorize.test.ts src/knowledge/auth/responses.test.ts`

### Task 2: Tokens file schema + static token authenticator

**Objective:** Validated tokens file with hashed tokens, constant-time lookup, expiry and reload on change.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/knowledge/auth/tokens-file.ts`, `src/knowledge/auth/tokens.ts`, `src/knowledge/auth/tokens.example.json`
- Test: `src/knowledge/auth/tokens-file.test.ts`, `src/knowledge/auth/tokens.test.ts`

**Key Decisions / Notes:**

- File = `{ "version": 1, "tokens": [ { id, sha256 (64 hex), tenant = "default", subject, scopes[], namespaces: "*" | string[], projects?: string[], expiresAt?: ISO-8601 } ] }`, `.strict()` at every level; ids unique; namespace and project regexes from the master contract.
- `generateToken()` = `skt_` + base64url(32 random bytes); `hashToken(t)` = sha256 hex.
- Lookup hashes the presented token and compares against every entry with `timingSafeEqual` (no early exit).
- Reload: `stat` at most every `reloadIntervalMs` (default 1000); reload when `mtimeMs`/`size`/`ino` changes; invalid content → fail closed + one error log per bad version; startup invalid → throw.
- Principal: `tenantId = tenant`, `subject = "token:" + subject` (Deviation 6), `via: "token"`, no `grants`.

**Definition of Done:**

- [ ] Unknown key / bad hash / duplicate id rejected; example file parses.
- [ ] Expired token → 401; revoked token (file rewritten) → 401 after the interval; invalid rewrite → all tokens 401 until fixed.

**Verify:** `bun test src/knowledge/auth/tokens-file.test.ts src/knowledge/auth/tokens.test.ts`

### Task 3: `none` loopback authenticator

**Objective:** Allow `none` only on loopback/Unix socket binds.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/knowledge/auth/none.ts`
- Test: `src/knowledge/auth/none.test.ts`

**Key Decisions / Notes:**

- `isLoopbackBind("127.0.0.1:8080" | "[::1]:80" | "localhost:1" | "unix:/path" | "/abs/sock")` true; `0.0.0.0`, `::`, LAN IPs, hostnames false.
- `createNoneAuthenticator({ bind })` throws on non-loopback; `authenticate(req, ctx)` returns `localPrincipal()` unless `ctx.remoteAddress` is supplied and not loopback (`::ffff:127.0.0.1` counts as loopback), or the request carries `Forwarded` / `X-Forwarded-For` / `X-Real-IP` (Deviation 8) → 401 `invalid_request`.

**Definition of Done:** [ ] all bind/address cases above tested, including a proxied request refused.

**Verify:** `bun test src/knowledge/auth/none.test.ts`

### Task 4: JWS/JWT verification with WebCrypto

**Objective:** Verify compact JWS (RS256, ES256, EdDSA) against a JWK set and validate registered claims.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/auth/jws.ts`
- Test: `src/knowledge/auth/jws.test.ts`

**Key Decisions / Notes:**

- `verifyJwt(token, { getKey(header) , issuer, audience, now, clockSkewSec = 60 })` → `{ ok: true, claims, header } | { ok: false, reason }`.
- Alg allowlist; alg must match JWK (`RSA`→RS256, `EC`/`P-256`→ES256, `OKP`/`Ed25519`→EdDSA); JWK `use` must be `sig` if present; JWK `alg`, if present, must equal the header alg; RSA modulus ≥ 2048 bits; `crit` header rejected.
- Header key-carrying fields `jwk`, `jku`, `x5u`, `x5c` are **never** used (keys come only from the configured JWKS); a test proves an embedded `jwk` is ignored.
- Header `typ`, when present, must be `JWT`, `at+jwt` or `application/at+jwt` (case-insensitive); a `nonce` claim marks an ID token → rejected.
- Token length capped (8 KiB) before any decoding; malformed base64url/JSON → failure, never a throw.
- Claims: `iss` exact, `aud` string or array contains audience, `exp` required, `nbf`/`iat` optional with skew.
- Imported `CryptoKey`s cached per JWK thumbprint-ish key (kid+alg+n/x).
- Include the RFC 7515 A.3 ES256 vector (signature check only) to prove raw r||s handling.

**Definition of Done:** [ ] all three algs verify; `alg none`, HS256, mismatched alg/kty, tampered payload, wrong iss/aud, expired, future nbf all rejected.

**Verify:** `bun test src/knowledge/auth/jws.test.ts`

### Task 5: OIDC discovery + JWKS cache with rotation

**Objective:** Discover `jwks_uri`/`introspection_endpoint`, cache JWKS, refetch on unknown `kid`.
**Dependencies:** Task 4
**Wave:** 2

**Files:**

- Create: `src/knowledge/auth/discovery.ts`, `src/knowledge/auth/jwks.ts`
- Test: `src/knowledge/auth/discovery.test.ts`, `src/knowledge/auth/jwks.test.ts`

**Key Decisions / Notes:**

- Discovery validated with zod (`issuer`, `jwks_uri` required, `introspection_endpoint` optional); `issuer` must equal configured issuer; https required for the issuer, `jwks_uri` **and** `introspection_endpoint` unless the host is loopback (shared `requireSecureUrl` in `discovery.ts`); every fetch uses `redirect: "error"`; cached (default 1 h) with single-flight.
- JWKS cache: TTL default 10 min; `getKey(header)`: by `kid` (or sole matching key if no kid); unknown kid → refetch only if the last fetch is older than cooldown (default 30 s), single-flight; stale keys served if a refresh fails.

**Definition of Done:** [ ] rotation test: new kid accepted after refetch; bogus kids cause ≤1 fetch per cooldown; issuer mismatch rejected.

**Verify:** `bun test src/knowledge/auth/discovery.test.ts src/knowledge/auth/jwks.test.ts`

### Task 6: RFC 7662 introspection with TTL cache

**Objective:** Introspect opaque tokens with client credentials, cached by token hash.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/knowledge/auth/introspection.ts`
- Test: `src/knowledge/auth/introspection.test.ts`

**Key Decisions / Notes:**

- `POST` form `token=…&token_type_hint=access_token`, `Authorization: Basic base64(id:secret)` (form-urlencoded per RFC 6749 2.3.1).
- Active → claims (validate `iss` if present equals issuer; when an audience is configured `aud` is **required** and must contain it; `exp` if present; `nbf` with skew); `redirect: "error"`; cache TTL = min(ttl default 60 s, exp − now); inactive cached 10 s; network/5xx → `temporarily_unavailable` (503), not cached. LRU bounded (default 10 000).

**Definition of Done:** [ ] cache hit avoids fetch; expired claims not served; inactive → 401; outage → 503 failure; cache keys are hashes.

**Verify:** `bun test src/knowledge/auth/introspection.test.ts`

### Task 7: Claim mapping

**Objective:** Map verified claims to a `Principal` with configurable claim names.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/knowledge/auth/claims.ts`
- Test: `src/knowledge/auth/claims.test.ts`

**Key Decisions / Notes:**

- `ClaimMapping = { tenantClaim, subjectClaim = "sub", scopesClaim?, rolesClaim?, namespacesClaim?, projectsClaim?, rolePrefix = "knowledge" }`.
- Claim paths are literal keys (Zitadel claims contain `:` and `.`), no dot-path traversal.
- Scopes: `scope` string / `scp` string|array (+ `scopesClaim`) filtered to known scopes; roles (`string[]` or Zitadel object keys): `knowledge:read|write|admin` → global scope; `knowledge:<ns>:<action>` → `grants`.
- Namespaces claim (`"*"` or string[]); when it is absent and no role grants a namespace, the principal gets an empty namespace set (deny by default).
- Missing tenant claim → `invalid_token`; `sub` starting with `token:` → `invalid_token` (Deviation 6).
- Zitadel object roles `{ role: { orgId: domain } }` count **only if the org map contains the principal's tenant id** (cross-org grants ignored); string-array roles have no org info and are taken as-is.
- `scopes` = global scopes only; per-namespace role grants go to `grants` (Deviation 1).
- Namespace names from claims/roles must match `^[a-z0-9][a-z0-9-]{0,62}$` and project ids `^pid(1|1r|l)_[0-9a-f]{64}$`; non-matching entries are dropped (never widen to `"*"`; only the literal `"*"` string means all).

**Definition of Done:** [ ] Zitadel object roles and array roles both mapped; a role granted by another org is ignored; missing tenant → failure; unknown scopes ignored; namespace-less token gets no access; invalid namespace/project entries dropped.

**Verify:** `bun test src/knowledge/auth/claims.test.ts`

### Task 8: Composition, config, barrel, fake-IdP integration

**Objective:** `createAuthenticator(config)` and `loadAuthConfig(env)`, the public barrel, and an end-to-end test against a fake IdP.
**Dependencies:** Tasks 1–7
**Wave:** 3

**Files:**

- Create: `src/knowledge/auth/authenticate.ts`, `src/knowledge/auth/config.ts`, `src/knowledge/auth/index.ts`
- Test: `src/knowledge/auth/authenticate.test.ts`, `src/knowledge/auth/config.test.ts`, `src/knowledge/auth/integration.test.ts`

**Key Decisions / Notes:**

- No `Authorization` header: `none` enabled → local principal, else 401 `invalid_request` (no `error` attr, per RFC 6750 3.1).
- Bearer present: static token match → principal; else JWT-shaped (3 segments) & oidc → JWT path, whose failure is final (a JWT that fails verification is **never** sent to introspection — tested); else oidc introspection (if client creds configured); else 401 `invalid_token`. A bad bearer never falls back to `none`. Bearer values over 8 KiB → 401 before any work.
- Malformed header (non-Bearer, empty) → 401 `invalid_request`.
- `loadAuthConfig(env)` validates combos: `oidc` requires `OIDC_ISSUER` and `OIDC_AUDIENCE`; `tokens` requires `TOKENS_FILE`; default `AUTH=none`; `BIND` defaults to `127.0.0.1` when unset (read only for the `none` check; Phase 2 owns the real bind default and may pass its own).
- Optional `log` callback; `never logs tokens` test spies on it and on `console.*`.

**Definition of Done:** [ ] integration test covers RS256/ES256/EdDSA JWTs, rotation, introspection (Zitadel-shaped), static tokens, none; config errors are explicit.

**Verify:** `bun test src/knowledge/auth`
