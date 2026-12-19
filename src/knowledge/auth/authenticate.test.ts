import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthenticator } from "./authenticate.js";
import { isAuthFailure, type AuthResult } from "./principal.js";
import { hashToken } from "./tokens-file.js";

const TOKEN = "skt_static-token-for-tests";
let dir: string;
let tokensFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sentinal-auth-compose-"));
  tokensFile = join(dir, "tokens.json");
  writeFileSync(
    tokensFile,
    JSON.stringify({
      version: 1,
      tokens: [
        {
          id: "t",
          sha256: hashToken(TOKEN),
          subject: "bot",
          scopes: ["knowledge:read"],
          namespaces: "*",
        },
      ],
    }),
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const req = (authorization?: string, headers: Record<string, string> = {}) =>
  new Request("http://127.0.0.1/v1/meta", {
    headers:
      authorization === undefined ? headers : { ...headers, authorization },
  });

function failure(r: AuthResult) {
  if (!isAuthFailure(r)) throw new Error("expected a failure");
  return r;
}

describe("createAuthenticator — composition", () => {
  it("should return the local principal without credentials when none is enabled", async () => {
    const a = createAuthenticator({ modes: ["none"], bind: "127.0.0.1:7317" });
    const r = await a.authenticate(req());
    expect(isAuthFailure(r)).toBe(false);
    expect(a.tokensFileState()).toBeNull();
  });

  it("should refuse none on a public bind at construction", () => {
    expect(() =>
      createAuthenticator({ modes: ["none"], bind: "0.0.0.0:80" }),
    ).toThrow();
  });

  it("should challenge without an error code when credentials are missing and none is off", async () => {
    const a = createAuthenticator({ modes: ["tokens"], tokensFile });
    const f = failure(await a.authenticate(req()));
    expect(f.status).toBe(401);
    expect(f.error).toBeUndefined();
  });

  it("should authenticate a static token and expose the tokens file state", async () => {
    const a = createAuthenticator({
      modes: ["tokens", "none"],
      tokensFile,
      bind: "127.0.0.1",
    });
    const r = await a.authenticate(req(`Bearer ${TOKEN}`));
    expect(r).toMatchObject({ subject: "token:bot", via: "token" });
    expect(a.tokensFileState()).toMatchObject({ ok: true, tokens: 1 });
  });

  it("should never fall back to none when a bad bearer is presented", async () => {
    const a = createAuthenticator({
      modes: ["tokens", "none"],
      tokensFile,
      bind: "127.0.0.1",
    });
    expect(failure(await a.authenticate(req("Bearer skt_wrong"))).error).toBe(
      "invalid_token",
    );
    expect(
      failure(await a.authenticate(req("Bearer eyJhbGciOi.e30.x"))).error,
    ).toBe("invalid_token");
  });

  it("should reject malformed Authorization headers as invalid_request", async () => {
    const a = createAuthenticator({ modes: ["tokens"], tokensFile });
    for (const h of ["Basic dXNlcjpwYXNz", "Bearer", "Bearer a b", "Bearer "]) {
      expect(failure(await a.authenticate(req(h))).error).toBe(
        "invalid_request",
      );
    }
  });

  it("should accept a case-insensitive scheme", async () => {
    const a = createAuthenticator({ modes: ["tokens"], tokensFile });
    expect(isAuthFailure(await a.authenticate(req(`bearer ${TOKEN}`)))).toBe(
      false,
    );
  });

  it("should refuse oversized bearer values before any work", async () => {
    const a = createAuthenticator({ modes: ["tokens"], tokensFile });
    expect(
      failure(await a.authenticate(req(`Bearer ${"a".repeat(9000)}`))).status,
    ).toBe(401);
  });

  it("should require oidc settings when oidc is enabled", () => {
    expect(() => createAuthenticator({ modes: ["oidc"] })).toThrow(/oidc/);
    expect(() => createAuthenticator({ modes: ["tokens"] })).toThrow(/tokens/);
  });
});
