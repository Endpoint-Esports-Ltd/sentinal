/**
 * V2 → V1 vocabulary for tool events (spike F5d/F5e).
 *
 * OpenCode 2 names its tools `shell`/`subagent` and its file tools take
 * `path`; the engine (and its `*_TOOLS` lists) speak the V1 vocabulary
 * (`bash`, `task`, `filePath`). The V2 adapter normalizes every tool event
 * here BEFORE it reaches the engine, so the engine stays host-neutral.
 *
 * ⛔ Bundled into the V2 plugin: no runtime `@opencode/*` import, nothing
 * that reaches the SQLite memory store.
 */

const TOOL_NAMES: Record<string, string> = {
  shell: "bash",
  subagent: "task",
};

/** `shell → bash`, `subagent → task`; every other name unchanged. */
export function normalizeToolName(tool: string): string {
  return TOOL_NAMES[tool] ?? tool;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * A shallow copy of the tool input with `filePath` set from `path` (when
 * absent). Other keys are kept; the host's object is never mutated.
 */
export function normalizeInput(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  const out: Record<string, unknown> = { ...input };
  if (typeof out.path === "string" && out.filePath === undefined)
    out.filePath = out.path;
  return out;
}

/** Shell exit code: `result.metadata.exit`, else `result.output.exitCode`. */
export function resultExitCode(result: unknown): number | undefined {
  if (!isRecord(result)) return undefined;
  const meta = result.metadata;
  if (isRecord(meta) && typeof meta.exit === "number") return meta.exit;
  const out = result.output;
  if (isRecord(out) && typeof out.exitCode === "number") return out.exitCode;
  return undefined;
}

/**
 * The result's text: a shell's `output.output`, else the joined text parts
 * of `content` (or `content` itself when a string), else a string `output`.
 */
export function resultText(result: unknown): string {
  if (!isRecord(result)) return "";
  const out = result.output;
  if (isRecord(out) && typeof out.output === "string") return out.output;
  const content = result.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = content
      .filter(
        (p): p is { type: "text"; text: string } =>
          isRecord(p) && p.type === "text" && typeof p.text === "string",
      )
      .map((p) => p.text);
    if (texts.length > 0) return texts.join("\n");
  }
  return typeof out === "string" ? out : "";
}
