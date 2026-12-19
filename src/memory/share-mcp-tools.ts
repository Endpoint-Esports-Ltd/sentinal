/**
 * `memory_share` MCP tool — split from `shared.ts` for length (Phase 6);
 * `shared.ts` re-exports `registerSharedTools`.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { MemoryService } from "./service.js";
import type { SidecarClient } from "../sidecar/client.js";
import type { ObservationType } from "./types.js";
import { addSharedObservation, SHAREABLE_TYPES } from "./shared.js";

export interface SharedToolsDeps {
  client?: SidecarClient | null;
  service?: MemoryService | null;
}

export function registerSharedTools(
  server: McpServer,
  deps: SharedToolsDeps,
): void {
  const { client = null, service = null } = deps;

  server.tool(
    "memory_share",
    "Promote existing observations to shared project memory (.sentinal/project-memory.json). Only decision, discovery, and pattern types are allowed. On a knowledge-server project the observation is also shared there (a private one is first promoted to team — author only).",
    {
      ids: z
        .array(z.number())
        .min(1)
        .max(20)
        .describe("Observation IDs to promote"),
      project: z.string().describe("Project root path"),
    },
    async ({ ids, project }) => {
      const observations = client
        ? await client.memoryGet(ids)
        : (service?.getObservations(ids) ?? []);

      if (observations.length === 0) {
        return {
          content: [
            { type: "text", text: "No observations found for the given IDs." },
          ],
        };
      }

      let shared = 0;
      let rejected = 0;
      const server: string[] = [];
      for (const obs of observations) {
        if (!SHAREABLE_TYPES.has(obs.type)) {
          rejected++;
          continue;
        }
        // Phase 6: a knowledge-server handle is shared (promoted) there too.
        // Local ids answer `local`; an old sidecar has no route (ignored).
        const r = client
          ? await client.memoryShare(obs.id, true).catch(() => null)
          : null;
        if (r && r.status !== "local") {
          server.push(
            `#${obs.id} server: ${r.status}${r.message ? ` (${r.message})` : ""}`,
          );
        }
        addSharedObservation(project, {
          type: obs.type as ObservationType,
          title: obs.title,
          content: obs.content,
          tags: obs.tags ?? [],
          filePaths: obs.filePaths ?? [],
          createdAt: new Date(obs.timestamp).toISOString().split("T")[0],
          author: obs.metadata?.author as string | undefined,
        });
        shared++;
      }

      const parts = [
        `Promoted ${shared} observation(s) to shared project memory.`,
      ];
      if (rejected > 0)
        parts.push(
          `Rejected ${rejected} (only decision/discovery/pattern types allowed).`,
        );
      const text = [parts.join(" "), ...server].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );
}
