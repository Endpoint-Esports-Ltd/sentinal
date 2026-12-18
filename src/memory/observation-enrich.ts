/**
 * After-insert enrichment of a NEW observation (Phase 10): the deterministic
 * supersession rule, then citations of its files. Best-effort — a failure
 * here never fails the write. Dedupe-bumped rows (no insert) never get here.
 */

import { isAbsolute } from "node:path";
import { resolveWorkspaceRoot } from "../project/identity.js";
import { captureCitations } from "./citations-capture.js";
import type { MemoryStore } from "./store.js";
import type { Observation } from "./types.js";

export function enrichAfterInsert(store: MemoryStore, obs: Observation): void {
  try {
    store.supersedeOlder(obs);
  } catch {
    /* non-fatal */
  }
  if (obs.filePaths.length === 0) return;
  try {
    // Only resolve the checkout (one git spawn) when a path is relative.
    const root = obs.filePaths.every((p) => isAbsolute(p))
      ? obs.projectPath
      : resolveWorkspaceRoot(obs.projectPath);
    const citations = captureCitations(obs.filePaths, root);
    if (citations.length > 0) store.setCitations(obs.id, citations);
  } catch {
    /* non-fatal */
  }
}
