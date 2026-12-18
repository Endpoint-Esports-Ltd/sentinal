import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateToken, hashToken, parseTokensFile } from "./tokens-file.js";

const HASH = "a".repeat(64);
const PID = `pid1_${"b".repeat(64)}`;

function file(tokens: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, tokens, ...extra });
}

const entry = (over: Record<string, unknown> = {}) => ({
  id: "ci-agent",
  sha256: HASH,
  subject: "ci",
  scopes: ["knowledge:read", "knowledge:write"],
  namespaces: ["endpoint"],
  ...over,
});

describe("hashToken / generateToken", () => {
  it("should hash to lowercase sha256 hex", () => {
    expect(hashToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("should generate distinct skt_-prefixed tokens with 256 bits of entropy", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^skt_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });
});

describe("parseTokensFile", () => {
  it("should accept a valid file and default the tenant", () => {
    const r = parseTokensFile(
      file([entry({ projects: [PID], expiresAt: "2030-01-01T00:00:00Z" })]),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file.tokens[0]!.tenant).toBe("default");
      expect(r.file.tokens[0]!.projects).toEqual([PID]);
    }
  });

  it("should accept namespaces '*'", () => {
    expect(parseTokensFile(file([entry({ namespaces: "*" })])).ok).toBe(true);
  });

  const bad: [string, string][] = [
    ["unknown entry key", file([entry({ token: "skt_plaintext" })])],
    ["unknown top-level key", file([entry()], { comment: "x" })],
    ["uppercase hash", file([entry({ sha256: "A".repeat(64) })])],
    ["short hash", file([entry({ sha256: "abc" })])],
    ["unknown scope", file([entry({ scopes: ["knowledge:root"] })])],
    ["empty scopes", file([entry({ scopes: [] })])],
    ["bad namespace", file([entry({ namespaces: ["Endpoint"] })])],
    ["bad project id", file([entry({ projects: ["pid1_xyz"] })])],
    ["bad expiresAt", file([entry({ expiresAt: "tomorrow" })])],
    ["duplicate id", file([entry(), entry({ sha256: "c".repeat(64) })])],
    ["duplicate hash", file([entry(), entry({ id: "other" })])],
    ["wrong version", JSON.stringify({ version: 2, tokens: [] })],
    ["bad subject", file([entry({ subject: "" })])],
  ];
  for (const [name, text] of bad) {
    it(`should reject ${name}`, () => {
      expect(parseTokensFile(text).ok).toBe(false);
    });
  }

  it("should report issue paths and codes but never the offending values", () => {
    const secret = "skt_supersecretvalue";
    const r = parseTokensFile(file([entry({ token: secret, sha256: secret })]));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(JSON.stringify(r)).not.toContain(secret);
      expect(r.issues.map((i) => i.path)).toContain("tokens.0.sha256");
    }
  });

  it("should not echo content when the JSON itself is invalid", () => {
    const r = parseTokensFile('{"tokens": [skt_rawtoken]}');
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("skt_rawtoken");
  });

  it("should parse the shipped example file", () => {
    const text = readFileSync(
      join(import.meta.dir, "tokens.example.json"),
      "utf8",
    );
    expect(parseTokensFile(text).ok).toBe(true);
  });
});
