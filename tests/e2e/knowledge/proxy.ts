// Test-only fault proxy in front of a knowledge server (Phase 8, approved
// deviation 3). Deterministic stand-ins for failures a real server only shows
// under load:
//
// - `timeoutNextWrite(suffix)`: forward the next POST whose path ends with
//   `suffix`, wait for the server's answer (the row IS committed), then tell
//   the client `503 {"error":"WRITE_TIMEOUT"}` — the Phase 4 carry-over case
//   "write timed out server-side, retried with the same uid".
// - `holdWrites(suffix)`: answer 503 WRITE_TIMEOUT to every matching POST
//   WITHOUT forwarding, until `setMode("pass")` — forces the outbox path.
// - `setMode("down")`: stop listening (connection refused, like a dead
//   server); `setMode("pass")` listens again on the same port.
//
// Every forwarded POST body is recorded per path suffix.

export type ProxyMode = "pass" | "down";

export interface FaultProxy {
  url: string;
  port: number;
  setMode(mode: ProxyMode): void;
  timeoutNextWrite(suffix: string): void;
  holdWrites(suffix: string): void;
  forwardedWrites(suffix: string): string[];
  /** Bodies of writes answered 503 by `holdWrites` (never forwarded). */
  heldWrites(suffix: string): string[];
  stop(): void;
}

const HOP = ["host", "connection", "content-length", "transfer-encoding"];
const TIMEOUT_BODY = JSON.stringify({
  error: "WRITE_TIMEOUT",
  message: "write timed out (fault proxy)",
});

export async function startFaultProxy(
  target: string,
  port = 0,
): Promise<FaultProxy> {
  const forwarded: Array<{ path: string; body: string }> = [];
  const held: Array<{ path: string; body: string }> = [];
  let timeoutNext: string | null = null;
  let hold: string | null = null;

  const timeout503 = () =>
    new Response(TIMEOUT_BODY, {
      status: 503,
      headers: { "content-type": "application/json" },
    });

  async function handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const isWrite = req.method === "POST";
    const body =
      isWrite || req.method === "PUT" || req.method === "PATCH"
        ? await req.text()
        : undefined;
    if (isWrite && hold && u.pathname.endsWith(hold)) {
      held.push({ path: u.pathname, body: body ?? "" });
      return timeout503();
    }
    const headers = new Headers(req.headers);
    for (const h of HOP) headers.delete(h);
    headers.delete("accept-encoding");
    if (isWrite) forwarded.push({ path: u.pathname, body: body ?? "" });
    let res: Response;
    try {
      res = await fetch(`${target}${u.pathname}${u.search}`, {
        method: req.method,
        headers,
        body,
      });
    } catch {
      return new Response("upstream unreachable", { status: 502 });
    }
    if (isWrite && timeoutNext && u.pathname.endsWith(timeoutNext)) {
      timeoutNext = null;
      await res.arrayBuffer(); // the server finished; the client never learns
      return timeout503();
    }
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    return new Response(await res.arrayBuffer(), {
      status: res.status,
      headers: out,
    });
  }

  const listen = (p: number) =>
    Bun.serve({ port: p, hostname: "127.0.0.1", fetch: handle });
  let server: ReturnType<typeof Bun.serve> | null = listen(port);
  const boundPort = server.port!;

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    setMode(mode) {
      if (mode === "down") {
        server?.stop(true);
        server = null;
        return;
      }
      hold = null;
      if (!server) server = listen(boundPort);
    },
    timeoutNextWrite(suffix) {
      timeoutNext = suffix;
    },
    holdWrites(suffix) {
      hold = suffix;
    },
    forwardedWrites(suffix) {
      return forwarded
        .filter((f) => f.path.endsWith(suffix))
        .map((f) => f.body);
    },
    heldWrites(suffix) {
      return held.filter((f) => f.path.endsWith(suffix)).map((f) => f.body);
    },
    stop() {
      server?.stop(true);
      server = null;
    },
  };
}
