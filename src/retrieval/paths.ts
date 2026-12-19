/**
 * Path normalization before data leaves the machine (D11).
 *
 * Absolute paths inside the repo (any checkout or worktree of it) become
 * repo-relative, and the home directory becomes `~`, so teammates' copies
 * of the same observation are identical and dedupe. Pure and idempotent: the
 * output contains no absolute path under a root or the home, so a second
 * pass changes nothing. The local DB keeps the originals.
 */

export interface NormalizePathsOptions {
  /** One repo root (master contract form). */
  repoRoot?: string;
  /** Every checkout/worktree root of the same repo. */
  repoRoots?: readonly string[];
  /** The user's home directory. */
  home?: string;
}

/** Characters that may continue a path after a root. */
const REST = "[^\\s`'\"()<>,;|]*";
/** A root must not be preceded by a path character… */
const BEFORE = "(?<![\\w./\\\\~-])";
/** …and must end at a separator or a non-path character. */
const AFTER = "(?=$|[^\\w.\\\\/-])";

const isWindows = (p: string) => /^[A-Za-z]:[\\/]/.test(p);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function trimSep(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, "") : p;
}

/** All spellings of a root that may appear in text. */
function variants(root: string): string[] {
  const r = trimSep(root);
  if (isWindows(r)) return [r];
  const out = [r];
  if (r === "/private/var" || r.startsWith("/private/var/")) {
    out.push(r.slice("/private".length));
  } else if (r === "/var" || r.startsWith("/var/")) {
    out.push(`/private${r}`);
  }
  return out;
}

interface Rule {
  re: RegExp;
  replace: (rest: string | undefined) => string;
  length: number;
}

function ruleFor(
  spelling: string,
  replace: (rest: string | undefined) => string,
): Rule {
  const win = isWindows(spelling);
  const body = win
    ? spelling.split(/[\\/]/).map(escapeRe).join("[\\\\/]")
    : escapeRe(spelling);
  const sep = win ? "[\\\\/]" : "/";
  const re = new RegExp(
    `${BEFORE}${body}(?:(${sep}${REST})|${AFTER})`,
    win ? "gi" : "g",
  );
  return { re, replace, length: spelling.length };
}

const restOf = (rest: string | undefined) =>
  (rest ?? "").slice(1).replace(/\\/g, "/");

/** Replace repo paths by repo-relative ones and the home by `~`. */
export function normalizePaths(
  text: string,
  opts: NormalizePathsOptions,
): string {
  const roots = [
    ...(opts.repoRoots ?? []),
    ...(opts.repoRoot ? [opts.repoRoot] : []),
  ].filter(Boolean);
  const rules: Rule[] = [];
  for (const root of roots) {
    for (const v of variants(root)) {
      rules.push(ruleFor(v, (rest) => restOf(rest) || "."));
    }
  }
  // Longest first: a worktree nested in the main checkout wins.
  rules.sort((a, b) => b.length - a.length);
  if (opts.home) {
    for (const v of variants(opts.home)) {
      rules.push(
        ruleFor(v, (rest) => {
          const r = restOf(rest);
          return r ? `~/${r}` : "~";
        }),
      );
    }
  }
  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.re, (_m, rest: string | undefined) =>
      rule.replace(rest),
    );
  }
  return out;
}
