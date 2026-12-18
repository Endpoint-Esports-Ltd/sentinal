/**
 * `AUTH=none` (master D5): no credentials, the local principal — allowed ONLY
 * when the server is bound to a loopback address or a Unix socket.
 *
 * Defence in depth:
 * - construction throws on a non-loopback bind, so a misconfigured server
 *   never starts open;
 * - when the server passes the TCP peer (`ctx.remoteAddress`), it must be
 *   loopback too;
 * - a request carrying `Forwarded` / `X-Forwarded-For` / `X-Real-IP` is
 *   refused, because behind a same-host reverse proxy every remote caller
 *   arrives from 127.0.0.1.
 */
import {
  authFailure,
  localPrincipal,
  type AuthContext,
  type AuthFailure,
  type Principal,
} from "./principal.js";

const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip"];

function isLoopbackIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  if (!parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255))
    return false;
  return parts[0] === "127";
}

/** True for `localhost`, 127.0.0.0/8, `::1` (any spelling) and IPv4-mapped 127/8. */
export function isLoopbackAddress(address: string): boolean {
  const host = address.trim().toLowerCase();
  if (host === "localhost") return true;
  if (isLoopbackIpv4(host)) return true;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mapped) return isLoopbackIpv4(mapped[1]!);
  if (host.includes(":")) {
    // Expand `::` and check for 0:0:0:0:0:0:0:1.
    const halves = host.split("::");
    if (halves.length > 2) return false;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
    if (fill < 0) return false;
    const groups = [...head, ...Array(fill).fill("0"), ...tail];
    if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)))
      return false;
    return (
      groups.slice(0, 7).every((g) => parseInt(g, 16) === 0) &&
      parseInt(groups[7]!, 16) === 1
    );
  }
  return false;
}

/** True when a bind spec (`host:port`, `[v6]:port`, `unix:/path`, `/path`) is loopback-only. */
export function isLoopbackBind(bind: string): boolean {
  const b = bind.trim();
  if (b.startsWith("unix:") || b.startsWith("/")) return true;
  let host: string;
  if (b.startsWith("[")) {
    const end = b.indexOf("]");
    if (end < 0) return false;
    host = b.slice(1, end);
  } else if ((b.match(/:/g) ?? []).length > 1) {
    host = b; // bare IPv6, no port
  } else {
    const i = b.lastIndexOf(":");
    host = i >= 0 ? b.slice(0, i) : b;
  }
  return host.length > 0 && isLoopbackAddress(host);
}

export interface NoneAuthenticator {
  authenticate(req: Request, ctx?: AuthContext): Principal | AuthFailure;
}

export function createNoneAuthenticator(opts: {
  bind: string;
}): NoneAuthenticator {
  if (!isLoopbackBind(opts.bind)) {
    throw new Error(
      `AUTH=none is only allowed on a loopback address or Unix socket (bind: ${opts.bind})`,
    );
  }
  return {
    authenticate(req, ctx) {
      if (PROXY_HEADERS.some((h) => req.headers.has(h))) {
        return authFailure(
          "AUTH=none refuses proxied requests",
          "invalid_request",
        );
      }
      if (
        ctx?.remoteAddress !== undefined &&
        !isLoopbackAddress(ctx.remoteAddress)
      ) {
        return authFailure(
          "AUTH=none accepts loopback peers only",
          "invalid_request",
        );
      }
      return localPrincipal();
    },
  };
}
