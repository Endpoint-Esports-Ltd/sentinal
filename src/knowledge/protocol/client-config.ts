/**
 * Client configuration schema (`knowledge.json`, D10/D11 of the master plan)
 * — Phase 5. Shared with Phase 6's CLI, which writes and edits this file.
 *
 * Unknown keys are stripped (not rejected) so a newer CLI's settings never
 * disable an older sidecar. The PROJECT-local file is different: it may only
 * name a server (see `client/config.ts` `readProjectSelection`).
 */
import { z } from "zod";
import { OBSERVATION_TYPES } from "../../memory/types.js";
import { NamespaceSchema, ProjectIdSchema } from "./ids.js";
import { VisibilitySchema } from "./observations.js";

export const SERVER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

export const VisibilityDefaultsSchema = z.object({
  /** Auto-captured `error`/`fix` observations (built-in default: private). */
  autoCapture: VisibilitySchema.optional(),
  /** Everything else (built-in default: team). */
  default: VisibilitySchema.optional(),
  byType: z
    .partialRecord(z.enum(OBSERVATION_TYPES), VisibilitySchema)
    .optional(),
});

export const ServerMatchSchema = z.object({
  projectIds: z.array(ProjectIdSchema).max(1000).optional(),
  origins: z.array(z.string().min(1).max(500)).max(200).optional(),
});

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** `https:` anywhere, `http:` only on loopback; never with userinfo. */
export function isAllowedServerUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
}

export const ServerEntrySchema = z
  .object({
    name: z.string().regex(SERVER_NAME_RE),
    url: z.string().refine(isAllowedServerUrl, {
      message: "url must be https (http only on loopback), without credentials",
    }),
    token: z.string().min(1).optional(),
    tokenEnv: z.string().min(1).optional(),
    tokenFile: z.string().min(1).optional(),
    login: z.literal(true).optional(),
    match: ServerMatchSchema.optional(),
    defaultNamespace: NamespaceSchema.optional(),
    visibility: VisibilityDefaultsSchema.optional(),
    /** Send `/v1/locate` for projects this server's `match` does not cover. */
    discover: z.boolean().default(true),
  })
  .refine(
    (s) =>
      [s.token, s.tokenEnv, s.tokenFile, s.login].filter((v) => v !== undefined)
        .length <= 1,
    { message: "at most one of token, tokenEnv, tokenFile, login" },
  );

export const KnowledgeConfigSchema = z.object({
  servers: z
    .array(ServerEntrySchema)
    .max(50)
    .default([])
    .refine((list) => new Set(list.map((s) => s.name)).size === list.length, {
      message: "server names must be unique",
    }),
  visibility: VisibilityDefaultsSchema.optional(),
  trustProjectIdFiles: z.boolean().optional(),
  associationTtlMs: z.number().int().positive().optional(),
});

/** Keys a project-local `.sentinal/knowledge.json` may NEVER contain. */
export const FORBIDDEN_PROJECT_KEYS = [
  "url",
  "token",
  "tokenEnv",
  "tokenFile",
  "login",
] as const;

export const ProjectKnowledgeFileSchema = z
  .object({ server: z.string().regex(SERVER_NAME_RE) })
  .strict();

export type ServerEntry = z.infer<typeof ServerEntrySchema>;
export type KnowledgeConfig = z.infer<typeof KnowledgeConfigSchema>;
export type VisibilityDefaults = z.infer<typeof VisibilityDefaultsSchema>;
