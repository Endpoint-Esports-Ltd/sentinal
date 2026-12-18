/**
 * The static tokens file (`SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE`, master D5).
 *
 * Shape (`tokens.example.json` ships beside this module):
 *   { "version": 1, "tokens": [ { id, sha256, tenant?, subject, scopes[],
 *     namespaces: "*" | [...], projects?: [...], expiresAt? } ] }
 *
 * Only the sha256 hex of a token is stored — never the token. Unknown keys are
 * rejected at every level (a pasted plaintext `token` field fails loudly
 * instead of being silently stripped). Validation errors carry issue paths and
 * codes only, never values, so a misplaced secret cannot reach a log.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  ALL_SCOPES,
  NAMESPACE_RE,
  PROJECT_ID_RE,
  type Scope,
} from "./principal.js";

export const TOKEN_PREFIX = "skt_";

const TokenEntrySchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  tenant: z.string().min(1).max(128).default("default"),
  subject: z.string().min(1).max(256),
  scopes: z.array(z.enum(ALL_SCOPES as [Scope, ...Scope[]])).min(1),
  namespaces: z.union([
    z.literal("*"),
    z.array(z.string().regex(NAMESPACE_RE)),
  ]),
  projects: z.array(z.string().regex(PROJECT_ID_RE)).optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});

export const TokensFileSchema = z
  .strictObject({
    version: z.literal(1),
    tokens: z.array(TokenEntrySchema),
  })
  .superRefine((file, ctx) => {
    const ids = new Set<string>();
    const hashes = new Set<string>();
    file.tokens.forEach((t, i) => {
      if (ids.has(t.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["tokens", i, "id"],
          message: "duplicate id",
        });
      }
      if (hashes.has(t.sha256)) {
        ctx.addIssue({
          code: "custom",
          path: ["tokens", i, "sha256"],
          message: "duplicate hash",
        });
      }
      ids.add(t.id);
      hashes.add(t.sha256);
    });
  });

export type TokensFile = z.infer<typeof TokensFileSchema>;
export type TokenEntry = TokensFile["tokens"][number];

export interface TokensFileIssue {
  /** Dotted path, e.g. `tokens.0.sha256`. */
  path: string;
  code: string;
}

export type ParseTokensFileResult =
  | { ok: true; file: TokensFile }
  | { ok: false; message: string; issues: TokensFileIssue[] };

export function parseTokensFile(text: string): ParseTokensFileResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the offending input — never surface it.
    return { ok: false, message: "tokens file is not valid JSON", issues: [] };
  }
  const result = TokensFileSchema.safeParse(raw);
  if (result.success) return { ok: true, file: result.data };
  return {
    ok: false,
    message: "tokens file failed validation",
    issues: result.error.issues.map((i) => ({
      path: i.path.join("."),
      code: i.code,
    })),
  };
}

/** Lowercase sha256 hex of a token, as stored in the tokens file. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A new random static token (`skt_` + 256 bits, base64url). Show it once; store only its hash. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}
