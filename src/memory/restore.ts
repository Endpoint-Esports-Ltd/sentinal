/**
 * Context Restoration (Phase 10: on the retrieval core's
 * `buildSessionContext`)
 *
 * Session-start / compaction context, used by both Claude Code hooks and the
 * OpenCode plugin (directly or through the sidecar's `/context`):
 *
 * - `core`: pinned observations (`metadata.pinned`) + shared memory
 *   (`.sentinal/project-memory.json`), ≤ 15, always first;
 * - `recent`: the 10 newest valid observations;
 * - `hybrid`: `service.search(semanticQuery)` hits (2 s timeout);
 * - `entityHits`: observations on the checkout's changed files.
 *
 * The last three are fused (RRF) and everything is packed to a token budget
 * (`SENTINAL_RESTORE_BUDGET_TOKENS`, default 1000), then rendered as an id
 * index with stale-citation labels (`restore-format.ts`).
 */

import { basename } from "node:path";
import {
  buildSessionContext,
  type SessionContextLists,
} from "../retrieval/session-context.js";
import type { MemoryService } from "./service.js";
import type { Observation } from "./types.js";
import { findActivePlan } from "../spec/detect.js";
import { readSharedMemory, toObservation } from "./shared.js";
import {
  DEFAULTS,
  renderRestoreMarkdown,
  restoreBudgetTokens,
  staleCitations,
} from "./restore-format.js";
import { gitRestoreInputs, gitRestoreInputsAsync } from "./restore-git.js";
import { loadRelatedProjects } from "../project/related.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RestoreOptions {
  /** STORAGE KEY — the canonical project whose observations are restored */
  projectPath: string;
  /**
   * Local checkout root that `.sentinal/project-memory.json` is read from
   * (D8), and where git changes and citations are checked. Defaults to
   * `projectPath`. In a linked worktree the two differ.
   */
  workspacePath?: string;
  /** Maximum number of recent observations */
  recentLimit?: number;
  /** Unused since Phase 10 (kept for API compatibility). */
  decisionWindowMs?: number;
  /** Maximum total output length (characters) */
  maxOutputLength?: number;
  /** Changed files; default: `git status` of the workspace */
  currentFiles?: string[];
  /** Query for the hybrid list (see `buildSemanticQuery`). */
  semanticQuery?: string;
}

export interface RestoredContext {
  /** Formatted markdown context block */
  markdown: string;
  /** Number of observations included */
  observationCount: number;
  /** Whether this project has any memory at all */
  hasMemory: boolean;
}

// ─── Lists ────────────────────────────────────────────────────────────────────

const CORE_CAP = 15;
const HYBRID_N = 20;
const ENTITY_N = 20;
const SEMANTIC_TIMEOUT_MS = 2000;

export interface RestoreListOptions {
  projectPath: string;
  workspacePath?: string;
  /** Hybrid query; absent or blank → no hybrid list. */
  query?: string;
  changedFiles?: readonly string[];
  /** Only observations with `timestamp < before` (eval time travel). */
  before?: number;
  recentLimit?: number;
  now?: number;
}

export interface RestoreLists extends SessionContextLists<Observation> {
  /** Shared observations that did not fit the core cap. */
  sharedOmitted: number;
}

const isValid = (o: Observation, now: number) =>
  o.supersededBy == null && (o.invalidatedAt == null || o.invalidatedAt > now);

function orEmpty<T>(fn: () => T[]): T[] {
  try {
    return fn();
  } catch {
    return [];
  }
}

/** Hydrate ids in order, keeping visible rows only. */
function hydrate(
  service: MemoryService,
  ids: readonly number[],
  visible: (o: Observation) => boolean,
): Observation[] {
  const byId = new Map(service.getObservations([...ids]).map((o) => [o.id, o]));
  return ids
    .map((id) => byId.get(id))
    .filter((o): o is Observation => o !== undefined && visible(o));
}

/** The four candidate lists for `buildSessionContext`. Never throws. */
export async function buildRestoreLists(
  service: MemoryService,
  opts: RestoreListOptions,
): Promise<RestoreLists> {
  const project = opts.projectPath;
  const now = opts.now ?? Date.now();
  const visible = (o: Observation) =>
    (opts.before === undefined || o.timestamp < opts.before) && isValid(o, now);
  const dateEnd = opts.before === undefined ? {} : { dateEnd: opts.before - 1 };
  const store = service.getStore();

  const recent = orEmpty(() =>
    hydrate(
      service,
      service
        .searchSync("", {
          project,
          orderBy: "date_desc",
          limit: opts.recentLimit ?? DEFAULTS.recentLimit,
          ...dateEnd,
        })
        .map((r) => r.id),
      visible,
    ),
  );

  let hybrid: Observation[] = [];
  if (opts.query?.trim()) {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const results = await Promise.race([
        service.search(opts.query, {
          project,
          limit: HYBRID_N,
          files: opts.changedFiles ? [...opts.changedFiles] : undefined,
          ...dateEnd,
        }),
        new Promise<null>((r) => {
          timer = setTimeout(r, SEMANTIC_TIMEOUT_MS, null);
        }),
      ]).finally(() => clearTimeout(timer));
      if (results) {
        hybrid = hydrate(
          service,
          results.map((r) => r.id),
          visible,
        );
      }
    } catch {
      // search failed or timed out: recent + entity lists still restore
    }
  }

  const entityHits = orEmpty(() =>
    hydrate(
      service,
      store.entityMatches(opts.changedFiles ?? [], {
        project,
        limit: ENTITY_N * 5,
      }),
      visible,
    ).slice(0, ENTITY_N),
  );
  const pinned = orEmpty(() =>
    store.pinnedObservations(project, CORE_CAP).filter(visible),
  );
  const titles = new Set([...pinned, ...recent].map((o) => o.title));
  const shared = readSharedMemory(opts.workspacePath ?? project).filter(
    (s) => !titles.has(s.title),
  );
  const room = Math.max(0, CORE_CAP - pinned.length);
  const core = [
    ...pinned,
    ...shared.slice(0, room).map((s, i) => toObservation(s, project, i)),
  ];
  return {
    core,
    recent,
    hybrid,
    entityHits,
    sharedOmitted: Math.max(0, shared.length - room),
  };
}

// ─── Restore ──────────────────────────────────────────────────────────────────

/**
 * Generate the session context block for a project. Returns
 * `{markdown: "", hasMemory: false}` when there is nothing to show.
 */
export async function restoreContext(
  service: MemoryService,
  options: RestoreOptions,
): Promise<RestoredContext> {
  const workspace = options.workspacePath ?? options.projectPath;
  const changedFiles =
    options.currentFiles ??
    (await gitRestoreInputsAsync(workspace)).changedFiles;
  const lists = await buildRestoreLists(service, {
    projectPath: options.projectPath,
    workspacePath: options.workspacePath,
    query: options.semanticQuery,
    changedFiles,
    recentLimit: options.recentLimit,
  });
  const ctx = buildSessionContext(lists, {
    budgetTokens: restoreBudgetTokens(),
  });
  const related = buildRelatedIndex(service, options);

  if (ctx.items.length === 0) {
    if (related === "")
      return { markdown: "", observationCount: 0, hasMemory: false };
    // Nothing of its own yet, but related projects to point at.
    return {
      markdown: `## Sentinal Memory Context\n\n**Project:** ${options.projectPath}\n\n${related}`,
      observationCount: 0,
      hasMemory: true,
    };
  }

  const markdown = renderRestoreMarkdown({
    projectPath: options.projectPath,
    items: ctx.items,
    stale: await staleCitations(ctx.items, workspace),
    sharedOmitted: lists.sharedOmitted,
    related,
    maxOutputLength: options.maxOutputLength,
  });
  return { markdown, observationCount: ctx.items.length, hasMemory: true };
}

const MAX_RELATED_LINES = 10;

/**
 * `### Related projects` — declared (`.sentinal/related.json`) and undeclared
 * (foreign projects this project's sessions captured memories for). Index
 * only: no related memories are restored. "" when there is nothing to list.
 * Never throws.
 */
function buildRelatedIndex(
  service: MemoryService,
  options: RestoreOptions,
): string {
  try {
    const identity = options.projectPath;
    const related = loadRelatedProjects(options.workspacePath ?? identity);
    const plural = (n: number) => `${n} ${n === 1 ? "memory" : "memories"}`;
    const lines: string[] = [];
    const declared = new Set<string>();
    for (const p of related.projects) {
      declared.add(p.identity);
      if (!p.exists) {
        lines.push(`- ${p.name} — ${p.path} (missing)`);
        continue;
      }
      const rules = p.hasRules ? " (rules)" : "";
      lines.push(
        `- ${p.name} — ${p.path}${rules} — ${plural(service.countByProject(p.identity))}`,
      );
    }
    const undeclared = service
      .foreignProjectsCapturedFrom(identity)
      .filter((f) => !declared.has(f.projectPath));
    for (const f of undeclared)
      lines.push(`- ${f.projectPath} — ${plural(f.count)} (undeclared)`);
    if (lines.length === 0 && related.warnings.length === 0) return "";

    const out = ["### Related projects"];
    const shown = lines.slice(0, MAX_RELATED_LINES);
    out.push(...shown);
    if (lines.length > shown.length)
      out.push(`  … ${lines.length - shown.length} more`);
    if (undeclared.length > 0)
      out.push(
        'Add undeclared projects to `.sentinal/related.json` to search them with `memory_search({scope: "related"})`.',
      );
    for (const w of related.warnings) out.push(`⚠️ ${w}`);
    return out.join("\n");
  } catch {
    return "";
  }
}

// ─── Semantic Query Builder ───────────────────────────────────────────────────

/**
 * Build a semantic query string for memory restore.
 * Active spec task (primary), then git branch words and changed files;
 * falls back to recent files, then the project name.
 * ALWAYS returns a non-empty string (project basename is the minimum).
 */
export function buildSemanticQuery(
  projectPath: string,
  service?: MemoryService,
): string {
  const parts: string[] = [];

  // 1. Active spec task (highest priority)
  try {
    const active = findActivePlan(projectPath);
    if (active?.spec.tasks) {
      const currentTask = active.spec.tasks.find(
        (t) => t.status === "pending" || t.status === "in-progress",
      );
      if (currentTask) {
        parts.push(currentTask.title);
        if (currentTask.description) parts.push(currentTask.description);
      } else {
        // No pending task — use spec title
        parts.push(active.spec.title);
      }
    }
  } catch {
    /* spec detection failed — continue */
  }

  // 2. Git: branch words and changed files (Phase 10)
  const git = gitRestoreInputs(projectPath);
  const branchWords = git.branch.replace(/[/_-]+/g, " ").trim();
  if (branchWords && !["main", "master", "develop"].includes(branchWords)) {
    parts.push(branchWords);
  }
  if (git.changedFiles.length > 0) {
    parts.push(git.changedFiles.slice(0, 20).join(" "));
  }

  // 3. Recent files (fallback when nothing above)
  if (parts.length === 0 && service) {
    try {
      const recent = service.getRecentForProject(projectPath, 5);
      const files = new Set<string>();
      for (const obs of recent) {
        for (const fp of obs.filePaths) files.add(fp);
      }
      if (files.size > 0) {
        parts.push("Recent work on: " + [...files].slice(0, 10).join(", "));
      }
    } catch {
      /* service query failed — continue */
    }
  }

  // 4. Minimum fallback: project basename (NEVER return empty)
  if (parts.length === 0) {
    parts.push(basename(projectPath));
  }

  return parts.join(". ").slice(0, 500);
}
