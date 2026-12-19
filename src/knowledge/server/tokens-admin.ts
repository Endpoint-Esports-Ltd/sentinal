/**
 * Tokens-file administration for `sentinal knowledge-server tokens …`
 * (Phase 4 Task 12, approval condition 5): the tokens file is the ONLY
 * token store — no DB-backed tokens. A new token is generated here, printed
 * once by the CLI, and only its sha256 is written. Writes are atomic (a
 * 0600 temp file in the same directory, then rename) so the server's hot
 * reload never sees a half-written file, and the result is validated with
 * `TokensFileSchema` before it replaces anything. An existing file that does
 * not validate is never rewritten. Errors name paths and codes, never values.
 */
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  TokensFileSchema,
  generateToken,
  hashToken,
  parseTokensFile,
  type TokenEntry,
  type TokensFile,
} from "../auth/index.js";

export interface NewToken {
  id: string;
  tenant?: string;
  subject: string;
  scopes: string[];
  namespaces: "*" | string[];
  projects?: string[];
  expiresAt?: string;
}

export type ListedToken = Omit<TokenEntry, "sha256">;

function read(file: string): TokensFile {
  if (!existsSync(file)) return { version: 1, tokens: [] };
  const parsed = parseTokensFile(readFileSync(file, "utf8"));
  if (!parsed.ok) {
    const where = parsed.issues.map((i) => `${i.path} (${i.code})`).join(", ");
    throw new Error(`${parsed.message}${where ? `: ${where}` : ""}`);
  }
  return parsed.file;
}

function write(file: string, data: unknown): void {
  const checked = TokensFileSchema.safeParse(data);
  if (!checked.success) {
    const where = checked.error.issues
      .map((i) => `${i.path.join(".")} (${i.code})`)
      .join(", ");
    throw new Error(`invalid token entry: ${where}`);
  }
  const tmp = join(
    dirname(file),
    `.tokens.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, JSON.stringify(checked.data, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Append a new token; returns the plaintext token (show it once). */
export function addToken(
  file: string,
  t: NewToken,
): { token: string; entry: TokenEntry } {
  const current = read(file);
  if (current.tokens.some((x) => x.id === t.id)) {
    throw new Error(`a token with id ${t.id} already exists`);
  }
  const token = generateToken();
  const raw = {
    id: t.id,
    sha256: hashToken(token),
    tenant: t.tenant ?? "default",
    subject: t.subject,
    scopes: t.scopes,
    namespaces: t.namespaces,
    ...(t.projects?.length ? { projects: t.projects } : {}),
    ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}),
  };
  write(file, { version: 1, tokens: [...current.tokens, raw] });
  const entry = read(file).tokens.find((x) => x.id === t.id)!;
  return { token, entry };
}

/** Entries without their hashes; an absent file lists nothing. */
export function listTokens(file: string): ListedToken[] {
  return read(file).tokens.map(({ sha256: _h, ...rest }) => rest);
}

/** Remove a token by id; false when there is none. */
export function revokeToken(file: string, id: string): boolean {
  const current = read(file);
  const tokens = current.tokens.filter((x) => x.id !== id);
  if (tokens.length === current.tokens.length) return false;
  write(file, { version: 1, tokens });
  return true;
}
