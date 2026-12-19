/**
 * Knowledge server authentication & tenancy (Phase 3 of
 * docs/plans/2026-12-18-distributed-knowledge-server.md).
 *
 * Typical server wiring (Phase 2):
 *   const auth = createAuthenticator({ ...loadAuthConfig(), log });
 *   const who = await auth.authenticate(req, { remoteAddress });
 *   if (isAuthFailure(who)) return unauthorizedResponse(who);
 *   const verdict = authorize(who, "write", assignedNamespace, projectId);
 *   if (!verdict.ok) return denialResponse(verdict); // 404 parity for ns/project
 *
 * ⛔ Authorize only through `authorize` / `can` — never by reading
 * `Principal.scopes` / `.namespaces` (they omit per-namespace `grants`).
 * Test support (`./fake-idp.js`) is deliberately not exported here.
 */
export * from "./principal.js";
export * from "./authorize.js";
export * from "./responses.js";
export * from "./authenticate.js";
export * from "./config.js";
export * from "./claims.js";
export * from "./none.js";
export {
  TOKEN_PREFIX,
  TokensFileSchema,
  generateToken,
  hashToken,
  parseTokensFile,
  type ParseTokensFileResult,
  type TokenEntry,
  type TokensFile,
  type TokensFileIssue,
} from "./tokens-file.js";
export type { TokensFileState } from "./tokens.js";
export type { Jwk, JwsAlg, JwtClaims, JwtHeader } from "./jws.js";
