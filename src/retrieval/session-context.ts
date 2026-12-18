/**
 * Session-start context: fuse, (optionally) diversify, pack, render.
 *
 * Inputs are four candidate lists computed by the caller (sidecar or server):
 *   core       — pinned/shared/high-quality items (always first, in order)
 *   recent     — the N most recent
 *   hybrid     — hybrid search hits for a git-derived query
 *   entityHits — items sharing entities with the session's changed files
 * The last three are fused with RRF, optionally diversified with MMR (off
 * unless the eval harness shows a gain), then everything is packed to a
 * token budget by the cost of the
 * rendered line, and rendered as an id index (`renderContextIndex`) so the
 * agent fetches full text with `memory_get`.
 */

import { estimateTokens } from "./budget.js";
import { mmr } from "./mmr.js";
import { rrf } from "./rrf.js";
import type { RetrievalId } from "./types.js";

export interface ContextItem {
  id: RetrievalId;
  type: string;
  title: string;
  timestamp: number;
  author?: string | null;
}

export interface SessionContextLists<T extends ContextItem = ContextItem> {
  core: readonly T[];
  recent: readonly T[];
  hybrid: readonly T[];
  entityHits: readonly T[];
}

export interface SessionContextOptions {
  budgetTokens: number;
  /** MMR diversification. Default false (eval-gated). */
  diversify?: boolean;
  lambda?: number;
  /** Item vectors for MMR, by id. */
  vectors?: ReadonlyMap<RetrievalId, Float32Array>;
  maxItems?: number;
  bytesPerToken?: number;
  /** For rendering ages. Default Date.now(). */
  now?: number;
}

export interface SessionContext<T extends ContextItem = ContextItem> {
  items: T[];
  usedTokens: number;
  text: string;
}

const HEADER =
  "Relevant memory (one line per item; fetch full text with memory_get by id):";

function age(ms: number): string {
  const h = Math.floor(Math.max(0, ms) / 3_600_000);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function renderLine(item: ContextItem, now: number): string {
  const title = item.title.replace(/\s+/g, " ").trim();
  const meta = [age(now - item.timestamp), item.author]
    .filter(Boolean)
    .join(", ");
  return `#${item.id} [${item.type}] ${title} (${meta})`;
}

/** One line per item, with a header pointing at `memory_get`. */
export function renderContextIndex(
  items: readonly ContextItem[],
  opts: { now?: number } = {},
): string {
  if (items.length === 0) return "";
  const now = opts.now ?? Date.now();
  return [HEADER, ...items.map((i) => renderLine(i, now))].join("\n");
}

/** Fuse, optionally diversify, and pack session-start candidates. */
export function buildSessionContext<T extends ContextItem>(
  lists: SessionContextLists<T>,
  budget: number | SessionContextOptions,
): SessionContext<T> {
  const opts: SessionContextOptions =
    typeof budget === "number" ? { budgetTokens: budget } : budget;
  const now = opts.now ?? Date.now();

  const ordered = [lists.core, lists.recent, lists.hybrid, lists.entityHits];
  const byId = new Map<RetrievalId, T>();
  for (const list of ordered) {
    for (const it of list) if (!byId.has(it.id)) byId.set(it.id, it);
  }

  // Core items are pinned: they come first, in the caller's order, and the
  // other three lists are fused (RRF) and optionally diversified after them.
  const coreIds = new Set(lists.core.map((i) => i.id));
  let fused = rrf(
    [lists.recent, lists.hybrid, lists.entityHits].map((l) =>
      l.map((i) => i.id).filter((id) => !coreIds.has(id)),
    ),
  );
  const vectors = opts.vectors;
  if (opts.diversify && vectors) {
    fused = mmr(
      fused.map((f) => ({ ...f, vector: vectors.get(f.id) })),
      { lambda: opts.lambda ?? 0.7 },
    );
  }
  fused = [...[...coreIds].map((id) => ({ id, score: Infinity })), ...fused];

  const tokenOpts = { bytesPerToken: opts.bytesPerToken };
  let used = estimateTokens(HEADER, tokenOpts);
  const items: T[] = [];
  for (const f of fused) {
    if (opts.maxItems !== undefined && items.length >= opts.maxItems) break;
    const item = byId.get(f.id)!;
    const cost = estimateTokens(`${renderLine(item, now)}\n`, tokenOpts);
    if (used + cost > opts.budgetTokens) continue;
    items.push(item);
    used += cost;
  }
  if (items.length === 0) used = 0;
  return { items, usedTokens: used, text: renderContextIndex(items, { now }) };
}
