/**
 * Project assignment from the client (Phase 6, D9/D10): `PUT
 * /v1/projects/{id}/assignment`, caching the association on success, and
 * the namespaces a prompt may offer.
 *
 * A prompt offers what the server lists as writable for the caller and
 * project (`GET /v1/namespaces?access=write&project=`). The user may type
 * any other name (e.g. a new namespace a wildcard writer may create); the
 * server decides.
 */
import type { AssociationCache } from "./associations.js";
import type { ServerConfig } from "./config.js";
import { KnowledgeHttpError, type KnowledgeHttp } from "./http.js";

export type AssignResult =
  | { ok: true; status: "assigned" | "unchanged"; namespace: string }
  | { ok: false; message: string };

export interface AssignArgs {
  server: ServerConfig;
  http: KnowledgeHttp;
  associations: AssociationCache;
  projectId: string;
  displayName: string | null;
  namespace: string;
}

export async function assignProject(a: AssignArgs): Promise<AssignResult> {
  try {
    const r = await a.http.assign(
      a.projectId,
      {
        namespace: a.namespace,
        ...(a.displayName ? { displayName: a.displayName } : {}),
      },
      { force: true },
    );
    a.associations.set(a.projectId, {
      server: a.server.name,
      namespace: r.namespace,
    });
    return { ok: true, status: r.status, namespace: r.namespace };
  } catch (e) {
    return { ok: false, message: assignError(a, e) };
  }
}

function assignError(a: AssignArgs, e: unknown): string {
  const where = `${a.server.name}/${a.namespace}`;
  if (!(e instanceof KnowledgeHttpError)) {
    return `${a.server.name}: ${e instanceof Error ? e.message : String(e)}`;
  }
  switch (e.code) {
    case "PROJECT_ALREADY_ASSIGNED":
      return `the project is already assigned to another namespace on ${a.server.name}`;
    case "PROJECT_UNASSIGNED":
      return `${where} is not allowed for this project${e.writableNamespaces?.length ? ` (allowed: ${e.writableNamespaces.join(", ")})` : ""}`;
    case "FORBIDDEN":
      return `you cannot write to ${where}`;
    case "UNAUTHORIZED":
      return `${a.server.name}: not authenticated (sentinal knowledge login)`;
    default:
      if (e.status === 404)
        return `${where}: project or namespace not found or not writable`;
      return e.message;
  }
}

export async function writableNamespaces(
  http: KnowledgeHttp,
  projectId: string,
): Promise<string[]> {
  try {
    return await http.namespaces(
      { access: "write", project: projectId },
      { retries: 0, force: true },
    );
  } catch {
    return []; // unreachable or refused: the prompt keeps free entry
  }
}
