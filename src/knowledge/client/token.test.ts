import { describe, it, expect } from "bun:test";
import { bearerFor, loginStorePath, principalScope } from "./token.js";

const files = (m: Record<string, string>) => (p: string) => m[p] ?? null;
const server = { name: "team", url: "https://k.example", discover: true };
const deps = (over: Partial<Parameters<typeof bearerFor>[1]> = {}) => ({
  env: {},
  readFile: files({}),
  home: "/sh",
  now: () => 1000,
  ...over,
});

describe("bearerFor", () => {
  it("should return null for a server without a credential", () => {
    expect(bearerFor(server, deps())).toEqual({ token: null });
  });

  it("should read an inline token", () => {
    expect(bearerFor({ ...server, token: "t1" }, deps()).token).toBe("t1");
  });

  it("should read a token from an env variable", () => {
    expect(
      bearerFor({ ...server, tokenEnv: "T" }, deps({ env: { T: "t2" } })).token,
    ).toBe("t2");
  });

  it("should report a missing env variable without leaking anything", () => {
    const r = bearerFor({ ...server, tokenEnv: "T" }, deps());
    expect(r.token).toBeNull();
    expect(r.error).toContain("T");
  });

  it("should read and trim a token file", () => {
    expect(
      bearerFor(
        { ...server, tokenFile: "/run/t" },
        deps({ readFile: files({ "/run/t": "  t3\n" }) }),
      ).token,
    ).toBe("t3");
  });

  it("should read the login store and ignore an expired token", () => {
    const path = loginStorePath("/sh", "team");
    expect(path).toBe("/sh/knowledge-tokens/team.json");
    const live = bearerFor(
      { ...server, login: true },
      deps({
        readFile: files({
          [path]: JSON.stringify({ accessToken: "t4", expiresAt: 2000 }),
        }),
      }),
    );
    expect(live.token).toBe("t4");
    const expired = bearerFor(
      { ...server, login: true },
      deps({
        readFile: files({
          [path]: JSON.stringify({ accessToken: "t4", expiresAt: 500 }),
        }),
      }),
    );
    expect(expired.token).toBeNull();
    expect(expired.error).toContain("expired");
    expect(expired.error).not.toContain("t4");
  });

  it("should report a corrupt login store without its content", () => {
    const r = bearerFor(
      { ...server, login: true },
      deps({
        readFile: files({ [loginStorePath("/sh", "team")]: "SECRET{" }),
      }),
    );
    expect(r.token).toBeNull();
    expect(r.error).not.toContain("SECRET");
  });
});

describe("principalScope", () => {
  it("should differ by url and by token, and never contain the token", () => {
    const a = principalScope("https://a", "tok");
    expect(a).toHaveLength(32);
    expect(a).not.toContain("tok");
    expect(principalScope("https://b", "tok")).not.toBe(a);
    expect(principalScope("https://a", "other")).not.toBe(a);
    expect(principalScope("https://a", null)).not.toBe(a);
    expect(principalScope("https://a", "tok")).toBe(a);
  });
});
