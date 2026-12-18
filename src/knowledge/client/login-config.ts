/**
 * Login configuration (Phase 6, Deviation 8): a `login: true` server's
 * optional `oidc` block in the USER config (`SENTINAL_KNOWLEDGE_CONFIG`,
 * else `$SENTINAL_HOME/knowledge.json`) — never a project file. The Phase 5
 * `client-config.ts` schema strips the key, so older sidecars ignore it; this
 * reads the raw file. The issuer must be https (http only on loopback): the
 * device flow runs only against this configured issuer (D8).
 */
import { join } from "node:path";
import { z } from "zod";
import { isAllowedServerUrl } from "../protocol/client-config.js";
import { configHome, type Env, type FileReader } from "./config.js";

/** Zitadel's resource-owner (organization) claim — the tenant. */
export const DEFAULT_TENANT_CLAIM = "urn:zitadel:iam:user:resourceowner:id";
export const DEFAULT_LOGIN_SCOPE = "openid offline_access";

const OidcSchema = z.object({
  issuer: z.string().refine(isAllowedServerUrl, {
    message: "oidc.issuer must be https (http only on loopback)",
  }),
  clientId: z.string().min(1).max(500),
  scope: z.string().min(1).max(1000).optional(),
  audience: z.string().min(1).max(500).optional(),
  tenantClaim: z.string().min(1).max(200).optional(),
});

export interface OidcConfig {
  issuer: string;
  clientId: string;
  scope: string;
  audience?: string;
  tenantClaim: string;
}

export interface LoginConfigDeps {
  env: Env;
  readFile: FileReader;
  homedir: () => string;
}

type Result = { ok: true; oidc: OidcConfig } | { ok: false; error: string };

function rawServers(d: LoginConfigDeps): Array<Record<string, unknown>> {
  const path =
    d.env.SENTINAL_KNOWLEDGE_CONFIG?.trim() ||
    join(configHome(d.env, d.homedir), "knowledge.json");
  let raw: string | null;
  try {
    raw = d.readFile(path);
  } catch {
    raw = null;
  }
  if (raw === null) return [];
  try {
    const v = JSON.parse(raw) as { servers?: unknown };
    return Array.isArray(v.servers)
      ? v.servers.filter(
          (s): s is Record<string, unknown> => !!s && typeof s === "object",
        )
      : [];
  } catch {
    return [];
  }
}

/** Names of the configured `login: true` servers. */
export function loginServers(d: LoginConfigDeps): string[] {
  return rawServers(d)
    .filter((s) => s.login === true && typeof s.name === "string")
    .map((s) => s.name as string);
}

/** The OIDC settings of the `login` server `name`. Never throws. */
export function oidcFor(d: LoginConfigDeps, name: string): Result {
  const s = rawServers(d).find((x) => x.name === name);
  if (!s) return { ok: false, error: `${name}: no such server in the config` };
  if (s.login !== true) {
    return { ok: false, error: `${name}: not a login server (login: true)` };
  }
  const r = OidcSchema.safeParse(s.oidc);
  if (!r.success) {
    return {
      ok: false,
      error: `${name}: oidc { issuer, clientId } is missing or invalid (${r.error.issues[0]?.message ?? "invalid"})`,
    };
  }
  return {
    ok: true,
    oidc: {
      issuer: r.data.issuer.replace(/\/+$/, ""),
      clientId: r.data.clientId,
      scope: r.data.scope ?? DEFAULT_LOGIN_SCOPE,
      ...(r.data.audience ? { audience: r.data.audience } : {}),
      tenantClaim: r.data.tenantClaim ?? DEFAULT_TENANT_CLAIM,
    },
  };
}
