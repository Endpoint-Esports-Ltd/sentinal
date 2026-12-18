/**
 * Structured JSON-lines logging for the server (Phase 4, HA): one object
 * per line, `{ts, level, msg, ...fields}`. Every value passes through
 * redaction first: keys that look like credentials (`authorization`,
 * `token`, `secret`, `password`, `cookie`, any case, as part of a longer
 * name too) are replaced, and strings lose bearer/basic credentials, `skt_`
 * tokens, JWTs and URL userinfo (`redactErrorText`).
 */
import type { AppLog } from "./app.js";
import { redactErrorText } from "./redact.js";

const SENSITIVE_KEY = /authorization|token|secret|password|cookie/i;
const REDACTED = "[REDACTED]";

export function redactFields(
  value: unknown,
  seen = new Set<object>(),
): unknown {
  if (typeof value === "string") return redactErrorText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redactFields(v, seen));
    if (value instanceof Error) return redactErrorText(value.message);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redactFields(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function createJsonLogger(
  o: {
    /** Default: stderr. Receives the level so callers can split streams. */
    write?: (line: string, level: "info" | "warn" | "error") => void;
    now?: () => number;
  } = {},
): AppLog {
  const write = o.write ?? ((l: string) => void process.stderr.write(l));
  const now = o.now ?? Date.now;
  return (level, message, fields) => {
    const extra = fields
      ? (redactFields(fields) as Record<string, unknown>)
      : {};
    const line = {
      ...extra,
      ts: new Date(now()).toISOString(),
      level,
      msg: redactErrorText(message),
    };
    write(JSON.stringify(line) + "\n", level);
  };
}
