/**
 * Project assignment from the client (Phase 6, D9/D10): `PUT
 * /v1/projects/{id}/assignment`, caching the association on success, and
 * the namespaces a prompt may offer.
 *
 * The server has no endpoint listing a caller's writable namespaces
 * (Deviation 9), so the list is the union of what the client can know: the
 * admin namespace list (admins only), the `writableNamespaces` of a 409
 * `PROJECT_UNASSIGNED`, the server's `defaultNamespace` and the cached
 * association. The user may type any other name; the server decides.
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
  server: ServerConfig,
  http: KnowledgeHttp,
  known: { unassigned?: string[]; association?: string | null },
): Promise<string[]> {
  const out = new Set<string>();
  try {
    for (const n of await http.adminNamespaces({ retries: 0, force: true })) {
      out.add(n.name);
    }
  } catch {
    /* not an admin (or unreachable): the other sources only */
  }
  if (server.defaultNamespace) out.add(server.defaultNamespace);
  for (const n of known.unassigned ?? []) out.add(n);
  if (known.association) out.add(known.association);
  return [...out].sort();
}
