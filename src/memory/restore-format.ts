/**
 * Context Restoration — markdown rendering and citation checks (Phase 10).
 *
 * The restored block is an id index (`renderContextIndex` from the
 * retrieval core): one `#<id> [type] title (age)` line per item, so the
 * agent fetches full text with `memory_get`. Shared items (negative ids,
 * `.sentinal/project-memory.json`) have no row to fetch and render as
 * `- [type] title (shared)`. An item with a stale or missing citation in the
 * local checkout gets ` ⚠ stale citation: <path>`.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { checkCitation } from "../retrieval/citations.js";
import { renderContextIndex } from "../retrieval/session-context.js";
import type { Observation } from "./types.js";

export const DEFAULTS = {
  recentLimit: 10,
  maxOutputLength: 3000,
  budgetTokens: 1000,
} as const;

export const RESTORE_FOOTER = "Use memory_get with these ids for full text.";

/** Token budget: `SENTINAL_RESTORE_BUDGET_TOKENS` (positive int) or 1000. */
export function restoreBudgetTokens(): number {
  const n = Number(process.env.SENTINAL_RESTORE_BUDGET_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULTS.budgetTokens;
}

/** Read a workspace file; null when unreadable or outside the workspace. */
function readInWorkspace(workspace: string, path: string): string | null {
  if (isAbsolute(path)) return null;
  const full = join(workspace, path);
  const rel = relative(workspace, full);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  try {
    return readFileSync(full, "utf-8");
  } catch {
    return null;
  }
}

/** id → first cited path whose citation is stale or missing. */
export async function staleCitations(
  items: readonly Observation[],
  workspace: string,
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (const item of items) {
    for (const c of item.citations ?? []) {
      const status = await checkCitation(c, (p) =>
        readInWorkspace(workspace, p),
      );
      if (status !== "fresh") {
        out.set(item.id, c.path);
        break;
      }
    }
  }
  return out;
}

export interface RestoreMarkdownInput {
  projectPath: string;
  items: readonly Observation[];
  stale: ReadonlyMap<number, string>;
  /** Shared observations left out of the core list. */
  sharedOmitted: number;
  /** The "Related projects" index ("" for none). */
  related: string;
  maxOutputLength?: number;
  now?: number;
}

export function renderRestoreMarkdown(input: RestoreMarkdownInput): string {
  const now = input.now ?? Date.now();
  const [header, ...lines] = renderContextIndex(
    input.items.map((o) => ({
      id: o.id,
      type: o.type,
      title: o.title,
      timestamp: o.timestamp,
    })),
    { now },
  ).split("\n");
  const body = lines.map((line, i) => {
    const item = input.items[i]!;
    let out = item.id < 0 ? `${line.replace(/^#-?\d+ /, "- ")} (shared)` : line;
    const stale = input.stale.get(item.id);
    if (stale) out += ` ⚠ stale citation: ${stale}`;
    return out;
  });

  const sections = [
    "## Sentinal Memory Context",
    "",
    `**Project:** ${input.projectPath}`,
    "",
    header!,
    ...body,
  ];
  if (input.sharedOmitted > 0) {
    sections.push(
      `(${input.sharedOmitted} more shared observations in .sentinal/project-memory.json)`,
    );
  }
  sections.push("", RESTORE_FOOTER);
  if (input.related !== "") sections.push("", input.related);

  let markdown = sections.join("\n");
  const max = input.maxOutputLength ?? DEFAULTS.maxOutputLength;
  if (markdown.length > max) {
    markdown = markdown.slice(0, max - 20) + "\n\n*(truncated)*";
  }
  return markdown;
}
