/**
 * Remote `memory_maintain` (Phase 6, carry-over): decay / prune / stats of
 * the projects routed to a knowledge server go through
 * `POST /v1/projects/{pid}/admin/maintain`.
 *
 * Runs in the MCP process, not the sidecar: `db` is the scoped direct store
 * `memory_maintain` opens per call, whose `knowledge_sync_state` names the
 * routed projects (it exists in production, where the tool's `store` is
 * null). Clients are built from the user's config — no sidecar. One line per
 * routed project; never throws.
 *
 * Refusals (403/404) say `requires knowledge:admin on <route>`; `stats` then
 * falls back to the read-scope `/stats` the project's readers may call.
 */
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import type { MaintainRequest } from "../protocol/index.js";
import {
  configHome,
  loadClientConfig,
  type Env,
  type ServerConfig,
} from "./config.js";
import { KnowledgeHttp, KnowledgeHttpError } from "./http.js";
import type { HttpDeps } from "./http-transport.js";
import { bearerFor } from "./token.js";

export interface RemoteMaintainDeps {
  db: Database;
  env: Env;
  action: MaintainRequest["action"];
  threshold?: number;
  dryRun?: boolean;
  fetch?: HttpDeps["fetch"];
  sleep?: HttpDeps["sleep"];
  readFile?: (path: string) => string | null;
  homedir?: () => string;
  now?: () => number;
}

const CALL = { timeoutMs: 10_000, retries: 0 };

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

function routed(
  db: Database,
): Array<{ route: string; projectId: string; projectKey: string }> {
  try {
    return (
      db
        .prepare(
          `SELECT route, project_id AS projectId, MIN(project_path) AS projectKey
             FROM knowledge_sync_state GROUP BY route, project_id
             ORDER BY route, projectKey`,
        )
        .all() as Array<{
        route: string;
        projectId: string;
        projectKey: string;
      }>
    ).filter((r) => r.projectId);
  } catch {
    return [];
  }
}

function describe(
  action: MaintainRequest["action"],
  dryRun: boolean,
  r: {
    affected?: number;
    stats?: { total: number; byType: Record<string, number> };
  },
): string {
  if (action === "stats") {
    const types = Object.entries(r.stats?.byType ?? {})
      .map(([t, n]) => `${t} ${n}`)
      .join(", ");
    return `total ${r.stats?.total ?? 0}${types ? ` (${types})` : ""}`;
  }
  const n = r.affected ?? 0;
  if (action === "decay") {
    return `${dryRun ? "[DRY RUN] " : ""}decay: ${n} row(s)`;
  }
  return dryRun ? `would prune ${n} row(s)` : `pruned ${n} row(s)`;
}

async function one(
  server: ServerConfig,
  http: KnowledgeHttp,
  projectId: string,
  d: RemoteMaintainDeps,
): Promise<string> {
  const dryRun = d.dryRun ?? false;
  try {
    const r = await http.maintain(
      projectId,
      {
        action: d.action,
        ...(d.threshold !== undefined ? { threshold: d.threshold } : {}),
        ...(dryRun ? { dryRun } : {}),
      },
      CALL,
    );
    return describe(d.action, dryRun, r);
  } catch (e) {
    const err =
      e instanceof KnowledgeHttpError
        ? e
        : new KnowledgeHttpError("NETWORK", 0, String(e));
    if (err.transient) return `unreachable (${err.code})`;
    if (err.status !== 403 && err.status !== 404)
      return `refused (${err.code})`;
    const admin = `requires knowledge:admin on ${server.name}`;
    if (d.action !== "stats") return admin;
    try {
      const s = await http.stats(projectId, CALL);
      return `${describe("stats", false, { stats: s })} — maintenance ${admin}`;
    } catch {
      return admin;
    }
  }
}

/** One result line per routed project (empty when none is routed). */
export async function remoteMaintain(d: RemoteMaintainDeps): Promise<string[]> {
  const projects = routed(d.db);
  if (projects.length === 0) return [];
  const homedir = d.homedir ?? osHomedir;
  const readFile = d.readFile ?? defaultReadFile;
  const config = loadClientConfig({ env: d.env, readFile, homedir });
  const home = configHome(d.env, homedir);
  const lines: string[] = [];
  for (const p of projects) {
    const label = `- ${p.route} ${p.projectKey}`;
    const server = config.servers.find((s) => s.name === p.route);
    if (!server) {
      lines.push(
        `${label}: not configured here — server-side maintenance requires knowledge:admin on that server`,
      );
      continue;
    }
    const http = new KnowledgeHttp(
      { name: server.name, url: server.url },
      () =>
        bearerFor(server, {
          env: d.env,
          readFile,
          home,
          now: d.now ?? Date.now,
        }).token,
      { fetch: d.fetch, sleep: d.sleep },
    );
    lines.push(`${label}: ${await one(server, http, p.projectId, d)}`);
  }
  return lines;
}
