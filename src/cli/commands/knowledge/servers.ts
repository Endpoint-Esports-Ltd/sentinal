/**
 * `sentinal knowledge servers` (Phase 6): every configured server — name,
 * url, credential KIND (never its value), match, default namespace,
 * discovery — and how the current project resolves.
 */
import type { ServerConfig } from "../../../knowledge/client/config.js";
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";

export function credentialKind(s: ServerConfig): string {
  if (s.token) return "token (inline)";
  if (s.tokenEnv) return `tokenEnv ${s.tokenEnv}`;
  if (s.tokenFile) return "tokenFile";
  if (s.login) return "login";
  return "none";
}

export async function describeResolution(ctx: KnowledgeCtx): Promise<string> {
  if (!ctx.op) return "local (no knowledge server configured)";
  if (ctx.projectConfigError) {
    return `local (project config error: ${ctx.projectConfigError})`;
  }
  let r;
  try {
    r = await ctx.op.resolve(ctx.projectKey);
  } catch {
    r = null;
  }
  if (!r) return "local (no server covers this project)";
  if (r.kind === "routed") {
    return `${r.server.name}/${r.namespace ?? "(auto-assign)"} via ${r.via} — project id ${r.projectId}`;
  }
  const hits = Object.entries(r.hits).map(([s, n]) => `${s}/${n}`);
  return `local (unresolved: ${
    hits.length > 0
      ? `found on ${hits.join(", ")}`
      : `candidates ${r.candidates.join(", ") || "none"}`
  } — run sentinal knowledge assign) — project id ${r.projectId}`;
}

export async function runServers(ctx: KnowledgeCtx): Promise<CommandResult> {
  const lines: string[] = [];
  if (ctx.config.servers.length === 0) {
    lines.push("No knowledge server configured (memory is local).");
  }
  for (const s of ctx.config.servers) {
    const match = s.match ? JSON.stringify(s.match) : "-";
    lines.push(
      `${s.name}  ${s.url}  credential: ${credentialKind(s)}  match: ${match}  defaultNamespace: ${s.defaultNamespace ?? "-"}  discover: ${s.discover !== false}${s.implicit ? "  (SENTINAL_KNOWLEDGE_URL)" : ""}`,
    );
  }
  lines.push("", `Project ${ctx.projectKey}: ${await describeResolution(ctx)}`);
  // D10: a forbidden or invalid project-local file is a hard error.
  // Without a server the file routes nothing, so it is not an error then.
  return { lines, exitCode: ctx.op && ctx.projectConfigError ? 1 : 0 };
}
