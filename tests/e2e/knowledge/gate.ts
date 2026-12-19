// Knowledge E2E gate and env guards (Phase 8).
//
// - `knowledgeE2eSkip()`: the opt-in switch. The suite runs only with
//   SENTINAL_E2E_KNOWLEDGE=1, a reachable Docker daemon, the pgvector image
//   present locally (pulled only with SENTINAL_E2E_KNOWLEDGE_PULL=1) and the
//   embedding model either cached or downloadable — otherwise every scenario
//   is skipped WITH that reason (never a silent pass, never a silent fail).
// - `scrubKnowledgeEnv()`: createSandbox copies the developer's whole env, so
//   an inherited SENTINAL_KNOWLEDGE_* / DATABASE_URL / PG* / OPENCODE* could
//   point a job at a REAL server or outbox. Every job and server env is
//   scrubbed first, then set explicitly.
// - `assertKnowledgeEnvContained()`: knowledge and database URLs must be
//   loopback; outbox/config/token paths must live under the test's roots.

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

export const PG_IMAGE = "pgvector/pgvector:pg17";
export const MODEL_ID = "Xenova/gte-small";

type Env = Record<string, string | undefined>;

const STRIP: RegExp[] = [
  /^SENTINAL_KNOWLEDGE/,
  /^SENTINAL_PROJECT_ID$/,
  /^DATABASE_URL$/,
  /^PG[A-Z_]*$/,
  /^OPENCODE/,
];

/** A copy of `env` without any variable that could reach a real server. */
export function scrubKnowledgeEnv(env: Env): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) {
    if (!STRIP.some((re) => re.test(k))) out[k] = v;
  }
  return out;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const URL_KEYS = [
  "SENTINAL_KNOWLEDGE_URL",
  "SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL",
  "SENTINAL_KNOWLEDGE_SERVER_MIGRATE_DATABASE_URL",
  "SENTINAL_KNOWLEDGE_SERVER_OIDC_ISSUER",
];
const PATH_KEYS = [
  "SENTINAL_KNOWLEDGE_OUTBOX_DIR",
  "SENTINAL_KNOWLEDGE_CONFIG",
  "SENTINAL_KNOWLEDGE_TOKEN_FILE",
  "SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE",
  "SENTINAL_KNOWLEDGE_SERVER_MODEL_CACHE",
];

const withSep = (p: string) => (p.endsWith(sep) ? p : p + sep);

/** Throw when a knowledge/database URL or path escapes the test. */
export function assertKnowledgeEnvContained(env: Env, roots: string[]): void {
  for (const key of URL_KEYS) {
    const raw = env[key];
    if (!raw) continue;
    let host: string;
    try {
      host = new URL(raw).hostname;
    } catch {
      throw new Error(`knowledge E2E guard: ${key} is not a URL`);
    }
    if (!LOOPBACK.has(host)) {
      throw new Error(
        `knowledge E2E guard: ${key} must point at a loopback host`,
      );
    }
  }
  const allowed = [...roots, modelCacheDir()].map((r) => withSep(resolve(r)));
  for (const key of PATH_KEYS) {
    const raw = env[key];
    if (!raw) continue;
    const p = withSep(resolve(raw));
    if (!allowed.some((r) => p.startsWith(r))) {
      throw new Error(
        `knowledge E2E guard: ${key} must live under the test's temp roots`,
      );
    }
  }
}

/** Where the server's model is cached across runs (never under a real home). */
export function modelCacheDir(): string {
  return (
    process.env.SENTINAL_E2E_KNOWLEDGE_MODEL_CACHE ??
    join(tmpdir(), "sentinal-e2e-knowledge-models")
  );
}

export function modelCached(dir = modelCacheDir()): boolean {
  return existsSync(join(dir, MODEL_ID, "onnx", "model_quantized.onnx"));
}

/** A port that was free a moment ago on 127.0.0.1. */
export async function freePort(): Promise<number> {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(""),
  });
  const port = s.port!;
  s.stop(true);
  return port;
}

export async function waitFor<T>(
  probe: () =>
    Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  timeoutMs = 30_000,
  everyMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await Bun.sleep(everyMs);
  }
  throw new Error(
    `timed out after ${timeoutMs} ms waiting for ${label}${last ? `: ${String(last)}` : ""}`,
  );
}

function docker(args: string[], timeout = 30_000) {
  return Bun.spawnSync(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
}

/** Null when the suite can run, else the reason it is skipped. */
export async function knowledgeE2eSkip(): Promise<string | null> {
  if (process.env.SENTINAL_E2E_KNOWLEDGE !== "1") {
    return "opt-in: set SENTINAL_E2E_KNOWLEDGE=1 (bun run e2e:knowledge)";
  }
  if (!Bun.which("docker")) return "docker is not on PATH";
  if (docker(["version", "--format", "{{.Server.Version}}"]).exitCode !== 0) {
    return "the Docker daemon is not reachable";
  }
  if (docker(["image", "inspect", PG_IMAGE]).exitCode !== 0) {
    if (process.env.SENTINAL_E2E_KNOWLEDGE_PULL !== "1") {
      return `image ${PG_IMAGE} is not present (docker pull it, or set SENTINAL_E2E_KNOWLEDGE_PULL=1)`;
    }
    if (docker(["pull", PG_IMAGE], 600_000).exitCode !== 0) {
      return `docker pull ${PG_IMAGE} failed`;
    }
  }
  if (!modelCached()) {
    const ok = await fetch(
      `https://huggingface.co/${MODEL_ID}/resolve/main/config.json`,
      { method: "HEAD", signal: AbortSignal.timeout(5000) },
    )
      .then((r) => r.ok || (r.status >= 300 && r.status < 400))
      .catch(() => false);
    if (!ok) {
      return `the embedding model ${MODEL_ID} is not cached in ${modelCacheDir()} and huggingface.co is unreachable (offline first run)`;
    }
  }
  return null;
}
