/**
 * `sentinal knowledge flush [--timeout 30s]` (Phase 6): sweep + spec sync +
 * drain within the budget. Exit 1 while anything is unsent or dead-lettered.
 */
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";

/** `30s`, `2m`, `1500ms` or bare milliseconds. */
export function parseDuration(
  v: string | undefined,
  fallbackMs: number,
): number {
  if (!v) return fallbackMs;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(v.trim());
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  return Math.round(m[2] === "s" ? n * 1000 : m[2] === "m" ? n * 60_000 : n);
}

export async function runFlush(
  ctx: KnowledgeCtx,
  opts: { timeout?: string },
): Promise<CommandResult> {
  if (!ctx.client.enabled) {
    return { lines: ["No knowledge server configured."], exitCode: 0 };
  }
  const r = await ctx.client.flushAll(parseDuration(opts.timeout, 30_000));
  const dead = ctx.client.deadLetters()?.count() ?? 0;
  return {
    lines: [`sent ${r.sent}, unsent ${r.remaining} (dead letters ${dead})`],
    exitCode: r.remaining + dead > 0 ? 1 : 0,
  };
}
