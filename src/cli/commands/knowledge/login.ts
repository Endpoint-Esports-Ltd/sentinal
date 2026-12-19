/**
 * `sentinal knowledge login [--route] [--issuer] [--client-id]` and
 * `sentinal knowledge logout [--route]` (Phase 6, Task 9).
 *
 * `--route` defaults to the only `login: true` server. The device flow runs
 * only against the CONFIGURED issuer (D8): `--issuer` may restate it, never
 * replace it; `--client-id` overrides the configured client id. Only the
 * verification URI and user code are printed — never a token.
 */
import type { Env, FileReader } from "../../../knowledge/client/config.js";
import { configHome } from "../../../knowledge/client/config.js";
import {
  deviceLogin,
  logout,
  type LoginFetch,
} from "../../../knowledge/client/login.js";
import {
  loginServers,
  oidcFor,
  type OidcConfig,
} from "../../../knowledge/client/login-config.js";

export interface LoginDeps {
  env: Env;
  readFile: FileReader;
  homedir: () => string;
  fetch?: LoginFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Streams the device-code prompt while polling. */
  print: (line: string) => void;
}

export interface CommandResult {
  lines: string[];
  exitCode: number;
}

const fail = (line: string): CommandResult => ({ lines: [line], exitCode: 1 });
const trim = (u: string) => u.replace(/\/+$/, "");

function pickRoute(
  deps: LoginDeps,
  route: string | undefined,
): { name: string } | { error: string } {
  if (route) return { name: route };
  const names = loginServers(deps);
  if (names.length === 1) return { name: names[0]! };
  if (names.length === 0) {
    return {
      error:
        "no login server is configured (add login: true and oidc to knowledge.json)",
    };
  }
  return {
    error: `several login servers — pass --route (${names.join(", ")})`,
  };
}

export async function runLogin(
  opts: { route?: string; issuer?: string; clientId?: string },
  deps: LoginDeps,
): Promise<CommandResult> {
  const picked = pickRoute(deps, opts.route);
  if ("error" in picked) return fail(`knowledge login: ${picked.error}`);
  const o = oidcFor(deps, picked.name);
  if (!o.ok) return fail(`knowledge login: ${o.error}`);
  if (opts.issuer && trim(opts.issuer) !== o.oidc.issuer) {
    return fail(
      `knowledge login: --issuer must be the configured issuer of ${picked.name} (${o.oidc.issuer})`,
    );
  }
  const oidc: OidcConfig = opts.clientId
    ? { ...o.oidc, clientId: opts.clientId }
    : o.oidc;
  try {
    const r = await deviceLogin({
      server: { name: picked.name },
      oidc,
      home: configHome(deps.env, deps.homedir),
      fetch: deps.fetch,
      now: deps.now,
      sleep: deps.sleep,
      print: deps.print,
    });
    const until = r.expiresAt
      ? ` (token valid until ${new Date(r.expiresAt).toISOString()})`
      : "";
    return {
      lines: [`Logged in to ${picked.name}${until}.`],
      exitCode: 0,
    };
  } catch (e) {
    return fail(
      `knowledge login: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export async function runLogout(
  opts: { route?: string },
  deps: LoginDeps,
): Promise<CommandResult> {
  const picked = pickRoute(deps, opts.route);
  if ("error" in picked) return fail(`knowledge logout: ${picked.error}`);
  const o = oidcFor(deps, picked.name);
  const r = await logout({
    home: configHome(deps.env, deps.homedir),
    name: picked.name,
    oidc: o.ok ? o.oidc : null,
    fetch: deps.fetch,
  });
  if (!r.removed) {
    return { lines: [`${picked.name}: not logged in.`], exitCode: 0 };
  }
  return {
    lines: [
      `Logged out of ${picked.name}${r.revoked ? " (refresh token revoked)" : ""}.`,
    ],
    exitCode: 0,
  };
}
