/**
 * Send preparation (D11 of the master plan, Phase 5): a local observation →
 * a `/v1` `ObservationCreate` / `ObservationPatch`.
 *
 * - Paths: `normalizePaths` with the project's checkouts as repo roots and
 *   `$HOME` as `~`, on title, content, file paths, citations and (shallow)
 *   metadata string values. The local DB keeps the originals.
 * - Visibility: the row's own `visibility` > server defaults > user defaults
 *   > built-in (auto-captured `error`/`fix` → private, everything else team).
 * - Protocol limits are enforced by truncation, never by failing the write.
 */
import { normalizePaths } from "../../retrieval/paths.js";
import type { Observation, ObservationType } from "../../memory/types.js";
import {
  MAX_CONTENT_CHARS,
  MAX_LIST_ITEMS,
  MAX_METADATA_BYTES,
  ObservationCreateSchema,
  type Citation,
  type ObservationCreate,
  type ObservationPatch,
  type Visibility,
} from "../protocol/index.js";
import type { VisibilityDefaults } from "../protocol/client-config.js";

export interface PayloadContext {
  repoRoots: string[];
  home: string;
  displayName: string | null;
  /** Assign-on-first-write hint (D9). */
  namespace?: string | null;
  userVisibility?: VisibilityDefaults;
  serverVisibility?: VisibilityDefaults;
}

const MAX_TITLE = 500;
const MAX_ITEM = 1000;

function isAutoCapture(metadata: Record<string, unknown>): boolean {
  const s = metadata.source;
  return typeof s === "string" && s.startsWith("auto-capture");
}

function pick(
  d: VisibilityDefaults | undefined,
  type: ObservationType,
  auto: boolean,
): Visibility | undefined {
  if (!d) return undefined;
  if (auto && (type === "error" || type === "fix") && d.autoCapture) {
    return d.autoCapture;
  }
  return d.byType?.[type] ?? d.default;
}

/** D11 visibility of an observation at send time. */
export function visibilityFor(
  obs: {
    type: ObservationType;
    metadata: Record<string, unknown>;
    visibility?: string | null;
  },
  user?: VisibilityDefaults,
  server?: VisibilityDefaults,
): Visibility {
  if (obs.visibility === "team" || obs.visibility === "private") {
    return obs.visibility;
  }
  const auto = isAutoCapture(obs.metadata);
  return (
    pick(server, obs.type, auto) ??
    pick(user, obs.type, auto) ??
    (auto && (obs.type === "error" || obs.type === "fix") ? "private" : "team")
  );
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

function norm(text: string, ctx: PayloadContext): string {
  return normalizePaths(text, { repoRoots: ctx.repoRoots, home: ctx.home });
}

function list(items: readonly string[], ctx: PayloadContext): string[] {
  return items
    .slice(0, MAX_LIST_ITEMS)
    .map((s) => clip(norm(s, ctx), MAX_ITEM));
}

function metadataOf(
  m: Record<string, unknown>,
  ctx: PayloadContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) {
    out[k] = typeof v === "string" ? norm(v, ctx) : v;
  }
  if (JSON.stringify(out).length <= MAX_METADATA_BYTES) return out;
  // Too big: keep the short primitives (source, dedupeKey, …) only.
  const small: Record<string, unknown> = { truncated: true };
  for (const [k, v] of Object.entries(out)) {
    if (
      (typeof v === "string" && v.length <= 200) ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      small[k] = v;
    }
  }
  return JSON.stringify(small).length <= MAX_METADATA_BYTES
    ? small
    : { truncated: true };
}

function citationsOf(
  c: Observation["citations"],
  ctx: PayloadContext,
): Citation[] | undefined {
  if (!c || c.length === 0) return undefined;
  return c.slice(0, 50).map((x) => ({
    path: clip(norm(x.path, ctx), MAX_ITEM),
    contentHash: clip(x.contentHash, 128),
    ...(x.lines
      ? { lines: [x.lines.start, x.lines.end] as [number, number] }
      : {}),
    ...(x.commit ? { commit: clip(x.commit, 64) } : {}),
  }));
}

/** A local observation as a `/v1` create body. */
export function toCreatePayload(
  obs: Observation & { visibility?: string | null },
  uid: string,
  ctx: PayloadContext,
): ObservationCreate {
  const title = clip(norm(obs.title, ctx), MAX_TITLE) || "(untitled)";
  const content = clip(norm(obs.content, ctx), MAX_CONTENT_CHARS) || title;
  const citations = citationsOf(obs.citations, ctx);
  const body = {
    uid,
    sessionId: clip(obs.sessionId || "unknown", 200),
    type: obs.type,
    title,
    content,
    filePaths: list(obs.filePaths ?? [], ctx),
    tags: list(obs.tags ?? [], ctx),
    metadata: metadataOf(obs.metadata ?? {}, ctx),
    timestamp: Math.max(0, Math.floor(obs.timestamp)),
    visibility: visibilityFor(obs, ctx.userVisibility, ctx.serverVisibility),
    ...(typeof obs.qualityScore === "number"
      ? { qualityScore: Math.min(1, Math.max(0, obs.qualityScore)) }
      : {}),
    ...(citations ? { citations } : {}),
    ...(ctx.namespace ? { namespace: ctx.namespace } : {}),
    ...(ctx.displayName ? { displayName: clip(ctx.displayName, 500) } : {}),
  };
  // Validate here so a bug surfaces in tests, never as a server 400.
  return ObservationCreateSchema.parse(body);
}

export interface LocalPatch {
  title?: string;
  content?: string;
  tags?: string[];
  filePaths?: string[];
  metadata?: Record<string, unknown>;
  visibility?: Visibility;
}

/** A local update as a `/v1` patch body (undefined fields dropped). */
export function toPatchPayload(
  patch: LocalPatch,
  ctx: PayloadContext,
): ObservationPatch {
  const out: ObservationPatch = {};
  if (patch.title !== undefined) {
    out.title = clip(norm(patch.title, ctx), MAX_TITLE);
  }
  if (patch.content !== undefined) {
    out.content = clip(norm(patch.content, ctx), MAX_CONTENT_CHARS);
  }
  if (patch.tags !== undefined) out.tags = list(patch.tags, ctx);
  if (patch.filePaths !== undefined) out.filePaths = list(patch.filePaths, ctx);
  if (patch.metadata !== undefined) {
    out.metadata = metadataOf(patch.metadata, ctx);
  }
  if (patch.visibility !== undefined) out.visibility = patch.visibility;
  return out;
}
