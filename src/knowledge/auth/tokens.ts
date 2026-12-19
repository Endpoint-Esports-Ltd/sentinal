/**
 * Static API tokens (`AUTH=tokens`, master D5): sha256-hashed entries in a
 * zod-validated file, compared in constant time, reloaded on change.
 *
 * Reload is stat-driven and throttled (`reloadIntervalMs`, default 1 s): when
 * the file's mtime/ctime/size/inode change it is re-read. ⛔ An invalid or
 * missing file FAILS CLOSED — every static token is refused until it is
 * fixed — so a botched revocation can never leave a revoked token valid. One
 * structured error is logged per bad version (path + issue paths, never token
 * material), and `state()` exposes it for metrics/readiness (Phase 4).
 * Fail-closed covers `skt_`-prefixed values (what `generateToken` issues);
 * other bearer values fall through to the OIDC modes, so a tokens-file outage
 * never takes SSO down with it. Issue static tokens with `generateToken`.
 */
import { readFileSync, statSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import {
  authFailure,
  type AuthFailure,
  type AuthLogger,
  type Principal,
} from "./principal.js";
import {
  hashToken,
  parseTokensFile,
  TOKEN_PREFIX,
  type TokenEntry,
  type TokensFileIssue,
} from "./tokens-file.js";

export interface TokenAuthenticatorOptions {
  path: string;
  reloadIntervalMs?: number;
  /** Milliseconds since the epoch. */
  now?: () => number;
  log?: AuthLogger;
}

export interface TokensFileState {
  ok: boolean;
  /** When the current valid set was loaded (ISO), or `null` if never. */
  loadedAt: string | null;
  /** Entries in the active set (0 while failing closed). */
  tokens: number;
  error?: { message: string; issues?: TokensFileIssue[] };
}

export interface TokenAuthenticator {
  /** A principal, a failure (expired / file invalid), or `null` = not a static token. */
  authenticate(token: string): Promise<Principal | AuthFailure | null>;
  state(): TokensFileState;
}

interface LoadedEntry {
  entry: TokenEntry;
  hash: Buffer;
  expiresAtMs: number | null;
}

function signatureOf(path: string): string {
  const s = statSync(path);
  return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}

function toPrincipal(e: TokenEntry): Principal {
  return {
    tenantId: e.tenant,
    subject: `token:${e.subject}`,
    scopes: new Set(e.scopes),
    namespaces: e.namespaces === "*" ? "*" : new Set(e.namespaces),
    projects: e.projects ? new Set(e.projects) : "*",
    via: "token",
  };
}

export function createTokenAuthenticator(
  opts: TokenAuthenticatorOptions,
): TokenAuthenticator {
  const now = opts.now ?? Date.now;
  const interval = opts.reloadIntervalMs ?? 1000;
  const log = opts.log ?? (() => {});

  let entries: LoadedEntry[] = [];
  let loadedSignature: string | null = null;
  let lastCheck = now();
  let state: TokensFileState = { ok: false, loadedAt: null, tokens: 0 };
  let lastLoggedBad: string | null = null;

  function failClosed(
    signature: string,
    error: NonNullable<TokensFileState["error"]>,
  ): void {
    entries = [];
    loadedSignature = signature;
    state = { ok: false, loadedAt: state.loadedAt, tokens: 0, error };
    if (lastLoggedBad !== signature) {
      lastLoggedBad = signature;
      log(
        "error",
        "knowledge auth: tokens file invalid; static tokens disabled",
        {
          path: opts.path,
          reason: error.message,
          issues: error.issues ?? [],
        },
      );
    }
  }

  /** Returns an error when the file is unusable (startup uses it to throw). */
  function load(): NonNullable<TokensFileState["error"]> | null {
    let signature: string;
    let text: string;
    try {
      signature = signatureOf(opts.path);
      if (signature === loadedSignature) return state.error ?? null;
      text = readFileSync(opts.path, "utf8");
    } catch {
      const error = { message: "tokens file is unreadable" };
      failClosed("unreadable", error);
      return error;
    }
    const parsed = parseTokensFile(text);
    if (!parsed.ok) {
      const error = { message: parsed.message, issues: parsed.issues };
      failClosed(signature, error);
      return error;
    }
    entries = parsed.file.tokens.map((entry) => ({
      entry,
      hash: Buffer.from(entry.sha256, "hex"),
      expiresAtMs: entry.expiresAt ? Date.parse(entry.expiresAt) : null,
    }));
    loadedSignature = signature;
    lastLoggedBad = null;
    state = {
      ok: true,
      loadedAt: new Date(now()).toISOString(),
      tokens: entries.length,
    };
    log("info", "knowledge auth: tokens file loaded", {
      path: opts.path,
      tokens: entries.length,
    });
    return null;
  }

  const startupError = load();
  if (startupError) {
    const where = startupError.issues
      ?.map((i) => `${i.path} (${i.code})`)
      .join(", ");
    throw new Error(
      `Invalid tokens file ${opts.path}: ${startupError.message}${where ? `: ${where}` : ""}`,
    );
  }

  function maybeReload(): void {
    const t = now();
    if (t - lastCheck < interval) return;
    lastCheck = t;
    load();
  }

  return {
    async authenticate(token) {
      maybeReload();
      if (!state.ok) {
        // Fail closed for anything that is (by prefix) a static token; other
        // bearer values (JWTs, IdP PATs) are left to the OIDC modes.
        return token.startsWith(TOKEN_PREFIX)
          ? authFailure("static tokens are unavailable")
          : null;
      }
      const presented = Buffer.from(hashToken(token), "hex");
      let match: LoadedEntry | null = null;
      // Compare against EVERY entry — no early exit — so timing reveals nothing.
      for (const e of entries) {
        if (timingSafeEqual(presented, e.hash) && match === null) match = e;
      }
      if (!match) return null;
      if (match.expiresAtMs !== null && now() >= match.expiresAtMs) {
        return authFailure("token expired");
      }
      return toPrincipal(match.entry);
    },
    state: () => ({ ...state }),
  };
}
