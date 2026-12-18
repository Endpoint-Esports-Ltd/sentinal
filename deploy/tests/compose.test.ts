/**
 * Phase 7 Task 2: the compose stack (deploy/compose/). Structural checks on
 * the parsed YAML always run; `docker compose config` runs when Docker is
 * available.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { COMPOSE_DIR, hasDocker, read, readYaml, run } from "./lib.js";

type Service = {
  image?: string;
  build?: { context: string; dockerfile: string };
  command?: string[];
  entrypoint?: string[];
  environment?: Record<string, string>;
  deploy?: { replicas?: number };
  depends_on?: Record<string, { condition: string }>;
  ports?: string[];
  read_only?: boolean;
  user?: string;
  tmpfs?: string[];
  stop_grace_period?: string;
  profiles?: string[];
  volumes?: string[];
  healthcheck?: { test: string[] };
  restart?: string;
};
type Compose = {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
};

const base = () => readYaml<Compose>("deploy/compose/compose.yaml");
const svc = (name: string) => {
  const s = base().services[name];
  if (!s) throw new Error(`no service ${name}`);
  return s;
};
const env = (name: string) => svc(name).environment ?? {};
const E = "SENTINAL_KNOWLEDGE_SERVER_";
const SERVER_SERVICES = [
  "tokens-init",
  "migrate",
  "api",
  "embed",
  "namespaces",
  "canary",
  "tokens",
  "admin",
];
const seconds = (d: string) => {
  const m = /^(\d+)(s|m)$/.exec(d);
  if (!m) throw new Error(`bad duration ${d}`);
  return Number(m[1]) * (m[2] === "m" ? 60 : 1);
};

describe("deploy/compose/compose.yaml — topology", () => {
  it("should run two api replicas with --role api", () => {
    expect(svc("api").deploy?.replicas).toBe(2);
    expect(svc("api").command).toEqual(["serve", "--role", "api"]);
  });

  it("should run a dedicated embed replica with 2 inference threads and fast polling", () => {
    expect(svc("embed").command).toEqual(["serve", "--role", "embed"]);
    expect(env("embed")[`${E}EMBED_THREADS`]).toBe("2");
    expect(env("embed")[`${E}EMBED_POLL_MS`]).toBe("100");
  });

  it("should use pgvector Postgres that is not published", () => {
    const pg = svc("postgres");
    expect(pg.image).toMatch(/^pgvector\/pgvector:pg17/);
    expect(pg.ports ?? []).toEqual([]);
    expect(pg.healthcheck?.test.join(" ")).toContain("pg_isready");
    expect(pg.volumes?.join(" ")).toContain("/docker-entrypoint-initdb.d/");
  });

  it("should put a load balancer in front of the api replicas on loopback by default", () => {
    const lb = svc("lb");
    expect(lb.image).toMatch(/^caddy:2/);
    expect(lb.ports).toEqual([
      "${KNOWLEDGE_HTTP_BIND:-127.0.0.1}:${KNOWLEDGE_HTTP_PORT:-8080}:8080",
    ]);
    expect(lb.depends_on?.api).toBeDefined();
    // `up --wait` only accepts a one-shot's exit when something depends on it.
    expect(lb.depends_on?.namespaces?.condition).toBe(
      "service_completed_successfully",
    );
  });

  it("should start servers only after migrations and the tokens file exist", () => {
    for (const name of ["api", "embed"]) {
      const d = svc(name).depends_on ?? {};
      expect(d.migrate?.condition).toBe("service_completed_successfully");
      expect(d["tokens-init"]?.condition).toBe(
        "service_completed_successfully",
      );
    }
    expect(svc("migrate").depends_on?.postgres?.condition).toBe(
      "service_healthy",
    );
    expect(svc("namespaces").depends_on?.migrate?.condition).toBe(
      "service_completed_successfully",
    );
  });

  it("should give servers a stop grace period above DRAIN_MS + 15 s", () => {
    const drainMs = Number(
      /\$\{KNOWLEDGE_DRAIN_MS:-(\d+)\}/.exec(env("api")[`${E}DRAIN_MS`]!)?.[1],
    );
    expect(drainMs).toBe(10_000);
    for (const name of ["api", "embed"]) {
      expect(seconds(svc(name).stop_grace_period!)).toBeGreaterThan(
        drainMs / 1000 + 15,
      );
    }
  });

  it("should expose WRITE_TIMEOUT_MS with the 30 s default", () => {
    expect(env("api")[`${E}WRITE_TIMEOUT_MS`]).toBe(
      "${KNOWLEDGE_WRITE_TIMEOUT_MS:-30000}",
    );
  });

  it("should keep /metrics on loopback by default", () => {
    for (const name of ["api", "embed"]) {
      expect(env(name)[`${E}METRICS`]).toBe("${KNOWLEDGE_METRICS:-loopback}");
    }
  });

  it("should run every image service read-only as uid 10001 with a tmpfs /tmp", () => {
    for (const name of SERVER_SERVICES) {
      const s = svc(name);
      expect(s.read_only).toBe(true);
      expect(s.user).toBe("10001:10001");
      expect(s.tmpfs).toContain("/tmp");
      expect(s.image).toBe("${KNOWLEDGE_IMAGE:-sentinal-knowledge:local}");
    }
  });

  it("should build the image from deploy/docker/Dockerfile", () => {
    expect(svc("api").build).toEqual({
      context: "../..",
      dockerfile: "deploy/docker/Dockerfile",
      args: { VERSION: "${KNOWLEDGE_VERSION:-0.0.0-local}" },
    } as never);
  });

  it("should never hard-code a database password", () => {
    const url = env("api")[`${E}DATABASE_URL`]!;
    expect(url).toContain("${KNOWLEDGE_APP_DB_PASSWORD:?");
    expect(env("migrate")[`${E}MIGRATE_DATABASE_URL`]).toContain(
      "${KNOWLEDGE_OWNER_DB_PASSWORD:?",
    );
    expect(env("postgres").POSTGRES_PASSWORD).toContain(
      "${KNOWLEDGE_POSTGRES_PASSWORD:?",
    );
  });

  it("should default to static tokens with a reloadable tokens file", () => {
    expect(env("api")[`${E}AUTH`]).toBe("${KNOWLEDGE_AUTH:-tokens}");
    expect(env("api")[`${E}TOKENS_FILE`]).toBe(
      "/var/lib/sentinal/secrets/tokens.json",
    );
    expect(svc("api").volumes).toContain(
      "secrets:/var/lib/sentinal/secrets:ro",
    );
    expect(svc("tokens").volumes).toContain(
      "secrets:/var/lib/sentinal/secrets",
    );
  });

  it("should apply declarative namespaces with the image script", () => {
    expect(svc("namespaces").entrypoint).toEqual(["sentinal-apply-namespaces"]);
    expect(svc("namespaces").command).toEqual(["/config/namespaces.txt"]);
  });

  it("should keep the canary and the admin tools behind profiles", () => {
    expect(svc("canary").profiles).toEqual(["canary"]);
    expect(svc("canary").command?.[0]).toBe("canary");
    expect(svc("tokens").profiles).toEqual(["tools"]);
    expect(svc("admin").profiles).toEqual(["tools"]);
  });
});

describe("deploy/compose overlays and examples", () => {
  it("should serve TLS on 443 in the TLS overlay", () => {
    const tls = readYaml<Compose>("deploy/compose/compose.tls.yaml");
    expect(tls.services.lb!.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
    expect(tls.services.lb!.environment?.KNOWLEDGE_SITE_ADDRESS).toContain(
      "${KNOWLEDGE_DOMAIN:?",
    );
  });

  it("should configure Zitadel OIDC with the knowledge_tenant claim", () => {
    const oidc = readYaml<Compose>("deploy/compose/compose.oidc.yaml");
    for (const name of ["api", "embed"]) {
      const e = oidc.services[name]!.environment!;
      expect(e[`${E}AUTH`]).toBe("oidc,tokens");
      expect(e[`${E}OIDC_TENANT_CLAIM`]).toBe(
        "${KNOWLEDGE_OIDC_TENANT_CLAIM:-knowledge_tenant}",
      );
      expect(e[`${E}OIDC_ISSUER`]).toContain("${KNOWLEDGE_OIDC_ISSUER:?");
      expect(e[`${E}OIDC_INTROSPECTION_CLIENT_SECRET`]).toContain(
        "${KNOWLEDGE_OIDC_INTROSPECTION_CLIENT_SECRET",
      );
    }
  });

  it("should ship an example .env with placeholders only", () => {
    const text = read("deploy/compose/.env.example");
    expect(text).not.toContain("skt_");
    for (const k of [
      "KNOWLEDGE_POSTGRES_PASSWORD",
      "KNOWLEDGE_OWNER_DB_PASSWORD",
      "KNOWLEDGE_APP_DB_PASSWORD",
    ]) {
      expect(text).toMatch(new RegExp(`^${k}=change-me-`, "m"));
    }
  });

  it("should ship the endpoint + hcd two-namespace example", () => {
    const lines = read("deploy/compose/examples/namespaces.txt")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"));
    expect(lines.some((l) => /^\S+ endpoint --origin /.test(l))).toBe(true);
    expect(lines.some((l) => /^\S+ hcd( |$)/.test(l))).toBe(true);
  });

  it("should ship a valid subject-grants example", () => {
    const g = JSON.parse(
      read("deploy/compose/examples/subject-grants.example.json"),
    ) as { version: number; subjects: Record<string, { tenant: string }> };
    expect(g.version).toBe(1);
    expect(Object.keys(g.subjects).length).toBeGreaterThan(0);
  });

  it("should route only the API and health through Caddy", () => {
    const c = read("deploy/compose/caddy/Caddyfile");
    expect(c).toContain("{$KNOWLEDGE_SITE_ADDRESS::8080}");
    expect(c).toMatch(/dynamic a/);
    expect(c).toMatch(/@blocked[\s\S]*\/metrics/);
  });
});

describe.skipIf(!hasDocker())("docker compose config", () => {
  const cfg = (...files: string[]) =>
    run(
      [
        "docker",
        "compose",
        "--project-name",
        "phase7-config",
        "--env-file",
        join(COMPOSE_DIR, ".env.example"),
        ...files.flatMap((f) => ["-f", join(COMPOSE_DIR, f)]),
        "--profile",
        "canary",
        "--profile",
        "tools",
        "config",
        "-q",
      ],
      {
        cwd: COMPOSE_DIR,
        env: {
          KNOWLEDGE_DOMAIN: "knowledge.example.com",
          KNOWLEDGE_OIDC_ISSUER: "https://idp.example.com",
          KNOWLEDGE_OIDC_AUDIENCE: "000000000000000000",
        },
      },
    );

  it("should validate the base stack", () => {
    const r = cfg("compose.yaml");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  });

  it("should validate base + TLS", () => {
    expect(cfg("compose.yaml", "compose.tls.yaml").code).toBe(0);
  });

  it("should validate base + OIDC", () => {
    expect(cfg("compose.yaml", "compose.oidc.yaml").code).toBe(0);
  });
});
