# Auth & Tenancy

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 1

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Implement decisions D5 and D9 (namespace grants) of the master plan as a standalone library under `src/knowledge/auth/` that produces the `Principal` contract from the master plan.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** None

## Scope (from master plan)

- `authenticate(req)` is composed from the configured modes:
  - `none`: loopback/Unix socket only, enforced against the bind address.
  - `tokens`: a static tokens file holding sha256-hashed tokens, each with tenant, scopes, namespaces and projects. Compare in constant time and reload on change.
  - `oidc`.
- OIDC:
  - Discovery via `/.well-known/openid-configuration`.
  - JWT verification against JWKS, with caching and key rotation (iss/aud/exp/nbf, clock skew).
  - RFC 7662 introspection for opaque tokens (Zitadel PATs are opaque), using client credentials and a TTL cache.
- Claim mapping:
  - Tenant claim is configurable; the Zitadel default is `urn:zitadel:iam:user:resourceowner:id`.
  - Scopes come from `scope`/`scp` or from a configurable roles claim (Zitadel project roles).
  - Namespace grants come from a configurable claim or a role-name convention (e.g. a Zitadel role `knowledge:endpoint:write` grants `write` on namespace `endpoint`).
  - An optional projects claim narrows access.
- `authorize(principal, action, namespace, projectId)` checks scopes `knowledge:read|write|admin`, then the namespace grant, then the optional project-id allowlist. The namespace passed in is the project's **assigned** namespace (D9), which the caller resolves. `displayName` is never an input.
- Error shapes: 401 with `WWW-Authenticate`, 403 naming the missing grant. Tokens never appear in logs.
- **Tokens-file schema:** define and validate it with zod. Each entry is `{ id, sha256, tenant (default "default"), subject, scopes[], namespaces: "*"|[], projects?: [], expiresAt? }`. Ship an example, and reject unknown keys.
- **Files (owned):** `src/knowledge/auth/**` only. Phase 9 owns `package.json` in Wave 1, so this phase adds **no dependency**: JWT/JWS verification (RS256, ES256, EdDSA) and JWKS handling use WebCrypto (`crypto.subtle`), which Bun has built in.
- Tests use locally generated keys and a fake JWKS/introspection server, never a real IdP.
