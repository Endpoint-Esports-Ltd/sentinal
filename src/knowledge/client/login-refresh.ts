/**
 * Login token refresh (Phase 6, Deviation 8): `login` servers whose access
 * token expires within 5 minutes and that hold a refresh token get a
 * `grant_type=refresh_token` call to the store's token endpoint (recorded at
 * login from the configured issuer's discovery). Before any request the
 * endpoint is re-checked against the server's CURRENT oidc config
 * (`endpointAllowed`: https, the issuer's host or `oidc.endpointHosts`), so
 * removing a host stops refreshes there; a changed issuer or an invalid oidc
 * config refuses too. Without an `oidc` lookup only the saved issuer's host
 * is allowed (login's own rule). The client secret comes from the current
 * config only (an unresolvable one is an invalid config, so nothing is sent);
 * a changed `oidc.bearer` refuses; an `id_token` login must get back an
 * id_token naming the same identity. Run by the sidecar's knowledge client on start and each drain
 * tick, and by every `knowledge` CLI command.
 *
 * Concurrency (sidecar tick vs CLI): the store is re-read just before the
 * request and the refresh skipped when another process already moved it;
 * writes are tmp + rename; an `invalid_grant` after a concurrent rotation
 * re-reads once and keeps the newer file. `identity` / `loginId` carry over.
 * A failure is a warning naming the server only — never a secret, never a
 * throw — and leaves the file to expire naturally.
 */
import {
  endpointAllowed,
  type OidcConfig,
  type oidcFor,
} from "./login-config.js";
import {
  clientAuth,
  identityFromIdToken,
  readLoginStore,
  storeFromTokens,
  writeLoginStore,
  type LoginFetch,
  type LoginStore,
} from "./login.js";

export const REFRESH_WITHIN_MS = 5 * 60_000;

export type RefreshStatus = "refreshed" | "skipped" | "concurrent" | "failed";

export interface RefreshDeps {
  /** The configured `login: true` servers. */
  names: readonly string[];
  /** `$SENTINAL_HOME`. */
  home: string;
  fetch?: LoginFetch;
  now?: () => number;
  warn?: (message: string) => void;
  withinMs?: number;
  /** The server's current oidc config (`oidcFor`), re-checked before each refresh. */
  oidc?: (name: string) => ReturnType<typeof oidcFor>;
}

const trimSlash = (s: string) => s.replace(/\/+$/, "");

type OidcLookup = ReturnType<typeof oidcFor> | undefined;

/** Why the saved token endpoint may not receive the refresh token, or null. */
function refusal(store: LoginStore, cfg: OidcLookup): string | null {
  if (cfg && !cfg.ok) return `oidc config is invalid: ${cfg.error}`;
  if (cfg && trimSlash(cfg.oidc.issuer) !== trimSlash(store.issuer)) {
    return "the configured issuer changed since login";
  }
  if (cfg && cfg.oidc.bearer !== (store.bearer ?? "access_token")) {
    return "the configured bearer changed since login";
  }
  const issuer = cfg ? cfg.oidc.issuer : store.issuer;
  const hosts = cfg ? cfg.oidc.endpointHosts : [];
  return endpointAllowed(store.tokenEndpoint, issuer, hosts)
    ? null
    : "token endpoint is not allowed (https on the issuer's host or in oidc.endpointHosts)";
}

/**
 * Does a refreshed id_token name the login's identity? `issuer|sub|tenant`
 * with the configured tenant claim; without a config lookup the tenant claim
 * is unknown, so only `issuer|sub` is compared.
 */
function sameIdentity(
  idToken: string,
  store: LoginStore,
  oidc: OidcConfig | null,
): boolean {
  if (!store.identity) return false;
  if (oidc) {
    return identityFromIdToken(idToken, oidc.tenantClaim) === store.identity;
  }
  const next = identityFromIdToken(idToken, "");
  const head = (id: string) => id.slice(0, id.lastIndexOf("|"));
  return next !== null && head(next) === head(store.identity);
}

const same = (a: LoginStore, b: LoginStore | null) =>
  !!b && a.accessToken === b.accessToken && a.expiresAt === b.expiresAt;

async function refreshOne(
  name: string,
  d: RefreshDeps,
): Promise<{ status: RefreshStatus; error?: string }> {
  const now = d.now ?? Date.now;
  const first = readLoginStore(d.home, name);
  if (
    !first?.refreshToken ||
    first.expiresAt === undefined ||
    first.expiresAt - now() > (d.withinMs ?? REFRESH_WITHIN_MS)
  ) {
    return { status: "skipped" };
  }
  // Re-read right before the request: another process may have refreshed.
  const before = readLoginStore(d.home, name);
  if (!before || !same(first, before)) return { status: "concurrent" };
  // Checked on the store the request will use, before anything is sent.
  const cfg = d.oidc?.(name);
  const refused = refusal(before, cfg);
  if (refused) return { status: "failed", error: refused };
  const oidc = cfg?.ok ? cfg.oidc : null;
  const bearer = before.bearer ?? "access_token";
  const fetch = d.fetch ?? ((i, init) => globalThis.fetch(i, init));
  let status: number;
  let body: Record<string, unknown> = {};
  try {
    const res = await fetch(before.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: before.refreshToken!,
        client_id: before.clientId,
        // From the CURRENT config only; never stored with the tokens.
        ...(oidc ? clientAuth(oidc) : {}),
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    status = res.status;
    try {
      const v = (await res.json()) as unknown;
      if (v && typeof v === "object") body = v as Record<string, unknown>;
    } catch {
      /* non-JSON */
    }
  } catch {
    return { status: "failed", error: "token endpoint unreachable" };
  }
  if (status === 200) {
    const next = storeFromTokens(
      body,
      {
        tokenEndpoint: before.tokenEndpoint,
        clientId: before.clientId,
        issuer: before.issuer,
      },
      now(),
      {
        identity: before.identity,
        loginId: before.loginId,
        refreshToken: before.refreshToken,
      },
      bearer,
    );
    if (!next) {
      return {
        status: "failed",
        error:
          bearer === "id_token"
            ? "the provider returned no id_token on refresh; run sentinal knowledge login"
            : "no access token returned",
      };
    }
    if (
      bearer === "id_token" &&
      !sameIdentity(next.accessToken, before, oidc)
    ) {
      return {
        status: "failed",
        error:
          "the refreshed id_token names a different identity; run sentinal knowledge login",
      };
    }
    writeLoginStore(d.home, name, next);
    return { status: "refreshed" };
  }
  const code = typeof body.error === "string" ? body.error : `HTTP ${status}`;
  if (code === "invalid_grant") {
    // A concurrent refresh may have rotated the refresh token: keep it.
    const after = readLoginStore(d.home, name);
    if (after && !same(before, after)) return { status: "concurrent" };
  }
  return { status: "failed", error: code };
}

/** Refresh every login token near expiry. Never throws. */
export async function refreshLogins(
  d: RefreshDeps,
): Promise<Array<{ name: string; status: RefreshStatus }>> {
  const out: Array<{ name: string; status: RefreshStatus }> = [];
  for (const name of d.names) {
    let r: { status: RefreshStatus; error?: string };
    try {
      r = await refreshOne(name, d);
    } catch {
      r = { status: "failed", error: "unexpected error" };
    }
    if (r.status === "failed") {
      d.warn?.(
        `${name}: login token refresh failed (${r.error ?? "unknown"}); run sentinal knowledge login --route ${name} if it expires`,
      );
    }
    out.push({ name, status: r.status });
  }
  return out;
}

/**
 * The client's periodic refresh job: only `login` servers, single-flight,
 * and each failure logged once until that server refreshes again.
 */
export function createLoginRefresher(
  d: Omit<RefreshDeps, "warn"> & { log?: (message: string) => void },
): () => Promise<void> {
  const warned = new Set<string>();
  let running: Promise<void> | null = null;
  return () => {
    if (d.names.length === 0) return Promise.resolve();
    running ??= refreshLogins({
      ...d,
      warn: (m) => {
        const name = m.slice(0, m.indexOf(":"));
        if (warned.has(name)) return;
        warned.add(name);
        d.log?.(m);
      },
    })
      .then((rs) => {
        for (const r of rs) if (r.status === "refreshed") warned.delete(r.name);
      })
      .catch(() => {})
      .finally(() => {
        running = null;
      });
    return running;
  };
}
