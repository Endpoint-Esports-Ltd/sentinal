/**
 * Memory MCP Tools
 *
 * Registers persistent memory tools on an MCP server.
 * Implements 3-layer progressive disclosure:
 *   1. memory_search  -> compact index with IDs (~50-100 tokens/result)
 *   2. memory_timeline -> context window around an anchor
 *   3. memory_get     -> full details for filtered IDs
 *   4. memory_save    -> manually persist an observation
 *   5. memory_stats   -> database statistics
 *
 * `registerMemoryTools` is the single entry point — `src/mcp/server.ts` calls
 * it and nothing else. This file keeps the read layers (search / timeline /
 * get); the rest live in siblings, split purely for file length (Task 9 of
 * docs/plans/2026-09-02-audit-medium-remediation.md), following the
 * `src/spec/mcp-tools.ts` precedent:
 *   - ./write-mcp-tools.ts:    memory_save, memory_update, memory_delete
 *   - ./maintain-mcp-tools.ts: memory_maintain
 *   - ./stats-mcp-tools.ts:    memory_stats (+ formatMemoryStats, re-exported
 *                              here so existing imports keep working)
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  withAbort,
  emitProgress,
  type ProgressExtra,
} from "../mcp/tool-runtime.js";
import type { MemoryStore } from "./store.js";
import { MemoryService } from "./service.js";
import { OBSERVATION_TYPES } from "./types.js";
import type { ObservationType } from "./types.js";
import type { SidecarClient } from "../sidecar/client.js";
import {
  resolveProjectIdentity,
  resolveWorkspaceRoot,
} from "../project/identity.js";
import { loadRelatedProjects } from "../project/related.js";
import { searchRelated } from "./related-search.js";
import type { SearchResult } from "./types.js";
import { mcpText } from "../mcp/helpers.js";
import { registerSharedTools } from "./shared.js";
import {
  registerSaveTool,
  registerUpdateDeleteTools,
} from "./write-mcp-tools.js";
import {
  registerMaintainTool,
  type MaintainRemoteDeps,
} from "./maintain-mcp-tools.js";
import { registerStatsTool } from "./stats-mcp-tools.js";

export { formatMemoryStats } from "./stats-mcp-tools.js";

/** The fields `memory_search` renders — the store and sidecar shapes both have them. */
type SearchRow = Pick<
  SearchResult,
  "id" | "title" | "type" | "timestamp" | "estimatedTokens"
> & { author?: string };

/** Deviation 5 of the Phase 6 plan: local rows carry no author. */
const NO_AUTHOR_NOTE =
  "Note: local observations have no author — the `author` filter applies to knowledge-server projects only.";

export interface MemoryToolsDeps {
  client?: SidecarClient | null;
  store?: MemoryStore | null;
  /** Test seam: remote `memory_maintain` (Phase 6). */
  knowledge?: MaintainRemoteDeps;
}

/**
 * Canonicalize a caller-supplied `project` filter — the MCP tool boundary is
 * the ONE place this happens for the read layers.
 *
 * `observations.project_path` is compared with exact equality in THREE
 * independent places (`store-observations.ts` FTS, `vector-store.ts` JS
 * post-filter, and the `search/strategies/hybrid.ts` fan-out), and the sidecar
 * route `/memory/search` passes `body.project` straight through. Normalizing
 * here covers all four with one call and leaves the query layer free to keep
 * accepting arbitrary non-repo keys (`/test/project`, raw tmpdirs) verbatim.
 *
 * `undefined` means "no filter" and MUST stay `undefined`:
 * `resolveProjectIdentity("")` substitutes `process.cwd()`, which would turn an
 * unfiltered search into a silently project-scoped one.
 */
function normalizeProjectFilter(project?: string): string | undefined {
  if (project === undefined || project.trim() === "") return project;
  return resolveProjectIdentity(project);
}

// --- Public API ---

export function registerMemoryTools(
  server: McpServer,
  deps: MemoryToolsDeps | MemoryStore,
): MemoryService | null {
  // Backwards compat: if passed a MemoryStore directly, wrap it
  if ("insertSession" in deps) {
    const store = deps as MemoryStore;
    const service = new MemoryService(store);
    registerSearchTool(server, service, null);
    registerTimelineTool(server, service, null);
    registerGetTool(server, service, null);
    registerSaveTool(server, service, store, null);
    registerUpdateDeleteTools(server, service, null);
    registerStatsTool(server, service, null);
    registerMaintainTool(server, store);
    registerSharedTools(server, { service, client: null });
    return service;
  }

  const { client = null, store = null, knowledge = {} } = deps;
  const service = store ? new MemoryService(store) : null;

  registerSearchTool(server, service, client);
  registerTimelineTool(server, service, client);
  registerGetTool(server, service, client);
  registerSaveTool(server, service, store, client);
  registerUpdateDeleteTools(server, service, client);
  registerStatsTool(server, service, client);
  // Unconditional (M6b): in sidecar mode (store null) the maintain handler
  // opens a scoped direct MemoryStore per call — see ./maintain-mcp-tools.ts
  // for why there is deliberately no sidecar route.
  registerMaintainTool(server, store, knowledge);
  registerSharedTools(server, { client, service });
  return service;
}

// --- Layer 1: Search (compact index) ---

function registerSearchTool(
  server: McpServer,
  service: MemoryService | null,
  client: SidecarClient | null,
): void {
  server.tool(
    "memory_search",
    'Search memory observations. Returns a compact index with IDs and titles. Use memory_get for full details of specific results. `scope`: "project" (default when `project` is given) searches that project; "all" (default without `project`) searches every project; "related" searches `project` (default: the current directory) plus the projects declared in its `.sentinal/related.json`, labelling each row with its project.',
    {
      query: z.string().describe("Search query (semantic + keyword)"),
      project: z.string().optional().describe("Filter by project path"),
      scope: z
        .enum(["project", "related", "all"])
        .optional()
        .describe(
          'project | related (this project + .sentinal/related.json) | all. Default: "project" with `project`, else "all"',
        ),
      type: z
        .enum(OBSERVATION_TYPES)
        .optional()
        .describe("Filter by observation type"),
      limit: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe("Max results (default 20)"),
      author: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Knowledge-server projects: only this author's observations"),
    },
    async (
      { query, project: rawProject, scope, type, limit, author },
      extra,
    ) => {
      const effectiveScope =
        scope ?? (rawProject && rawProject.trim() !== "" ? "project" : "all");
      const progressExtra = extra as ProgressExtra | undefined;
      const max = limit ?? 20;
      const searchOne = (project: string | undefined): Promise<SearchRow[]> =>
        client
          ? client.memorySearch({
              query,
              project,
              type,
              limit: max,
              ...(author ? { author } : {}),
            })
          : Promise.resolve(
              service!.search(query, {
                project,
                type: type as ObservationType | undefined,
                limit: max,
              }),
            );
      // Embedding cold-start can be slow; emit an initial progress ping and
      // honor client cancellation via extra.signal.
      await emitProgress(progressExtra, { progress: 0, message: "searching" });
      let warnings: string[] = [];
      let searchPromise: Promise<Array<SearchRow & { project?: string }>>;
      if (effectiveScope === "related") {
        searchPromise = searchRelated({
          base:
            rawProject && rawProject.trim() !== "" ? rawProject : process.cwd(),
          limit: max,
          search: searchOne,
          identityOf: resolveProjectIdentity,
          workspaceOf: resolveWorkspaceRoot,
          loadRelated: (ws) => loadRelatedProjects(ws),
        }).then((r) => {
          warnings = r.warnings;
          return r.results;
        });
      } else if (effectiveScope === "project") {
        searchPromise = searchOne(
          normalizeProjectFilter(rawProject) ??
            resolveProjectIdentity(process.cwd()),
        );
      } else {
        searchPromise = searchOne(undefined);
      }
      const results = await withAbort(
        (extra as { signal?: AbortSignal } | undefined)?.signal,
        searchPromise,
      );
      await emitProgress(progressExtra, { progress: 1, message: "done" });
      const notes = warnings.map((w) => `⚠️ ${w}`);
      const withAuthor = results.some((r) => typeof r.author === "string");
      if (author && !withAuthor) notes.push(NO_AUTHOR_NOTE);

      if (results.length === 0) {
        return mcpText(
          ["No matching observations found.", ...notes].join("\n"),
        );
      }

      const labelled = effectiveScope === "related";
      const authorHead = withAuthor ? " Author |" : "";
      const authorSep = withAuthor ? "--------|" : "";
      const header = labelled
        ? `| ID | Project | Date | Type | Title |${authorHead} ~Tokens |`
        : `| ID | Date | Type | Title |${authorHead} ~Tokens |`;
      const separator = labelled
        ? `|---:|---------|------|------|-------|${authorSep}--------:|`
        : `|---:|------|------|-------|${authorSep}--------:|`;
      const rows = results.map((r) => {
        const date = new Date(r.timestamp).toISOString().split("T")[0];
        const project = labelled ? ` ${r.project ?? ""} |` : "";
        const by = withAuthor ? ` ${r.author ?? ""} |` : "";
        return `| ${r.id} |${project} ${date} | ${r.type} | ${r.title} |${by} ${r.estimatedTokens} |`;
      });

      const text = [
        `Found ${results.length} observation(s):`,
        "",
        header,
        separator,
        ...rows,
        "",
        "Use `memory_get` with specific IDs to retrieve full details.",
        ...(notes.length > 0 ? ["", ...notes] : []),
      ].join("\n");

      return mcpText(text);
    },
  );
}

// --- Layer 2: Timeline (context around anchor) ---

function registerTimelineTool(
  server: McpServer,
  service: MemoryService | null,
  client: SidecarClient | null,
): void {
  server.tool(
    "memory_timeline",
    "Get chronological context around an observation. Shows observations before and after the anchor point.",
    {
      anchor: z.number().describe("Observation ID to center the timeline on"),
      depth: z
        .number()
        .min(1)
        .max(50)
        .optional()
        .describe("How many observations before/after (default 5)"),
      project: z.string().optional().describe("Filter by project path"),
      author: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Knowledge-server projects: only this author's observations"),
    },
    async ({ anchor, depth, project: rawProject, author }) => {
      const project = normalizeProjectFilter(rawProject);
      const d = depth ?? 5;
      const result = client
        ? await client.memoryTimeline({
            anchor,
            depth: d,
            project,
            ...(author ? { author } : {}),
          })
        : service!.timeline(anchor, d, d, project);

      if (result.entries.length === 0) {
        return mcpText(`Observation #${anchor} not found.`);
      }

      const lines: string[] = [`Timeline around observation #${anchor}:`, ""];
      for (const entry of result.entries) {
        const date = new Date(entry.timestamp).toISOString().split("T")[0];
        const marker = entry.isAnchor ? ">>>" : "   ";
        lines.push(
          `${marker} [${entry.id}] ${date} (${entry.type}) ${entry.title}`,
        );
        if (entry.snippet) {
          lines.push(`       ${entry.snippet.slice(0, 120)}`);
        }
      }

      lines.push(
        "",
        `${result.totalBefore} before, ${result.totalAfter} after.`,
      );
      lines.push(
        "Use `memory_get` with specific IDs to retrieve full details.",
      );

      return mcpText(lines.join("\n"));
    },
  );
}

// --- Layer 3: Get (full details) ---

function registerGetTool(
  server: McpServer,
  service: MemoryService | null,
  client: SidecarClient | null,
): void {
  server.tool(
    "memory_get",
    "Fetch full observation details by IDs. Only call after filtering with memory_search or memory_timeline.",
    {
      ids: z
        .array(z.number())
        .min(1)
        .max(20)
        .describe("Observation IDs to retrieve"),
    },
    async ({ ids }) => {
      const observations = client
        ? await client.memoryGet(ids)
        : service!.getObservations(ids);

      if (observations.length === 0) {
        return mcpText("No observations found for the given IDs.");
      }

      const blocks = observations.map((obs) => {
        const date = new Date(obs.timestamp).toISOString().split("T")[0];
        const lines = [
          `## Observation #${obs.id}`,
          "",
          `- **Type:** ${obs.type}`,
          `- **Date:** ${date}`,
          `- **Project:** ${obs.projectPath}`,
        ];

        if (obs.tags.length > 0) {
          lines.push(`- **Tags:** ${obs.tags.join(", ")}`);
        }
        if (obs.filePaths.length > 0) {
          lines.push(`- **Files:** ${obs.filePaths.join(", ")}`);
        }

        lines.push("", `### ${obs.title}`, "", obs.content);

        return lines.join("\n");
      });

      return mcpText(blocks.join("\n\n---\n\n"));
    },
  );
}
