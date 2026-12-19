/**
 * Phase 7 Task 6: the load overlay (deploy/compose/load) that runs the
 * unchanged tests/load suite against the compose stack with Postgres, the
 * servers, the LB and k6 on disjoint CPUs. Static checks always run;
 * `docker compose config` runs when Docker is available.
 */
import { describe, expect, it } from "bun:test";
import { hasDocker, read, readYaml, run } from "./lib.js";

type Obj = Record<string, any>;
const OVERLAY = "deploy/compose/load/compose.load.yaml";
const E = "SENTINAL_KNOWLEDGE_SERVER_";

/** "3-4,7" → [3, 4, 7]. */
export function cpus(set: string): number[] {
  return set.split(",").flatMap((part) => {
    const [a, b] = part.split("-").map(Number);
    return b === undefined
      ? [a!]
      : Array.from({ length: b - a! + 1 }, (_, i) => a! + i);
  });
}

/** `${LOAD_CPUS_API:-3-4}` → "3-4". */
const dflt = (v: string) => /:-([^}]+)\}/.exec(v)?.[1] ?? v;

describe("compose.load.yaml (static)", () => {
  const svc = () => readYaml<Obj>(OVERLAY).services as Record<string, Obj>;

  it("should parse cpuset ranges", () => {
    expect(cpus("3-4,7")).toEqual([3, 4, 7]);
  });

  it("should pin Postgres, api, embed, lb and k6 to disjoint, overridable CPU sets", () => {
    const s = svc();
    const sets: Record<string, number[]> = {};
    for (const name of ["postgres", "api", "embed", "lb", "k6"]) {
      expect(s[name]!.cpuset).toMatch(/^\$\{LOAD_CPUS_[A-Z0-9]+:-[0-9,-]+\}$/);
      sets[name] = cpus(dflt(s[name]!.cpuset));
    }
    const seen = new Map<number, string>();
    for (const [name, list] of Object.entries(sets)) {
      for (const c of list) {
        expect(seen.get(c) ?? name).toBe(name);
        seen.set(c, name);
      }
    }
    expect(Math.max(...seen.keys())).toBeLessThanOrEqual(9);
  });

  it("should give the combined server the api + embed CPUs only", () => {
    const s = svc();
    const all = cpus(dflt(s.all!.cpuset));
    const allowed = [
      ...cpus(dflt(s.api!.cpuset)),
      ...cpus(dflt(s.embed!.cpuset)),
    ];
    for (const c of all) expect(allowed).toContain(c);
    expect(s.all!.profiles).toEqual(["all"]);
    expect(s.all!.command).toEqual(["serve", "--role", "all"]);
  });

  it("should run a pinned k6 image with the suite mounted read-only", () => {
    const k6 = svc().k6!;
    expect(k6.image).toMatch(/^grafana\/k6:\d+\.\d+\.\d+$/);
    expect(k6.profiles).toEqual(["k6"]);
    // Relative to deploy/compose, the base file's directory.
    expect(k6.volumes).toContain("../../tests/load:/scripts:ro");
  });

  it("should point every server at the load database with no rate limit", () => {
    const s = svc();
    for (const name of ["api", "embed", "all"]) {
      const env = s[name]!.environment as Obj;
      expect(env[`${E}DATABASE_URL`]).toContain("LOAD_APP_DB_URL");
      expect(env[`${E}APP_ROLE`]).toBe("sentinal_load_app");
      // `all` does not inherit the base x-app-env: AUTH must be explicit,
      // or the server defaults to `none`, which it refuses off loopback.
      expect(env[`${E}AUTH`]).toBe("tokens");
      expect(env[`${E}RATE_PER_MIN`]).toBe("0");
      expect(env[`${E}TOKENS_FILE`]).toBe("/load/server-tokens.json");
    }
  });

  it("should publish Postgres on loopback only, for the host-side seeder", () => {
    expect(svc().postgres!.ports).toEqual([
      "127.0.0.1:${LOAD_PG_PORT:-55432}:5432",
    ]);
  });
});

describe("deploy/compose/load/run.sh (static)", () => {
  const sh = () => read("deploy/compose/load/run.sh");

  it("should use the phase7-load project and remove it (with volumes) on exit", () => {
    expect(sh()).toContain("-p phase7-load");
    expect(sh()).toMatch(/trap cleanup EXIT/);
    expect(sh()).toMatch(/down -v --remove-orphans/);
  });

  it("should reuse the unchanged load suite: seed, the four labels, report", () => {
    const s = sh();
    expect(s).toContain("tests/load/seed.ts");
    expect(s).toContain("tests/load/report.ts");
    for (const label of ["search", "session", "mixed-split", "mixed-all"]) {
      expect(s).toContain(`k6run ${label} `);
    }
  });

  it("should fail fast when Docker has too few CPUs", () => {
    expect(sh()).toContain("docker info --format '{{.NCPU}}'");
  });

  it("should scrape /metrics inside the containers (loopback) for every api replica", () => {
    expect(sh()).toMatch(/exec -T --index "\$i"/);
    expect(sh()).toContain("127.0.0.1:7433/metrics");
  });
});

describe.skipIf(!hasDocker())("docker compose config (load overlay)", () => {
  it("should merge onto the base stack keeping the Phase 4 embed defaults", () => {
    const r = run(
      [
        "docker",
        "compose",
        "-p",
        "phase7-load-config",
        "--env-file",
        "deploy/compose/.env.example",
        "-f",
        "deploy/compose/compose.yaml",
        "-f",
        OVERLAY,
        "--profile",
        "all",
        "--profile",
        "k6",
        "config",
        "--format",
        "json",
      ],
      {
        env: {
          LOAD_OUT: "/tmp/load",
          LOAD_APP_DB_URL: "postgres://u:p@postgres:5432/sentinal_load",
        },
      },
    );
    if (r.code !== 0) console.error(r.stderr);
    expect(r.code).toBe(0);
    const s = JSON.parse(r.stdout).services as Record<string, Obj>;
    expect(s.api!.cpuset).toBe("3-4");
    expect(s.api!.deploy.replicas).toBe(2);
    expect(s.embed!.environment[`${E}EMBED_THREADS`]).toBe("0");
    expect(s.embed!.environment[`${E}EMBED_POLL_MS`]).toBe("100");
    expect(s.embed!.environment[`${E}DATABASE_URL`]).toContain(
      "/sentinal_load",
    );
    expect(s.k6!.cpuset).toBe("8-9");
    const scripts = (s.k6!.volumes as Obj[]).find(
      (v) => v.target === "/scripts",
    )!;
    expect(scripts.source).toBe(`${process.cwd()}/tests/load`);
  });
});
