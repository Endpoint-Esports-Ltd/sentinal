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

/** Labels of letters, digits and `-`, dot-separated (no empty or trailing label), optional port. */
const HOST_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d{1,5})?$/;

/** `host[:port]` as `URL.host` spells it (lowercase, no default port), or null. */
function normalizeHost(entry: string): string | null {
  if (!HOST_RE.test(entry)) return null;
  try {
    const u = new URL(`https://${entry}`);
    return u.pathname === "/" && !u.username && !u.search ? u.host : null;
  } catch {
    return null;
  }
}

const EndpointHostsSchema = z
  .array(
    z
      .string()
      .refine((e) => normalizeHost(e) !== null, {
        message: "oidc.endpointHosts entries must be bare hosts (host[:port])",
      })
      .transform((e) => normalizeHost(e)!),
    { message: "oidc.endpointHosts must be a list of hosts" },
  )
  .max(10, { message: "oidc.endpointHosts takes at most 10 hosts" })
  .transform((hs) => [...new Set(hs)]);

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A client secret. Only `reveal()` returns the value; every conversion
 * (string, JSON, inspect) prints `[redacted]`, so it cannot leak into a log,
 * an error or `JSON.stringify` of an `OidcConfig`.
 */
export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "[redacted]";
  }
  toJSON(): string {
    return "[redacted]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[redacted]";
  }
}

const OidcSchema = z
  .object({
    issuer: z.string().refine(isAllowedServerUrl, {
      message: "oidc.issuer must be https (http only on loopback)",
    }),
    clientId: z.string().min(1).max(500),
    scope: z.string().min(1).max(1000).optional(),
    audience: z.string().min(1).max(500).optional(),
    tenantClaim: z.string().min(1).max(200).optional(),
    /**
     * Extra hosts (exact `host[:port]`) the issuer's discovery endpoints may
     * live on. Every one of them receives the refresh token.
     */
    endpointHosts: EndpointHostsSchema.optional(),
    /** Name of the env var holding the client secret (`client_secret_post`). */
    clientSecretEnv: z
      .string()
      .regex(ENV_NAME_RE, {
        message: "oidc.clientSecretEnv must be an environment variable name",
      })
      .optional(),
    /** Path of a file holding the client secret (trimmed, not `~`-expanded). */
    clientSecretFile: z.string().min(1).max(4096).optional(),
    /** Which token the client sends as its bearer (default `access_token`). */
    bearer: z.enum(["access_token", "id_token"]).optional(),
  })
  .refine((o) => !(o.clientSecretEnv && o.clientSecretFile), {
    message: "oidc takes at most one of clientSecretEnv, clientSecretFile",
    path: ["clientSecretEnv"],
  });

export type BearerMode = "access_token" | "id_token";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  scope: string;
  audience?: string;
  tenantClaim: string;
  /** Normalized `host[:port]` list; `[]` = the issuer's host only. */
  endpointHosts: string[];
  /** The resolved client secret, when `clientSecretEnv`/`clientSecretFile` is set. */
  clientSecret?: Secret;
  /** Which token is stored and sent as the bearer. */
  bearer: BearerMode;
}

/**
 * May `url` receive tokens for `issuer`? https (http only on loopback) and
 * its host is the issuer's or one of `endpointHosts` (exact `host[:port]`).
 * D8: the one check behind discovery, logout and refresh.
 */
export function endpointAllowed(
  url: string,
  issuer: string,
  endpointHosts: readonly string[],
): boolean {
  if (!isAllowedServerUrl(url)) return false;
  try {
    const host = new URL(url).host.toLowerCase();
    return (
      host === new URL(issuer).host.toLowerCase() ||
      endpointHosts.includes(host)
    );
  } catch {
    return false;
  }
}

export interface LoginConfigDeps {
  env: Env;
  readFile: FileReader;
  homedir: () => string;
}

/** `oidc.<path>: <message>` for a schema issue. */
function issueText(i: z.core.$ZodIssue | undefined): string {
  if (!i) return "invalid";
  const path = i.path.map(String).join(".");
  return path ? `oidc.${path}: ${i.message}` : i.message;
}

type Result = { ok: true; oidc: OidcConfig } | { ok: false; error: string };

type SecretKeys = { clientSecretEnv?: string; clientSecretFile?: string };

/** The configured secret (`undefined` = none), or an error naming the source only. Never throws. */
function resolveSecret(
  d: LoginConfigDeps,
  name: string,
  o: SecretKeys,
): { ok: true; secret?: Secret } | { ok: false; error: string } {
  if (o.clientSecretEnv) {
    let v: string | undefined;
    try {
      v = d.env[o.clientSecretEnv]?.trim();
    } catch {
      v = undefined;
    }
    return v
      ? { ok: true, secret: new Secret(v) }
      : {
          ok: false,
          error: `${name}: oidc.clientSecretEnv ${o.clientSecretEnv} is not set`,
        };
  }
  if (o.clientSecretFile) {
    let v: string | undefined;
    try {
      v = d.readFile(o.clientSecretFile)?.trim();
    } catch {
      v = undefined;
    }
    return v
      ? { ok: true, secret: new Secret(v) }
      : {
          ok: false,
          error: `${name}: oidc.clientSecretFile ${o.clientSecretFile} is missing or empty`,
        };
  }
  return { ok: true };
}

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
      error: `${name}: oidc { issuer, clientId } is missing or invalid (${issueText(r.error.issues[0])})`,
    };
  }
  const sec = resolveSecret(d, name, r.data);
  if (!sec.ok) return sec;
  return {
    ok: true,
    oidc: {
      issuer: r.data.issuer.replace(/\/+$/, ""),
      clientId: r.data.clientId,
      scope: r.data.scope ?? DEFAULT_LOGIN_SCOPE,
      ...(r.data.audience ? { audience: r.data.audience } : {}),
      tenantClaim: r.data.tenantClaim ?? DEFAULT_TENANT_CLAIM,
      endpointHosts: r.data.endpointHosts ?? [],
      ...(sec.secret ? { clientSecret: sec.secret } : {}),
      bearer: r.data.bearer ?? "access_token",
    },
  };
}
