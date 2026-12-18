/**
 * Remote URL normalization for the portable project ID (D6 of
 * docs/plans/2026-12-18-distributed-knowledge-server.md).
 *
 * Every way of addressing one repository — https with or without
 * credentials, `ssh://`, the scp-like `git@host:path`, `git://`, any port,
 * a trailing `.git` or `/`, any letter case — must collapse to ONE string,
 * because the project id is a hash of it. Ports are always dropped
 * (coordinator decision, 2026-12-18): a port never identifies a repository,
 * and a team mixing ssh on :2222 with https must not split into two projects.
 *
 * ⛔ Changing any output here re-keys every project. The hash input carries a
 * version tag (`"v1\n"`, see portable-id.ts) for exactly that reason; freeze
 * behaviour with the table in portable-id-normalize.test.ts.
 *
 * Pure: no imports, no I/O. Bundled into the OpenCode plugin eventually.
 */

const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;

/** True for the scp-like `[user@]host:path` form (no scheme). */
function isScpLike(u: string): boolean {
  const colon = u.indexOf(":");
  if (colon <= 0) return false;
  const slash = u.indexOf("/");
  if (slash >= 0 && slash < colon) return false;
  // A single letter before the colon is a Windows drive (`C:repo`, `C:/x`).
  if (colon === 1 && /^[a-z]$/i.test(u[0])) return false;
  return true;
}

/**
 * Whether a remote URL points at the local filesystem (`file://`, absolute,
 * relative, home-relative or Windows-drive paths). Such remotes are not usable
 * for a portable id: unrelated repos on different machines may share the path.
 */
export function isLocalRemote(url: string): boolean {
  if (typeof url !== "string") return false;
  const u = url.trim();
  if (u === "") return false;
  if (/^file:\/\//i.test(u)) return true;
  if (SCHEME_RE.test(u)) return false;
  if (WINDOWS_DRIVE_RE.test(u)) return true;
  if (/^(\/|\\|~|\.\.?([\\/]|$))/.test(u)) return true;
  if (isScpLike(u)) return false;
  return true; // a bare relative path such as `repo` or `.git`
}

/** Drop `user[:password]@` — the LAST `@` ends the userinfo. */
function stripUserinfo(authority: string): string {
  const at = authority.lastIndexOf("@");
  return at >= 0 ? authority.slice(at + 1) : authority;
}

/**
 * Drop `user[:password]@` from the front of an authority-plus-path, even when
 * a malformed (unencoded) password contains `/` or `:` — so no fragment of a
 * credential can reach the displayName. The prefix before the LAST `@` counts
 * as userinfo when it has no `/`, or has a `:` before its first `/` (a
 * password); otherwise the `@` belongs to the path and is kept.
 */
function dropUserinfo(s: string): string {
  const at = s.lastIndexOf("@");
  if (at <= 0) return at === 0 ? s.slice(1) : s;
  const before = s.slice(0, at);
  const slash = before.indexOf("/");
  const colon = before.indexOf(":");
  const isUserinfo = slash < 0 || (colon >= 0 && colon < slash);
  return isUserinfo ? s.slice(at + 1) : s;
}

/** Drop any `:port`, keeping a bracketed IPv6 literal intact. */
function stripPort(host: string): string {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end >= 0 ? host.slice(0, end + 1) : host;
  }
  const colon = host.indexOf(":");
  return colon >= 0 ? host.slice(0, colon) : host;
}

/** Common tail: slashes, `.git`, trailing `/`, lowercase. */
function tidy(path: string): string {
  let p = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  p = p.replace(/\/+$/, "");
  p = p.replace(/\.git$/i, "");
  p = p.replace(/\/+$/, "");
  return p.toLowerCase();
}

function normalizeLocal(path: string): string | null {
  const p = tidy(path);
  return p === "" ? null : p;
}

function joinHostPath(rawHost: string, rawPath: string): string | null {
  const host = stripPort(stripUserinfo(rawHost)).toLowerCase();
  const path = tidy(rawPath).replace(/^\/+/, "");
  if (host === "" || path === "") return null;
  return `${host}/${path}`;
}

/**
 * Normalize a git remote URL to `host/path` (lowercase, no scheme,
 * credentials, port, trailing `.git` or `/`). Local remotes normalize to their
 * tidied path. Returns `null` for anything unusable. Never throws.
 */
export function normalizeRemoteUrl(url: string): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (trimmed === "") return null;

  const scheme = SCHEME_RE.exec(trimmed);
  if (scheme) {
    const rest = dropUserinfo(trimmed.slice(scheme[0].length));
    const slash = rest.indexOf("/");
    if (scheme[1].toLowerCase() === "file") {
      return slash < 0 ? null : normalizeLocal(rest.slice(slash));
    }
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const path = slash < 0 ? "" : rest.slice(slash);
    return joinHostPath(authority, path);
  }

  if (isLocalRemote(trimmed)) return normalizeLocal(trimmed);

  // scp-like `[user@]host:path`
  const u = dropUserinfo(trimmed);
  const colon = u.indexOf(":");
  return joinHostPath(u.slice(0, colon), u.slice(colon + 1));
}
