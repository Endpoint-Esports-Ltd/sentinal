import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken, parseTokensFile } from "../auth/index.js";
import { addToken, listTokens, revokeToken } from "./tokens-admin.js";

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "p4-tokens-"));
  file = join(dir, "tokens.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = {
  id: "ci",
  subject: "ci-agents",
  scopes: ["knowledge:read", "knowledge:write"],
  namespaces: ["endpoint"],
};

describe("addToken", () => {
  it("should create the file with the hash only, mode 0600, and return the token once", () => {
    const { token, entry } = addToken(file, base);
    expect(token.startsWith("skt_")).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(token);
    const parsed = parseTokensFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.tokens).toHaveLength(1);
    expect(parsed.file.tokens[0]!.sha256).toBe(hashToken(token));
    expect(parsed.file.tokens[0]).toEqual(entry);
    expect(entry.tenant).toBe("default");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Atomic: no temp file left behind.
    expect(readdirSync(dir)).toEqual(["tokens.json"]);
  });

  it("should append to an existing file and refuse a duplicate id", () => {
    addToken(file, base);
    addToken(file, {
      ...base,
      id: "ops",
      subject: "ops",
      scopes: ["knowledge:admin"],
      namespaces: "*",
      tenant: "acme",
      expiresAt: "2027-12-31T23:59:59Z",
    });
    expect(listTokens(file).map((t) => t.id)).toEqual(["ci", "ops"]);
    expect(() => addToken(file, base)).toThrow("already exists");
  });

  it("should validate the entry and never echo values in errors", () => {
    let msg = "";
    try {
      addToken(file, { ...base, scopes: ["knowledge:root-secret"] });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("scopes");
    expect(msg).not.toContain("root-secret");
    expect(() =>
      addToken(file, { ...base, namespaces: ["Bad Name"] }),
    ).toThrow();
    expect(() => addToken(file, { ...base, expiresAt: "soon" })).toThrow();
  });

  it("should refuse to rewrite an invalid existing file", () => {
    writeFileSync(file, '{"version":1,"tokens":[{"token":"skt_plain"}]}');
    expect(() => addToken(file, base)).toThrow("tokens file failed validation");
    expect(readFileSync(file, "utf8")).toContain("skt_plain");
  });
});

describe("listTokens / revokeToken", () => {
  it("should list entries without hashes and revoke by id", () => {
    addToken(file, base);
    addToken(file, { ...base, id: "two" });
    const list = listTokens(file);
    expect(list[0]).not.toHaveProperty("sha256");
    expect(revokeToken(file, "ci")).toBe(true);
    expect(revokeToken(file, "nope")).toBe(false);
    expect(listTokens(file).map((t) => t.id)).toEqual(["two"]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("should list nothing when the file does not exist", () => {
    expect(listTokens(file)).toEqual([]);
  });
});
