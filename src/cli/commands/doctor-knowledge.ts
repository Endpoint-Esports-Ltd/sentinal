/**
 * `sentinal doctor` knowledge + embedder checks (Phase 6, Task 12).
 *
 * - No knowledge server configured → one "local mode" line.
 * - Per server: `/v1/meta` reachability and protocol (another protocol is a
 *   PROBLEM → exit 1), the server's embedding model vs the local one (a
 *   warning: server results still work, local fallback vectors differ),
 *   auth (`locate` 401/403 is a problem), and the current project's route.
 * - The project id (non-portable / fork-ambiguous → warning), outbox depth
 *   and dead letters (they live only in this machine's DB → warning).
 * - Embedder (Phase 10 carry-over): transformers v3 missing → warning;
 *   vector coverage / re-embed progress when the memory DB exists.
 *
 * An unreachable server is a warning (offline is normal); a missing memory
 * DB is never created: the client then runs on an in-memory store.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { MemoryStore } from "../../memory/store.js";
import {
  CURRENT_VECTOR_MODEL,
  formatCoverage,
  vectorCoverage,
} from "../../memory/reembed-status.js";
import { getDbPath } from "../../memory/db-path.js";
import { PROTOCOL_VERSION } from "../../knowledge/protocol/meta.js";
import { loadClientConfig } from "../../knowledge/client/config.js";
import { KnowledgeHttpError } from "../../knowledge/client/http.js";
import { portableProjectId } from "../../project/portable-id.js";
import { describeResolution } from "./knowledge/servers.js";
import {
  defaultReadFile,
  openKnowledge,
  type CliDeps,
} from "./knowledge/context.js";

export interface KnowledgeDoctorDeps {
  cli: CliDeps;
  /** `nativeDepsStatus({includeV3: true})` in production. */
  embedder: () => Promise<{ transformersV3?: boolean }>;
}

export interface KnowledgeDoctorResult {
  lines: string[];
  problems: string[];
}

const PROBE_ID = `pid1_${"0".repeat(64)}`;
const CALL = { timeoutMs: 3000, retries: 0, force: true };
const code = (e: unknown) =>
  e instanceof KnowledgeHttpError ? e.code : "NETWORK";

/** A 401/403 is a problem (exit 1); true when `c` was one. */
function authProblem(name: string, c: string, problems: string[]): boolean {
  if (c !== "UNAUTHORIZED" && c !== "FORBIDDEN") return false;
  problems.push(
    `knowledge server ${name}: ${c === "UNAUTHORIZED" ? "unauthorized" : "forbidden"} — check its token (or run sentinal knowledge login)`,
  );
  return true;
}

async function embedderLines(
  d: KnowledgeDoctorDeps,
  dbPath: string,
  dbExists: boolean,
): Promise<string[]> {
  const lines: string[] = [];
  const status = await d.embedder().catch(() => ({ transformersV3: false }));
  if (status.transformersV3 === false) {
    lines.push(
      "! Embedder: @huggingface/transformers v3 is not installed — vector search falls back to FTS only (run: sentinal memory setup)",
    );
  }
  if (dbExists) {
    let store: MemoryStore | null = null;
    try {
      store = new MemoryStore(dbPath);
      const c = vectorCoverage(store);
      if (c) lines.push(...formatCoverage(c));
    } catch {
      /* unreadable DB: reported elsewhere */
    } finally {
      store?.close();
    }
  }
  return lines;
}

export async function knowledgeDoctorLines(
  d: KnowledgeDoctorDeps,
): Promise<KnowledgeDoctorResult> {
  const lines: string[] = [];
  const problems: string[] = [];
  const dbPath = d.cli.dbPath ?? getDbPath();
  const dbExists = existsSync(dbPath);
  const config = loadClientConfig({
    env: d.cli.env,
    readFile: d.cli.readFile ?? defaultReadFile,
    homedir: d.cli.homedir ?? homedir,
  });
  if (config.servers.length === 0) {
    lines.push("Knowledge: local mode (no server configured)");
  } else {
    const ctx = await openKnowledge({
      ...d.cli,
      dbPath: dbExists ? dbPath : ":memory:",
    });
    try {
      for (const w of ctx.warnings) lines.push(`! knowledge: ${w}`);
      lines.push("Knowledge:");
      const pid = (d.cli.portableId ?? portableProjectId)(
        ctx.projectKey,
        d.cli.env,
      );
      for (const s of config.servers) {
        const h = ctx.op!.server(s.name)!;
        try {
          const m = await h.http.meta(CALL);
          if (m.protocol !== PROTOCOL_VERSION) {
            problems.push(
              `knowledge server ${s.name} speaks protocol ${m.protocol}; this client speaks ${PROTOCOL_VERSION} — upgrade sentinal`,
            );
          }
          lines.push(
            `  ${s.name} ${s.url}: reachable (protocol ${m.protocol}, server ${m.serverVersion})`,
          );
          if (m.embeddingModel.modelKey !== CURRENT_VECTOR_MODEL) {
            lines.push(
              `  ! ${s.name} embeds with ${m.embeddingModel.modelKey}, this machine with ${CURRENT_VECTOR_MODEL} — server results are unaffected; local fallback vectors differ`,
            );
          }
        } catch (e) {
          if (authProblem(s.name, code(e), problems)) {
            lines.push(`  ${s.name} ${s.url}: reachable, auth refused`);
          } else {
            lines.push(
              `  ! ${s.name} ${s.url}: unreachable (${code(e)}) — writes queue locally`,
            );
          }
          continue;
        }
        try {
          // A path id never leaves the machine: probe auth with a dummy id.
          await h.http.locate([pid.portable ? pid.id : PROBE_ID], CALL);
          lines.push("    auth: ok");
        } catch (e) {
          const c = code(e);
          if (!authProblem(s.name, c, problems)) {
            lines.push(`    ! auth: unknown (${c})`);
          }
        }
      }
      if (!pid.portable) {
        lines.push(
          "  ! this project has no portable project id (no git remote or root commit) — its memory stays local",
        );
      } else if (pid.forkAmbiguous) {
        lines.push(
          "  ! this project's id is shared by its forks — pin one with .sentinal/project-id if they must stay apart",
        );
      }
      lines.push(`  route: ${await describeResolution(ctx)}`);
      const queued = ctx.op!.outbox.all().length;
      const dead = ctx.client.deadLetters()?.count() ?? 0;
      lines.push(`  outbox: ${queued} queued, ${dead} dead letter(s)`);
      if (queued > 0) {
        lines.push(
          "  ! queued writes exist only in this machine's memory DB until sent — run sentinal knowledge flush",
        );
      }
      if (dead > 0) {
        lines.push(
          "  ! dead letters are never sent or deleted automatically — run sentinal knowledge dead-letters",
        );
      }
    } finally {
      await ctx.close();
    }
  }
  lines.push(...(await embedderLines(d, dbPath, dbExists)));
  return { lines, problems };
}
