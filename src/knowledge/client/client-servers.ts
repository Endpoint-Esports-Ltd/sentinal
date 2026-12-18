/**
 * Per-server HTTP clients and principal scopes of the knowledge client —
 * split from `index.ts` for length (Phase 6). One `KnowledgeHttp` per
 * configured server; the bearer and the scope are re-read on every call, so
 * a rotated token or a login refresh is picked up without a restart.
 */
import type { ServerHandle } from "./backend.js";
import type { ClientConfig, Env, FileReader } from "./config.js";
import type { HttpDeps } from "./http-transport.js";
import { KnowledgeHttp } from "./http.js";
import { bearerFor, principalScope, scopeSubject } from "./token.js";

export interface ServerHandlesDeps {
  config: ClientConfig;
  env: Env;
  readFile: FileReader;
  /** `$SENTINAL_HOME`. */
  home: string;
  now: () => number;
  fetch?: HttpDeps["fetch"];
  sleep?: HttpDeps["sleep"];
  random?: HttpDeps["random"];
  onReconnect?: (name: string) => void;
}

export function createServerHandles(
  d: ServerHandlesDeps,
): (name: string) => ServerHandle | null {
  const cache = new Map<string, KnowledgeHttp>();
  const bearerDeps = {
    env: d.env,
    readFile: d.readFile,
    home: d.home,
    now: d.now,
  };
  return (name) => {
    const server = d.config.servers.find((s) => s.name === name);
    if (!server) return null;
    let http = cache.get(name);
    if (!http) {
      http = new KnowledgeHttp(
        server,
        () => bearerFor(server, bearerDeps).token,
        { fetch: d.fetch, now: d.now, sleep: d.sleep, random: d.random },
      );
      http.onReconnect(() => d.onReconnect?.(name));
      cache.set(name, http);
    }
    return {
      server,
      http,
      // Phase 6: stable across a login refresh (`scopeSubject`).
      scope: principalScope(server.url, scopeSubject(server, bearerDeps)),
    };
  };
}
