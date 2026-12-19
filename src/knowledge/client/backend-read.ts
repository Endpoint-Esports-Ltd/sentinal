/**
 * Remote knowledge backend, read side (Phase 5, Task 7).
 *
 * - search: network first (300 ms), hits cached and returned as handles;
 *   the project's queued creates that match are merged in once (by uid).
 *   Offline: the local FTS of the project's own rows plus a keyword search
 *   of the cached remote rows, de-duplicated by uid.
 * - context: a cached body for the same inputs is returned at once and
 *   revalidated in the background with `If-None-Match` (SWR); without a
 *   cache the network gets 2 s; otherwise the local restore. Every `#<id> [`
 *   line of the server's text is rewritten to its handle, so a bare id
 *   taken from the context never names a local row.
 * - timeline / stats: remote for handles / routed projects.
 */
import { restoreContext, type RestoredContext } from "../../memory/restore.js";
import { gitRestoreInputsAsync } from "../../memory/restore-git.js";
import type {
  ObservationType,
  SearchResult,
  TimelineResult,
} from "../../memory/types.js";
import type {
  ContextResponse,
  ObservationIndex,
  SessionContextRequest,
  StatsResponse,
} from "../protocol/index.js";
import type { Core, RouteCtx } from "./backend.js";
import { contextKey, type CachedRow } from "./cache.js";
import { recordRemoteUse, withSharedMemory } from "./backend-team.js";
import { isHandle } from "./handles.js";
import type { OutboxRow } from "./outbox.js";

export type RoutedSearchResult = SearchResult & {
  remoteId?: number | null;
  author?: string;
  visibility?: string;
  remote?: true;
  pending?: true;
};

export interface SearchOptions {
  type?: ObservationType;
  limit?: number;
  /** Server-side author filter (Phase 6). */
  author?: string;
  /** Mark the hits used on the server, in the background (`POST …/usage`). */
  recordUse?: boolean;
}

const SEARCH_TIMEOUT_MS = 300;
const CONTEXT_TIMEOUT_MS = 2000;
const tokens = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

function matches(row: OutboxRow, q: string[]): boolean {
  const text =
    `${String(row.payload.title ?? "")} ${String(row.payload.content ?? "")}`.toLowerCase();
  return q.length > 0 && q.every((t) => text.includes(t));
}

function pendingHits(
  core: Core,
  r: RouteCtx,
  query: string,
  type?: ObservationType,
): Array<RoutedSearchResult & { uid: string }> {
  const q = tokens(query);
  return core.outbox
    .pendingCreates(r.route, r.projectId)
    .filter((row) => row.uid && matches(row, q))
    .filter((row) => !type || row.payload.type === type)
    .map((row) => {
      const title = String(row.payload.title ?? "");
      return {
        id: core.handles.forPending(
          r.scope,
          r.route,
          r.projectId,
          row.uid!,
          row.localId,
        ),
        uid: row.uid!,
        remoteId: null,
        title,
        type: row.payload.type as ObservationType,
        timestamp: Number(row.payload.timestamp ?? 0),
        score: 0,
        estimatedTokens: Math.ceil(
          (title.length + String(row.payload.content ?? "").length) / 4,
        ),
        snippet: String(row.payload.content ?? "").slice(0, 200),
        tags: [],
        filePaths: [],
        pending: true,
      };
    });
}

function hitOf(
  core: Core,
  r: RouteCtx,
  x: ObservationIndex | CachedRow,
): RoutedSearchResult {
  return {
    id: core.handles.forRemote(r.scope, r.route, r.projectId, x.id, x.uid),
    remoteId: x.id,
    title: x.title,
    type: x.type as ObservationType,
    timestamp: x.timestamp,
    score: "score" in x ? (x.score ?? 0) : 0,
    estimatedTokens: Math.ceil(x.title.length / 4),
    snippet: "content" in x && x.content ? x.content.slice(0, 200) : x.title,
    tags: [],
    filePaths: x.filePaths,
    author: x.author ?? undefined,
    visibility: x.visibility ?? undefined,
    remote: true,
  };
}

function uidsOf(core: Core, ids: number[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = core.db
    .prepare(
      `SELECT uid FROM observations WHERE uid IS NOT NULL AND id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(...ids) as Array<{ uid: string }>;
  return new Set(rows.map((x) => x.uid));
}

export async function searchRemote(
  core: Core,
  r: RouteCtx,
  query: string,
  opts: SearchOptions = {},
): Promise<RoutedSearchResult[]> {
  const limit = opts.limit ?? 20;
  if (query.trim() !== "") {
    try {
      const res = await r.http.search(
        r.projectId,
        {
          query: query.slice(0, 2000),
          limit: Math.min(50, Math.max(1, limit)),
          ...(opts.type ? { types: [opts.type] } : {}),
          ...(opts.author ? { author: opts.author.slice(0, 500) } : {}),
        },
        { timeoutMs: SEARCH_TIMEOUT_MS, retries: 0 },
      );
      core.cache.putRows(r.scope, r.projectId, res.results);
      if (opts.recordUse) {
        recordRemoteUse(
          core,
          r,
          res.results.slice(0, limit).map((x) => x.id),
        );
      }
      const seen = new Set(res.results.map((x) => x.uid));
      const pending = opts.author
        ? []
        : pendingHits(core, r, query, opts.type).filter(
            (p) => !seen.has(p.uid),
          );
      const hits = res.results.map((x) => hitOf(core, r, x));
      return [...pending.map(({ uid: _u, ...p }) => p), ...hits].slice(
        0,
        limit,
      );
    } catch {
      /* offline: below */
    }
  }
  const local = await core.service.search(query, {
    project: r.projectKey,
    type: opts.type,
    limit,
  });
  const own = uidsOf(
    core,
    local.map((x) => x.id),
  );
  const cached = core.cache
    .keywordSearch(r.scope, r.projectId, query, limit)
    .filter((c) => !(c.uid && own.has(c.uid)))
    .filter((c) => !opts.type || c.type === opts.type)
    .map((c) => hitOf(core, r, c));
  return [...local, ...cached].slice(0, limit);
}

export interface ContextInput {
  workspace: string;
  semanticQuery?: string;
}

async function contextRequest(
  input: ContextInput,
): Promise<Partial<SessionContextRequest>> {
  let git = { branch: "", changedFiles: [] as string[] };
  try {
    git = await gitRestoreInputsAsync(input.workspace);
  } catch {
    /* not a repo */
  }
  return {
    ...(input.semanticQuery
      ? { query: input.semanticQuery.slice(0, 2000) }
      : {}),
    ...(git.branch ? { branch: git.branch.slice(0, 500) } : {}),
    changedFiles: git.changedFiles.slice(0, 200),
  };
}

function render(
  core: Core,
  r: RouteCtx,
  body: ContextResponse,
  workspace: string,
): Pick<RestoredContext, "markdown" | "hasMemory"> {
  core.cache.putRows(r.scope, r.projectId, body.items);
  recordRemoteUse(
    core,
    r,
    body.items.map((i) => i.id),
  );
  const uidOf = new Map(body.items.map((i) => [i.id, i.uid]));
  const text = body.text
    .split("\n")
    .map((line) =>
      line.replace(/^#(\d+) \[/, (_m, n: string) => {
        const rid = Number(n);
        const h = core.handles.forRemote(
          r.scope,
          r.route,
          r.projectId,
          rid,
          uidOf.get(rid),
        );
        return `#${h} [`;
      }),
    )
    .join("\n")
    .trim();
  const pending = core.outbox
    .pendingCreates(r.route, r.projectId)
    .map((p) => `- [${String(p.payload.type)}] ${String(p.payload.title)}`);
  if (text === "" && pending.length === 0) {
    const shared = withSharedMemory("", workspace);
    return { markdown: shared, hasMemory: shared !== "" };
  }
  const parts = [
    "## Sentinal Memory Context",
    "",
    `**Project:** ${r.projectKey}`,
  ];
  if (text) parts.push("", text);
  if (pending.length) {
    parts.push(
      "",
      "Pending (not yet synced to the knowledge server):",
      ...pending,
    );
  }
  return {
    markdown: withSharedMemory(parts.join("\n"), workspace),
    hasMemory: true,
  };
}

export async function contextRemote(
  core: Core,
  r: RouteCtx,
  input: ContextInput,
): Promise<Pick<RestoredContext, "markdown" | "hasMemory">> {
  const req = await contextRequest(input);
  const key = contextKey(r.scope, r.projectId, req);
  const cached = core.cache.getContext(key);
  if (cached) {
    core.track(
      r.http
        .sessionContext(r.projectId, req, cached.etag, { retries: 0 })
        .then((res) => {
          if (res.status === 200) {
            core.cache.putContext(
              key,
              r.scope,
              r.projectId,
              res.etag,
              res.body,
            );
          }
        })
        .catch(() => {}),
    );
    return render(core, r, cached.body as ContextResponse, input.workspace);
  }
  try {
    const res = await r.http.sessionContext(r.projectId, req, null, {
      timeoutMs: CONTEXT_TIMEOUT_MS,
      retries: 0,
    });
    if (res.status === 200) {
      core.cache.putContext(key, r.scope, r.projectId, res.etag, res.body);
      return render(core, r, res.body, input.workspace);
    }
  } catch {
    /* offline: local restore */
  }
  const local = await restoreContext(core.service, {
    projectPath: r.projectKey,
    workspacePath: input.workspace,
    semanticQuery: input.semanticQuery,
  });
  return { markdown: local.markdown, hasMemory: local.hasMemory };
}

/** Timeline around a handle; `null` when `anchor` is not a handle. */
export async function timelineRemote(
  core: Core,
  anchor: number,
  depth: number,
  opts: { author?: string } = {},
): Promise<TimelineResult | null> {
  if (!isHandle(anchor)) return null;
  const empty = { anchor, entries: [], totalBefore: 0, totalAfter: 0 };
  const h = core.handles.get(anchor);
  if (!h) return empty;
  if (h.remoteId === null) {
    if (h.localId === null) return empty;
    const t = core.service.timeline(h.localId, depth, depth);
    return { ...t, anchor };
  }
  const srv = core.server(h.route);
  if (!srv || srv.scope !== h.scope) return empty;
  try {
    const d = Math.min(50, Math.max(0, depth));
    const rows = await srv.http.timeline(
      h.projectId,
      {
        anchor: h.remoteId,
        before: d,
        after: d,
        ...(opts.author ? { author: opts.author.slice(0, 500) } : {}),
      },
      { timeoutMs: CONTEXT_TIMEOUT_MS, retries: 0 },
    );
    core.cache.putRows(srv.scope, h.projectId, rows);
    const at = rows.findIndex((o) => o.id === h.remoteId);
    return {
      anchor,
      entries: rows.map((o) => ({
        id: core.handles.forRemote(
          srv.scope,
          h.route,
          h.projectId,
          o.id,
          o.uid,
        ),
        type: o.type as ObservationType,
        title: o.title,
        timestamp: o.timestamp,
        isAnchor: o.id === h.remoteId,
        snippet: o.title,
      })),
      totalBefore: at < 0 ? 0 : at,
      totalAfter: at < 0 ? 0 : rows.length - at - 1,
    };
  } catch {
    return empty;
  }
}

export async function statsRemote(r: RouteCtx): Promise<StatsResponse | null> {
  try {
    return await r.http.stats(r.projectId, {
      timeoutMs: CONTEXT_TIMEOUT_MS,
      retries: 0,
    });
  } catch {
    return null;
  }
}
