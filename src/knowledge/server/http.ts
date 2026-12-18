/**
 * HTTP helpers for the knowledge server: JSON responses, protocol error
 * bodies, size-capped zod body parsing and gzip above 1 KB.
 */
import type { z } from "zod";
import type { ServerErrorCode } from "../protocol/server-errors.js";

export const MAX_BODY_BYTES = 1_048_576;
export const GZIP_MIN_BYTES = 1024;

const JSON_TYPE = "application/json; charset=utf-8";

export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_TYPE, ...headers },
  });
}

export function errorResponse(
  error: ServerErrorCode,
  status: number,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return json({ error, ...extra }, status, headers);
}

export function invalid(detail: string): Response {
  return errorResponse("INVALID_REQUEST", 400, { detail });
}

/** Short, client-safe description of a zod error (paths + messages only). */
function zodDetail(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
    .join("; ");
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; res: Response };

/** Parse a JSON body (≤ 1 MB) with a zod schema. */
export async function parseBody<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<Parsed<z.infer<S>>> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return { ok: false, res: invalidSize() };
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) return { ok: false, res: invalidSize() };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(buf));
  } catch {
    return { ok: false, res: invalid("body is not valid JSON") };
  }
  return parseValue(raw, schema);
}

export function parseValue<S extends z.ZodType>(
  raw: unknown,
  schema: S,
): Parsed<z.infer<S>> {
  const r = schema.safeParse(raw);
  return r.success
    ? { ok: true, value: r.data }
    : { ok: false, res: invalid(zodDetail(r.error)) };
}

function invalidSize(): Response {
  return errorResponse("INVALID_REQUEST", 413, {
    detail: `body exceeds ${MAX_BODY_BYTES} bytes`,
  });
}

/** Query string as a plain object (first value per key). */
export function queryObject(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) if (!(k in out)) out[k] = v;
  return out;
}

function acceptsGzip(req: Request): boolean {
  return /\bgzip\b/i.test(req.headers.get("accept-encoding") ?? "");
}

/** Gzip a JSON response above 1 KB when the client accepts it. */
export async function maybeGzip(
  req: Request,
  res: Response,
): Promise<Response> {
  if (res.status === 304 || !res.body) return res;
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("application/json")) return res;
  if (res.headers.has("content-encoding")) return res;
  const bytes = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  headers.append("vary", "accept-encoding");
  if (bytes.byteLength <= GZIP_MIN_BYTES || !acceptsGzip(req)) {
    return new Response(bytes, { status: res.status, headers });
  }
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  return new Response(Bun.gzipSync(bytes), { status: res.status, headers });
}
