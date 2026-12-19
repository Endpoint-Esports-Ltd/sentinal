import { describe, expect, it } from "bun:test";
import * as auth from "./index.js";

describe("knowledge auth barrel", () => {
  it("should export the public API Phases 2 and 4 consume", () => {
    for (const name of [
      "createAuthenticator",
      "loadAuthConfig",
      "authorize",
      "can",
      "writableNamespaces",
      "localPrincipal",
      "isAuthFailure",
      "unauthorizedResponse",
      "forbiddenResponse",
      "denialResponse",
      "notFoundResponse",
      "redactAuthorization",
      "redactSecrets",
      "parseTokensFile",
      "hashToken",
      "generateToken",
      "mapClaims",
      "isLoopbackBind",
    ]) {
      expect(typeof (auth as Record<string, unknown>)[name]).toBe("function");
    }
    expect(auth.PROJECT_NOT_FOUND_BODY).toBe('{"error":"PROJECT_NOT_FOUND"}');
    expect(auth.DEFAULT_CLAIM_MAPPING.tenantClaim).toBe(
      "urn:zitadel:iam:user:resourceowner:id",
    );
  });

  it("should not export test support from the barrel", () => {
    expect("startFakeIdp" in auth).toBe(false);
  });
});
