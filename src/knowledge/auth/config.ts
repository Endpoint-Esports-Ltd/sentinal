/**
 * Read the knowledge server's auth configuration from the environment
 * (`SENTINAL_KNOWLEDGE_SERVER_*`, master plan "Client configuration").
 *
 * | Variable                               | Meaning                                         |
 * | -------------------------------------- | ----------------------------------------------- |
 * | `AUTH`                                 | comma list of `none`/`tokens`/`oidc` (default `none`) |
 * | `BIND`                                 | bind address; `none` requires loopback (default `127.0.0.1`) |
 * | `TOKENS_FILE`                          | static tokens file (required for `tokens`)      |
 * | `OIDC_ISSUER`, `OIDC_AUDIENCE`         | required for `oidc`                             |
 * | `OIDC_ISSUER_ALIASES`                  | comma list of extra JWT `iss` values (e.g. `accounts.google.com`) |
 * | `OIDC_TENANT_CLAIM`                    | default `urn:zitadel:iam:user:resourceowner:id` |
 * | `OIDC_SCOPES_CLAIM`                    | extra scopes claim (besides `scope`/`scp`)      |
 * | `OIDC_ROLES_CLAIM`                     | default Zitadel project roles; empty disables   |
 * | `OIDC_NAMESPACES_CLAIM`, `OIDC_PROJECTS_CLAIM` | optional                                |
 * | `OIDC_INTROSPECTION_CLIENT_ID` / `_SECRET` | enable RFC 7662 introspection (both or neither) |
 * | `OIDC_CLOCK_SKEW_SECONDS`              | default 60                                      |
 * | `OIDC_JWKS_TTL_SECONDS`, `OIDC_INTROSPECTION_TTL_SECONDS` | cache TTLs              |
 *
 * Zitadel PATs: their introspection response must carry the tenant claim (and
 * roles) or they are refused (fail closed). If a real Zitadel lacks them,
 * add a subject→grants fallback via `ClaimMapping.resolveGrants`.
 *
 * Errors name variables, never values.
 */
import type {
  AuthenticatorConfig,
  AuthMode,
  OidcSettings,
} from "./authenticate.js";
import { DEFAULT_CLAIM_MAPPING, type ClaimMapping } from "./claims.js";

export const AUTH_ENV_PREFIX = "SENTINAL_KNOWLEDGE_SERVER_";

const MODES: readonly AuthMode[] = ["none", "tokens", "oidc"];

type Env = Record<string, string | undefined>;

export type LoadedAuthConfig = Pick<
  AuthenticatorConfig,
  "modes" | "bind" | "tokensFile"
> & {
  oidc?: OidcSettings & { mapping: ClaimMapping };
};

export function loadAuthConfig(env: Env = process.env): LoadedAuthConfig {
  const get = (name: string) => env[AUTH_ENV_PREFIX + name];
  const nonEmpty = (name: string) => {
    const v = get(name)?.trim();
    return v ? v : undefined;
  };
  const seconds = (name: string): number | undefined => {
    const raw = nonEmpty(name);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw))
      throw new Error(
        `${AUTH_ENV_PREFIX}${name} must be a whole number of seconds`,
      );
    return Number(raw);
  };

  const modeList = (get("AUTH") ?? "none")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (modeList.length === 0)
    throw new Error(`${AUTH_ENV_PREFIX}AUTH lists no mode`);
  for (const m of modeList) {
    if (!MODES.includes(m as AuthMode)) {
      throw new Error(
        `${AUTH_ENV_PREFIX}AUTH has unknown mode "${m}" (use none, tokens, oidc)`,
      );
    }
  }
  const modes = [...new Set(modeList)] as AuthMode[];

  const out: LoadedAuthConfig = {
    modes,
    bind: nonEmpty("BIND") ?? "127.0.0.1",
  };

  if (modes.includes("tokens")) {
    const file = nonEmpty("TOKENS_FILE");
    if (!file)
      throw new Error(`AUTH=tokens requires ${AUTH_ENV_PREFIX}TOKENS_FILE`);
    out.tokensFile = file;
  }

  if (modes.includes("oidc")) {
    const issuer = nonEmpty("OIDC_ISSUER");
    const audience = nonEmpty("OIDC_AUDIENCE");
    if (!issuer)
      throw new Error(`AUTH=oidc requires ${AUTH_ENV_PREFIX}OIDC_ISSUER`);
    if (!audience)
      throw new Error(`AUTH=oidc requires ${AUTH_ENV_PREFIX}OIDC_AUDIENCE`);
    const clientId = nonEmpty("OIDC_INTROSPECTION_CLIENT_ID");
    const clientSecret = nonEmpty("OIDC_INTROSPECTION_CLIENT_SECRET");
    if (Boolean(clientId) !== Boolean(clientSecret)) {
      throw new Error(
        `${AUTH_ENV_PREFIX}OIDC_INTROSPECTION_CLIENT_ID and ${AUTH_ENV_PREFIX}OIDC_INTROSPECTION_CLIENT_SECRET must be set together`,
      );
    }

    const mapping: ClaimMapping = { ...DEFAULT_CLAIM_MAPPING };
    const tenantClaim = nonEmpty("OIDC_TENANT_CLAIM");
    if (tenantClaim) mapping.tenantClaim = tenantClaim;
    const rolesRaw = get("OIDC_ROLES_CLAIM");
    if (rolesRaw !== undefined) {
      if (rolesRaw.trim()) mapping.rolesClaim = rolesRaw.trim();
      else delete mapping.rolesClaim;
    }
    for (const [env, key] of [
      ["OIDC_SCOPES_CLAIM", "scopesClaim"],
      ["OIDC_NAMESPACES_CLAIM", "namespacesClaim"],
      ["OIDC_PROJECTS_CLAIM", "projectsClaim"],
    ] as const) {
      const v = nonEmpty(env);
      if (v) mapping[key] = v;
    }

    const oidc: OidcSettings & { mapping: ClaimMapping } = {
      issuer,
      audience,
      mapping,
    };
    if (clientId && clientSecret) {
      oidc.clientId = clientId;
      oidc.clientSecret = clientSecret;
    }
    // Unset or "" = no aliases; any listed entry that is blank is an error.
    const aliasesRaw = get("OIDC_ISSUER_ALIASES");
    if (aliasesRaw) {
      const aliases = aliasesRaw.split(",").map((a) => a.trim());
      if (aliases.some((a) => !a))
        throw new Error(
          `${AUTH_ENV_PREFIX}OIDC_ISSUER_ALIASES has an empty entry`,
        );
      oidc.issuerAliases = aliases;
    }
    const skew = seconds("OIDC_CLOCK_SKEW_SECONDS");
    if (skew !== undefined) oidc.clockSkewSec = skew;
    const jwksTtl = seconds("OIDC_JWKS_TTL_SECONDS");
    if (jwksTtl !== undefined) oidc.jwksTtlMs = jwksTtl * 1000;
    const introTtl = seconds("OIDC_INTROSPECTION_TTL_SECONDS");
    if (introTtl !== undefined) oidc.introspectionTtlMs = introTtl * 1000;
    out.oidc = oidc;
  }
  return out;
}
