/**
 * Shared helpers for the Phase 7 deployment tests (deploy/tests/*.test.ts).
 *
 * - Structural tests read files only and always run.
 * - Render tests need `helm` (or Docker, which runs `alpine/helm`) and skip
 *   with a reason otherwise.
 * - Integration tests (image build, compose smoke) are opt-in:
 *   `SENTINAL_TEST_DEPLOY=1`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../..");
export const DEPLOY = join(ROOT, "deploy");
export const CHART = join(DEPLOY, "helm", "sentinal-knowledge");
export const COMPOSE_DIR = join(DEPLOY, "compose");

export const HELM_IMAGE = "alpine/helm:3.19.0";

/** Opt-in switch for tests that build images or start containers. */
export const DEPLOY_ENABLED = process.env.SENTINAL_TEST_DEPLOY === "1";

export function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

/** Parse one YAML document. */
export function yaml<T = Record<string, unknown>>(text: string): T {
  return Bun.YAML.parse(text) as T;
}

export function readYaml<T = Record<string, unknown>>(rel: string): T {
  return yaml<T>(read(rel));
}

/** Split a multi-document YAML stream (e.g. `helm template` output). */
export function yamlDocs<T = Record<string, unknown>>(text: string): T[] {
  return text
    .split(/^---\s*$/m)
    .map((d) => d.trim())
    .filter((d) => d.replace(/^#.*$/gm, "").trim().length > 0)
    .map((d) => Bun.YAML.parse(d) as T)
    .filter((d) => d !== null && typeof d === "object");
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function run(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
): RunResult {
  const r = spawnSync(cmd[0]!, cmd.slice(1), {
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: (r.stderr ?? "") + (r.error ? String(r.error) : ""),
  };
}

function onPath(bin: string): boolean {
  return run(["sh", "-c", `command -v ${bin}`]).code === 0;
}

let dockerOk: boolean | undefined;
export function hasDocker(): boolean {
  dockerOk ??= onPath("docker") && run(["docker", "info"]).code === 0;
  return dockerOk;
}

/**
 * How to run helm: the local binary, else `alpine/helm` in Docker with the
 * deploy tree mounted read-only at the same path. Null when neither exists.
 */
export function helmCommand(): string[] | null {
  if (onPath("helm")) return ["helm"];
  if (hasDocker()) {
    return [
      "docker",
      "run",
      "--rm",
      "-v",
      `${DEPLOY}:${DEPLOY}:ro`,
      "-w",
      CHART,
      HELM_IMAGE,
    ];
  }
  return null;
}
