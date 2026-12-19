/**
 * D10 resolution: which knowledge server and namespace serve a project.
 *
 *   1. a cached association (`AssociationCache`, TTL);
 *   2. discovery — `POST /v1/locate` on the candidates (servers whose `match`
 *      covers the project first, then the rest; a `discover: false` server is
 *      asked only when it matches). Exactly one hit is associated;
 *   3. the only matching server, or the only configured server, relying on
 *      the server's auto-assignment (D9) and `defaultNamespace`;
 *   4. otherwise unresolved — hooks and agents stay local-only for the
 *      project and one notification is raised (Phase 6's CLI asks the user).
 *
 * Portable id: `SENTINAL_PROJECT_ID` is process-wide but the sidecar serves
 * many projects, so it applies ONLY to the launch project; every other
 * project resolves with an env that lacks just that variable (the trust
 * settings stay). A `pidl_` (path) id never leaves the machine.
 *
 * Project-local `.sentinal/knowledge.json` may only name a server, honoured
 * only when that server's `match` covers the project; a forbidden key there
 * keeps the project local (hard error).
 *
 * Memoized per process: routed/local for good, unresolved for 5 min, and an
 * unresolved result caused by an unreachable server not at all.
 */
import type { PortableProjectId } from "../../project/portable-id.js";
import type { AssociationCache } from "./associations.js";
import {
  readProjectSelection,
  serverCoversProject,
  type ClientConfig,
  type Env,
  type FileReader,
  type ServerConfig,
} from "./config.js";
import type { KnowledgeHttp } from "./http.js";

export type Resolution =
  | {
      kind: "routed";
      server: ServerConfig;
      namespace: string | null;
      projectId: string;
      displayName: string | null;
      viaAutoAssign: boolean;
      /** How it resolved (Phase 6: `servers`, `project id`). */
      via: ResolutionVia;
    }
  | {
      kind: "unresolved";
      projectId: string;
      displayName: string | null;
      candidates: string[];
      /** Locate hits: server name → namespace (Phase 6 prompts). */
      hits: Record<string, string>;
    };

export type ResolutionVia =
  "cache" | "locate" | "match" | "default" | "project-file";

export interface Notice {
  source: string;
  projectPath: string;
  title: string;
  message: string;
}

export interface ResolverDeps {
  config: ClientConfig;
  http: (server: ServerConfig) => KnowledgeHttp;
  portableId: (projectKey: string, env: Env) => PortableProjectId;
  env: Env;
  /** Canonical key of the project the process was launched in. */
  launchProject: string | null;
  readFile: FileReader;
  associations: AssociationCache;
  notify: (n: Notice) => void;
  now?: () => number;
}

export interface Resolver {
  resolveProject(
    projectKey: string,
    opts?: { interactive?: boolean },
  ): Promise<Resolution | null>;
  /** A write answered 409 PROJECT_UNASSIGNED: local-only for this process. */
  markUnassigned(projectKey: string, writableNamespaces: string[]): void;
  /** The namespaces the last PROJECT_UNASSIGNED answer named (Phase 6). */
  writableFor(projectKey: string): string[];
  /** A write for the project answered PROJECT_UNASSIGNED in this process. */
  isUnassigned(projectKey: string): boolean;
  /** The memoized resolution, without I/O (`undefined`: not memoized). */
  peek(projectKey: string): Resolution | null | undefined;
  forget(projectKey?: string): void;
}

const UNRESOLVED_MEMO_MS = 5 * 60 * 1000;
const LOCATE_TIMEOUT_MS = 3000;

interface Memo {
  value: Resolution | null;
  until: number;
}

export function createResolver(deps: ResolverDeps): Resolver {
  const now = deps.now ?? Date.now;
  const memo = new Map<string, Memo>();
  const notified = new Set<string>();
  const writable = new Map<string, string[]>();
  const servers = deps.config.servers;

  const notifyOnce = (n: Notice, interactive: boolean) => {
    const key = `${n.source}\0${n.projectPath}`;
    if (interactive || notified.has(key)) return;
    notified.add(key);
    try {
      deps.notify(n);
    } catch {
      /* a notification must never break resolution */
    }
  };

  const idFor = (projectKey: string): PortableProjectId => {
    const env = { ...deps.env };
    if (projectKey !== deps.launchProject) delete env.SENTINAL_PROJECT_ID;
    return deps.portableId(projectKey, env);
  };

  async function resolve(
    projectKey: string,
    interactive: boolean,
  ): Promise<{ value: Resolution | null; memoMs: number }> {
    const forever = Number.POSITIVE_INFINITY;
    if (servers.length === 0) return { value: null, memoMs: forever };
    const pid = idFor(projectKey);
    if (!pid.portable) {
      notifyOnce(
        {
          source: "knowledge-local-id",
          projectPath: projectKey,
          title: "Knowledge server: project kept local",
          message: `${projectKey} has no git remote or root commit, so it has no portable project id; its memory stays local.`,
        },
        interactive,
      );
      return { value: null, memoMs: forever };
    }
    const project = { projectId: pid.id, displayName: pid.displayName };

    let candidates = servers;
    let selected = false;
    const sel = readProjectSelection(projectKey, deps.readFile);
    if (sel.error) {
      notifyOnce(
        {
          source: "knowledge-config",
          projectPath: projectKey,
          title: "Knowledge server: invalid project config",
          message: `${sel.error}. The project's memory stays local.`,
        },
        interactive,
      );
      return { value: null, memoMs: forever };
    }
    if (sel.server) {
      const chosen = servers.find((s) => s.name === sel.server);
      if (chosen && serverCoversProject(chosen, project)) {
        candidates = [chosen];
        selected = true;
      } else {
        notifyOnce(
          {
            source: "knowledge-config",
            projectPath: projectKey,
            title: "Knowledge server: project selection ignored",
            message: `.sentinal/knowledge.json selects "${sel.server}", which ${chosen ? "does not match this repository in your knowledge.json" : "is not one of your configured servers"}; ignored.`,
          },
          interactive,
        );
      }
    }

    const routed = (
      server: ServerConfig,
      namespace: string | null,
      viaAutoAssign: boolean,
      via: ResolutionVia,
    ): Resolution => ({
      kind: "routed",
      server,
      namespace,
      viaAutoAssign,
      via,
      ...project,
    });

    const cached = deps.associations.get(pid.id);
    const cachedServer = cached
      ? candidates.find((s) => s.name === cached.server)
      : undefined;
    if (cached && cachedServer) {
      return {
        value: routed(cachedServer, cached.namespace, false, "cache"),
        memoMs: forever,
      };
    }

    const covering = candidates.filter((s) => serverCoversProject(s, project));
    const order = [
      ...covering,
      ...candidates.filter((s) => !covering.includes(s) && s.discover),
    ];
    const hits: Array<{ server: ServerConfig; namespace: string }> = [];
    let unreachable = false;
    for (const s of order) {
      try {
        const r = await deps.http(s).locate([pid.id], {
          force: true,
          retries: 0,
          timeoutMs: LOCATE_TIMEOUT_MS,
        });
        const hit = r.results[pid.id];
        if (hit && "namespace" in hit) {
          hits.push({ server: s, namespace: hit.namespace });
        }
      } catch {
        unreachable = true;
      }
    }
    if (hits.length === 1) {
      const h = hits[0]!;
      deps.associations.set(pid.id, {
        server: h.server.name,
        namespace: h.namespace,
      });
      return {
        value: routed(h.server, h.namespace, false, "locate"),
        memoMs: forever,
      };
    }
    if (hits.length === 0) {
      const only =
        covering.length === 1
          ? covering[0]
          : candidates.length === 1
            ? candidates[0]
            : undefined;
      if (only) {
        const via: ResolutionVia = selected
          ? "project-file"
          : covering.length === 1
            ? "match"
            : "default";
        return {
          value: routed(only, only.defaultNamespace ?? null, true, via),
          memoMs: forever,
        };
      }
    }
    const names = (
      hits.length > 1
        ? hits.map((h) => h.server)
        : covering.length > 1
          ? covering
          : candidates
    ).map((s) => s.name);
    const value: Resolution = {
      kind: "unresolved",
      candidates: names,
      hits: Object.fromEntries(hits.map((h) => [h.server.name, h.namespace])),
      ...project,
    };
    if (unreachable && hits.length === 0) return { value, memoMs: 0 };
    notifyOnce(
      {
        source: "knowledge-unresolved",
        projectPath: projectKey,
        title: "Knowledge server: project not resolved",
        message: `${projectKey} could be served by ${names.join(", ")}; its memory stays local until you choose (sentinal knowledge assign).`,
      },
      interactive,
    );
    return { value, memoMs: UNRESOLVED_MEMO_MS };
  }

  return {
    async resolveProject(projectKey, opts = {}) {
      const hit = memo.get(projectKey);
      if (hit && now() < hit.until) return hit.value;
      const { value, memoMs } = await resolve(
        projectKey,
        opts.interactive === true,
      );
      if (memoMs > 0) memo.set(projectKey, { value, until: now() + memoMs });
      else memo.delete(projectKey);
      return value;
    },
    writableFor(projectKey) {
      return writable.get(projectKey) ?? [];
    },
    isUnassigned(projectKey) {
      return writable.has(projectKey);
    },
    peek(projectKey) {
      const hit = memo.get(projectKey);
      return hit && now() < hit.until ? hit.value : undefined;
    },
    markUnassigned(projectKey, writableNamespaces) {
      writable.set(projectKey, [...writableNamespaces]);
      memo.set(projectKey, { value: null, until: Number.POSITIVE_INFINITY });
      notifyOnce(
        {
          source: "knowledge-unassigned",
          projectPath: projectKey,
          title: "Knowledge server: project not assigned",
          message: `The server has no namespace for ${projectKey}${writableNamespaces.length ? ` (you can write to: ${writableNamespaces.join(", ")})` : ""}. Its writes stay in the outbox until it is assigned (sentinal knowledge assign).`,
        },
        false,
      );
    },
    forget(projectKey) {
      if (projectKey === undefined) memo.clear();
      else memo.delete(projectKey);
    },
  };
}
