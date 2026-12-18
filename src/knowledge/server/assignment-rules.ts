/**
 * D9 namespace auto-assignment rules (Phase 4). A rule set per namespace
 * lists explicit project ids and origin globs. An origin glob only counts
 * when the client's `displayName` provably derives the project id — the
 * exact D6 formula `pid1_ + sha256("v1\n" + origin)` — so a forged display
 * name can never steer (or squat) a project into a namespace. Root-commit
 * (`pid1r_`) and path (`pidl_`) ids never verify an origin.
 *
 * The hash is recomputed here rather than imported from src/project (whose
 * graph reaches the sidecar); assignment-rules.test.ts pins it to
 * `portableIdFromOrigin`.
 */
import { createHash } from "node:crypto";
import type { StoredRules } from "./storage/server-types.js";

const HASH_VERSION = "v1\n";

/** Glob segment → regex: `*` = any run of non-`/` chars; all else literal. */
function segmentRe(seg: string): string {
  return seg
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
}

export function originMatches(glob: string, displayName: string): boolean {
  const g = glob.toLowerCase().split("/");
  const d = displayName.toLowerCase().split("/");
  if (g.length !== d.length) return false;
  return g.every((seg, i) => new RegExp(`^${segmentRe(seg)}$`).test(d[i]!));
}

/** The display name when it derives `projectId` (D6), else null. */
export function verifiedOrigin(
  projectId: string,
  displayName: string | undefined,
): string | null {
  if (!displayName || !projectId.startsWith("pid1_")) return null;
  const hash = createHash("sha256")
    .update(HASH_VERSION + displayName)
    .digest("hex");
  return hash === projectId.slice(5) ? displayName : null;
}

/** Namespaces whose rules match the project (sorted, unique). */
export function evaluateRules(
  rules: ReadonlyMap<string, StoredRules>,
  projectId: string,
  displayName: string | undefined,
): string[] {
  const origin = verifiedOrigin(projectId, displayName);
  const out = new Set<string>();
  for (const [ns, r] of rules) {
    if (r.projectIds.includes(projectId)) out.add(ns);
    else if (origin && r.origins.some((g) => originMatches(g, origin))) {
      out.add(ns);
    }
  }
  return [...out].sort();
}
