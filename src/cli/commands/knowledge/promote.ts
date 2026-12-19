/**
 * `sentinal knowledge promote <id> [--shared]` (Phase 6): private → team for
 * a knowledge-server observation (author only); `--shared` also sets the
 * server's curated `shared` flag.
 */
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";

const OK = new Set([
  "promoted",
  "promoted+shared",
  "shared",
  "unchanged",
  "queued",
]);

export async function runPromote(
  ctx: KnowledgeCtx,
  rawId: string,
  opts: { shared?: boolean },
): Promise<CommandResult> {
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { lines: [`invalid observation id: ${rawId}`], exitCode: 2 };
  }
  if (!ctx.client.owns(id)) {
    return {
      lines: [`#${id} is not on a knowledge server (local observation).`],
      exitCode: 1,
    };
  }
  const r = await ctx.client.share(
    id,
    opts.shared ? { shared: true } : { promoteOnly: true },
  );
  return {
    lines: [`#${id}: ${r.status}${r.message ? ` (${r.message})` : ""}`],
    exitCode: OK.has(r.status) ? 0 : 1,
  };
}
