import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAuthFailure, type Principal } from "./principal.js";
import { createTokenAuthenticator } from "./tokens.js";
import { hashToken } from "./tokens-file.js";

const TOKEN_A = "skt_alpha-token-value";
const TOKEN_B = "skt_bravo-token-value";
const PID = `pid1_${"c".repeat(64)}`;
const NOW = Date.parse("2027-01-01T00:00:00Z");

let dir: string;
let path: string;
let mtime = 1_700_000_000;

function write(tokens: unknown[]): void {
  writeFileSync(path, JSON.stringify({ version: 1, tokens }));
  mtime += 10;
  utimesSync(path, mtime, mtime);
}

const entryA = {
  id: "a",
  sha256: hashToken(TOKEN_A),
  tenant: "acme",
  subject: "ci-bot",
  scopes: ["knowledge:write"],
  namespaces: ["endpoint"],
  projects: [PID],
};
const entryB = {
  id: "b",
  sha256: hashToken(TOKEN_B),
  subject: "old-bot",
  scopes: ["knowledge:read"],
  namespaces: "*",
  expiresAt: "2026-06-01T00:00:00Z",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sentinal-auth-tokens-"));
  path = join(dir, "tokens.json");
  write([entryA, entryB]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function make(logs: unknown[] = []) {
  return createTokenAuthenticator({
    path,
    reloadIntervalMs: 0,
    now: () => NOW,
    log: (level, message, fields) => logs.push({ level, message, fields }),
  });
}

describe("createTokenAuthenticator", () => {
  it("should map a matching token to a token principal with a namespaced subject", async () => {
    const r = await make().authenticate(TOKEN_A);
    expect(r).not.toBeNull();
    const p = r as Principal;
    expect(isAuthFailure(p)).toBe(false);
    expect(p).toMatchObject({
      tenantId: "acme",
      subject: "token:ci-bot",
      via: "token",
    });
    expect([...p.scopes]).toEqual(["knowledge:write"]);
    expect(p.namespaces).toEqual(new Set(["endpoint"]));
    expect(p.projects).toEqual(new Set([PID]));
    expect(p.grants).toBeUndefined();
  });

  it("should return null for an unknown token so other modes may try", async () => {
    expect(await make().authenticate("skt_unknown")).toBeNull();
  });

  it("should reject an expired token", async () => {
    const r = await make().authenticate(TOKEN_B);
    expect(r && isAuthFailure(r)).toBe(true);
  });

  it("should throw at startup on an invalid file without echoing token material", () => {
    writeFileSync(
      path,
      JSON.stringify({ version: 1, tokens: [{ ...entryA, token: TOKEN_A }] }),
    );
    expect(() => make()).toThrow(/tokens\.0/);
    try {
      make();
    } catch (e) {
      expect(String(e)).not.toContain(TOKEN_A);
    }
  });

  it("should revoke a token removed from the file after reload", async () => {
    const auth = make();
    expect(await auth.authenticate(TOKEN_A)).not.toBeNull();
    write([entryB]);
    expect(await auth.authenticate(TOKEN_A)).toBeNull();
  });

  it("should fail closed on an invalid rewrite, log once, and recover when fixed", async () => {
    const logs: { level: string; fields?: Record<string, unknown> }[] = [];
    const auth = make(logs as unknown[]);
    expect(auth.state()).toMatchObject({ ok: true, tokens: 2 });
    writeFileSync(
      path,
      JSON.stringify({ version: 1, tokens: [{ ...entryA, scopes: ["root"] }] }),
    );
    mtime += 10;
    utimesSync(path, mtime, mtime);

    const r1 = await auth.authenticate(TOKEN_A);
    const r2 = await auth.authenticate(TOKEN_A);
    for (const r of [r1, r2]) expect(r && isAuthFailure(r)).toBe(true);
    const state = auth.state();
    expect(state.ok).toBe(false);
    expect(state.error?.issues?.map((i) => i.path)).toContain(
      "tokens.0.scopes.0",
    );
    expect(logs.filter((l) => l.level === "error")).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(TOKEN_A);
    expect(JSON.stringify(logs)).not.toContain(entryA.sha256);

    write([entryA]);
    const r3 = await auth.authenticate(TOKEN_A);
    expect(r3 && !isAuthFailure(r3)).toBe(true);
    expect(auth.state()).toMatchObject({ ok: true, tokens: 1 });
  });

  it("should fail closed when the file disappears", async () => {
    const auth = make();
    unlinkSync(path);
    const r = await auth.authenticate(TOKEN_A);
    expect(r && isAuthFailure(r)).toBe(true);
    expect(auth.state().ok).toBe(false);
  });

  it("should let non-skt_ tokens through to other modes while failing closed", async () => {
    const auth = make();
    unlinkSync(path);
    expect(await auth.authenticate("eyJhbGciOiJFUzI1NiJ9.e30.c2ln")).toBeNull();
    const r = await auth.authenticate("skt_anything");
    expect(r && isAuthFailure(r)).toBe(true);
  });

  it("should not re-stat within the reload interval", async () => {
    let t = NOW;
    const auth = createTokenAuthenticator({
      path,
      reloadIntervalMs: 1000,
      now: () => t,
    });
    write([entryB]);
    expect(await auth.authenticate(TOKEN_A)).not.toBeNull();
    t += 1001;
    expect(await auth.authenticate(TOKEN_A)).toBeNull();
  });

  it("should expose loadedAt as an ISO timestamp", () => {
    expect(make().state().loadedAt).toBe(new Date(NOW).toISOString());
  });
});
