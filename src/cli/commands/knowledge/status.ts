/**
 * `sentinal knowledge status` (Phase 6): per route — url, reachability and
 * protocol (`/v1/meta`), auth (a `locate` of the project id), the project's
 * namespace and id, outbox depth and dead letters. Counts only.
 */
import { KnowledgeHttpError } from "../../../knowledge/client/http.js";
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";

const CALL = { timeoutMs: 3000, retries: 0, force: true };
const code = (e: unknown) =>
  e instanceof KnowledgeHttpError ? e.code : "NETWORK";

export async function runStatus(ctx: KnowledgeCtx): Promise<CommandResult> {
  if (!ctx.op) {
    return {
      lines: ["No knowledge server configured (memory is local)."],
      exitCode: 0,
    };
  }
  let resolution = null;
  try {
    resolution = await ctx.op.resolve(ctx.projectKey);
  } catch {
    /* unreachable: shown per route */
  }
  const queued = ctx.op.outbox.all();
  const dead = ctx.client.deadLetters()?.list() ?? [];
  const lines: string[] = [];
  let bad = false;
  for (const s of ctx.config.servers) {
    const h = ctx.op.server(s.name)!;
    lines.push(`${s.name}  ${s.url}`);
    try {
      const m = await h.http.meta(CALL);
      lines.push(
        `  reachable: yes (protocol ${m.protocol}, server ${m.serverVersion})`,
      );
    } catch (e) {
      bad = true;
      lines.push(`  reachable: no (${code(e)})`);
    }
    const pid = resolution?.projectId;
    if (pid) {
      try {
        await h.http.locate([pid], CALL);
        lines.push("  auth: ok");
      } catch (e) {
        bad = true;
        const c = code(e);
        lines.push(
          `  auth: ${c === "UNAUTHORIZED" ? "unauthorized" : c === "FORBIDDEN" ? "forbidden" : `unknown (${c})`}`,
        );
      }
    }
    if (resolution?.kind === "routed" && resolution.server.name === s.name) {
      lines.push(
        `  project: ${resolution.projectId} in ${resolution.namespace ?? "(auto-assign)"} (via ${resolution.via})`,
      );
    }
    const q = queued.filter((r) => r.route === s.name).length;
    const d = dead.filter((r) => r.route === s.name).length;
    lines.push(`  outbox: ${q} queued, ${d} dead letter(s)`);
  }
  return { lines, exitCode: bad ? 1 : 0 };
}
