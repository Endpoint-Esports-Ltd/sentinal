/**
 * Phase 7 Task 4: the Helm chart (deploy/helm/sentinal-knowledge). Values and
 * schema checks always run; render checks run `helm template` (local helm,
 * else alpine/helm in Docker) and skip with a reason when neither exists.
 * `kubeconform` runs only with SENTINAL_TEST_DEPLOY=1 (it downloads schemas).
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  CHART,
  DEPLOY_ENABLED,
  hasDocker,
  helmCommand,
  read,
  readYaml,
  run,
  yamlDocs,
} from "./lib.js";

type Obj = Record<string, any>;
const E = "SENTINAL_KNOWLEDGE_SERVER_";
const helm = helmCommand();

/** Minimal values that render: credentials from existing Secrets. */
const BASE = [
  "--set",
  "database.existingSecret=knowledge-db",
  "--set",
  "migrate.existingSecret=knowledge-migrate",
];

function template(args: string[] = BASE) {
  return run([
    ...helm!,
    "template",
    "rel",
    CHART,
    "--namespace",
    "kn",
    ...args,
  ]);
}
function render(args: string[] = BASE): Obj[] {
  const r = template(args);
  if (r.code !== 0) throw new Error(r.stderr);
  return yamlDocs<Obj>(r.stdout);
}
const find = (docs: Obj[], kind: string, nameSuffix: string) => {
  const d = docs.find(
    (x) => x.kind === kind && String(x.metadata?.name).endsWith(nameSuffix),
  );
  if (!d) throw new Error(`no ${kind} *${nameSuffix}`);
  return d;
};
const has = (docs: Obj[], kind: string, nameSuffix = "") =>
  docs.some(
    (x) => x.kind === kind && String(x.metadata?.name).endsWith(nameSuffix),
  );
const container = (d: Obj) => d.spec.template.spec.containers[0] as Obj;
const envOf = (c: Obj) =>
  Object.fromEntries(
    (c.env as Obj[]).map((e) => [e.name, e.value ?? e.valueFrom]),
  );
const hookOf = (d: Obj) => d.metadata.annotations?.["helm.sh/hook"];

describe("chart values and schema (static)", () => {
  const values = () =>
    readYaml<Obj>("deploy/helm/sentinal-knowledge/values.yaml");

  it("should default to the split topology with 2 embed threads matching the CPU request", () => {
    const v = values();
    expect(v.api.replicaCount).toBe(2);
    expect(v.embed.replicaCount).toBe(1);
    expect(v.embed.threads).toBe(2);
    expect(v.embed.resources.requests.cpu).toBe("2");
    expect(v.embed.pollMs).toBe(100);
  });

  it("should keep HPA off (metrics-server is optional) and metrics on loopback", () => {
    const v = values();
    expect(v.api.autoscaling.enabled).toBe(false);
    expect(v.embed.autoscaling.enabled).toBe(false);
    expect(v.server.metrics).toBe("loopback");
    expect(v.metrics.serviceMonitor.enabled).toBe(false);
  });

  it("should expose DRAIN_MS, WRITE_TIMEOUT_MS and a grace period above drain + 15 s", () => {
    const v = values();
    expect(v.server.drainMs).toBe(10_000);
    expect(v.server.writeTimeoutMs).toBe(30_000);
    expect(v.server.terminationGracePeriodSeconds).toBeGreaterThan(25);
  });

  it("should ship no credentials", () => {
    const v = values();
    expect(v.database.url).toBe("");
    expect(v.migrate.url).toBe("");
    expect(v.auth.tokens.file).toBe("");
    expect(v.auth.oidc.introspectionClientSecret).toBe("");
    expect(v.postgresql.bundled.enabled).toBe(false);
    expect(read("deploy/helm/sentinal-knowledge/values.yaml")).not.toMatch(
      /skt_|password:\s*\S+/i,
    );
  });

  it("should require at least 2 api replicas in the schema", () => {
    const s = JSON.parse(
      read("deploy/helm/sentinal-knowledge/values.schema.json"),
    ) as Obj;
    expect(s.properties.api.properties.replicaCount.minimum).toBe(2);
    expect(s.properties.server.properties.metrics.enum).toEqual([
      "loopback",
      "public",
      "off",
    ]);
  });

  it("should keep the Prettier config out of the packaged chart", () => {
    expect(read("deploy/helm/sentinal-knowledge/.helmignore")).toContain(
      ".prettierrc.json",
    );
  });
});

describe.skipIf(!helm)("helm template — defaults", () => {
  const docs = helm ? render() : [];

  it("should render an api Deployment with 2 replicas and anti-affinity", () => {
    const api = find(docs, "Deployment", "-api");
    expect(api.spec.replicas).toBe(2);
    expect(container(api).args).toEqual(["serve", "--role", "api"]);
    const aa = api.spec.template.spec.affinity.podAntiAffinity;
    expect(
      aa.preferredDuringSchedulingIgnoredDuringExecution[0].podAffinityTerm
        .topologyKey,
    ).toBe("kubernetes.io/hostname");
  });

  it("should render an embed Deployment with EMBED_THREADS=2 (= its CPU request) and EMBED_POLL_MS=100", () => {
    const embed = find(docs, "Deployment", "-embed");
    expect(container(embed).args).toEqual(["serve", "--role", "embed"]);
    const env = envOf(container(embed));
    expect(env[`${E}EMBED_THREADS`]).toBe("2");
    expect(container(embed).resources.requests.cpu).toBe("2");
    expect(env[`${E}EMBED_POLL_MS`]).toBe("100");
  });

  it("should probe /healthz for liveness and /readyz for readiness", () => {
    for (const suffix of ["-api", "-embed"]) {
      const c = container(find(docs, "Deployment", suffix));
      expect(c.livenessProbe.httpGet.path).toBe("/healthz");
      expect(c.readinessProbe.httpGet.path).toBe("/readyz");
      expect(c.startupProbe.httpGet.path).toBe("/healthz");
    }
  });

  it("should set a grace period above DRAIN_MS + 15 s and expose WRITE_TIMEOUT_MS", () => {
    for (const suffix of ["-api", "-embed"]) {
      const d = find(docs, "Deployment", suffix);
      const env = envOf(container(d));
      const drain = Number(env[`${E}DRAIN_MS`]);
      expect(
        d.spec.template.spec.terminationGracePeriodSeconds,
      ).toBeGreaterThan(drain / 1000 + 15);
      expect(env[`${E}WRITE_TIMEOUT_MS`]).toBe("30000");
    }
  });

  it("should keep /metrics on loopback and render no ServiceMonitor", () => {
    const env = envOf(container(find(docs, "Deployment", "-api")));
    expect(env[`${E}METRICS`]).toBe("loopback");
    expect(has(docs, "ServiceMonitor")).toBe(false);
  });

  it("should run hardened: non-root, read-only rootfs, no capabilities, tmpfs /tmp", () => {
    const pod = find(docs, "Deployment", "-api").spec.template.spec;
    expect(pod.securityContext.runAsNonRoot).toBe(true);
    expect(pod.securityContext.runAsUser).toBe(10001);
    expect(pod.securityContext.seccompProfile.type).toBe("RuntimeDefault");
    expect(pod.automountServiceAccountToken).toBe(false);
    const sc = pod.containers[0].securityContext;
    expect(sc.readOnlyRootFilesystem).toBe(true);
    expect(sc.allowPrivilegeEscalation).toBe(false);
    expect(sc.capabilities.drop).toEqual(["ALL"]);
    expect(
      pod.volumes.find((v: Obj) => v.name === "tmp").emptyDir,
    ).toBeDefined();
  });

  it("should wait for migrations in an init container using the app DB URL", () => {
    const pod = find(docs, "Deployment", "-api").spec.template.spec;
    const init = pod.initContainers[0];
    expect(init.name).toBe("wait-for-migrations");
    expect(init.args.join(" ")).toContain("migrate --status");
    const env = envOf(init);
    expect(env[`${E}DATABASE_URL`].secretKeyRef).toEqual({
      name: "knowledge-db",
      key: "database-url",
    });
    expect(env[`${E}MIGRATE_DATABASE_URL`]).toBeUndefined();
  });

  it("should run migrations as a pre-install/pre-upgrade hook", () => {
    const job = find(docs, "Job", "-migrate");
    expect(hookOf(job)).toBe("pre-install,pre-upgrade");
    expect(container(job).args).toEqual(["migrate"]);
    expect(
      envOf(container(job))[`${E}MIGRATE_DATABASE_URL`].secretKeyRef,
    ).toEqual({ name: "knowledge-migrate", key: "migrate-database-url" });
  });

  it("should render PDBs and a Service for the api replicas, and no HPA", () => {
    expect(find(docs, "PodDisruptionBudget", "-api").spec.minAvailable).toBe(1);
    expect(
      find(docs, "PodDisruptionBudget", "-embed").spec.maxUnavailable,
    ).toBe(1);
    const svc = find(docs, "Service", "rel-sentinal-knowledge");
    expect(svc.spec.selector["app.kubernetes.io/component"]).toBe("api");
    expect(has(docs, "HorizontalPodAutoscaler")).toBe(false);
    expect(has(docs, "Ingress")).toBe(false);
    expect(has(docs, "CronJob")).toBe(false);
    expect(has(docs, "StatefulSet")).toBe(false);
  });

  it("should create no Secret when existing Secrets are used", () => {
    expect(has(docs, "Secret")).toBe(false);
  });
});

describe.skipIf(!helm)("helm template — variants", () => {
  it("should refuse a grace period that is not above DRAIN_MS + 15 s", () => {
    const r = template([
      ...BASE,
      "--set",
      "server.drainMs=20000",
      "--set",
      "server.terminationGracePeriodSeconds=35",
    ]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("terminationGracePeriodSeconds");
  });

  it("should refuse to render without database credentials", () => {
    const r = template([]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("database.existingSecret");
  });

  it("should refuse fewer than 2 api replicas", () => {
    const r = template([...BASE, "--set", "api.replicaCount=1"]);
    expect(r.code).not.toBe(0);
  });

  it("should put inline credentials in Secrets, the migrate one as a deleted hook", () => {
    const docs = render([
      "--set",
      "database.url=postgres://app:x@db:5432/sentinal",
      "--set",
      "migrate.url=postgres://owner:y@db:5432/sentinal",
      "--set-string",
      'auth.tokens.file={"version":1\\,"tokens":[]}',
    ]);
    const app = find(docs, "Secret", "rel-sentinal-knowledge");
    expect(Object.keys(app.stringData ?? app.data)).toEqual(
      expect.arrayContaining(["database-url", "tokens.json"]),
    );
    const mig = find(docs, "Secret", "-migrate");
    expect(hookOf(mig)).toBe("pre-install,pre-upgrade");
    expect(mig.metadata.annotations["helm.sh/hook-delete-policy"]).toBe(
      "before-hook-creation,hook-succeeded",
    );
    expect(
      Number(mig.metadata.annotations["helm.sh/hook-weight"]),
    ).toBeLessThan(
      Number(
        find(docs, "Job", "-migrate").metadata.annotations[
          "helm.sh/hook-weight"
        ],
      ),
    );
  });

  it("should switch METRICS to public for a ServiceMonitor and keep /metrics off the Ingress", () => {
    const docs = render([
      ...BASE,
      "--set",
      "metrics.serviceMonitor.enabled=true",
      "--set",
      "ingress.enabled=true",
      "--set",
      "ingress.hosts[0]=knowledge.example.com",
    ]);
    const env = envOf(container(find(docs, "Deployment", "-api")));
    expect(env[`${E}METRICS`]).toBe("public");
    const sm = find(docs, "ServiceMonitor", "");
    expect(sm.spec.endpoints[0].path).toBe("/metrics");
    const ing = find(docs, "Ingress", "");
    const paths = ing.spec.rules[0].http.paths.map((p: Obj) => p.path);
    expect(paths).toEqual(["/v1"]);
  });

  it("should omit api replicas when the HPA manages them", () => {
    const docs = render([...BASE, "--set", "api.autoscaling.enabled=true"]);
    expect(find(docs, "Deployment", "-api").spec.replicas).toBeUndefined();
    const hpa = find(docs, "HorizontalPodAutoscaler", "-api");
    expect(hpa.spec.minReplicas).toBe(2);
  });

  it("should apply declarative namespaces in a post-install Job with the app role", () => {
    const docs = render([
      ...BASE,
      "-f",
      join(CHART, "examples", "values-namespaces.yaml"),
    ]);
    const job = find(docs, "Job", "-namespaces");
    expect(hookOf(job)).toBe("post-install,post-upgrade");
    expect(container(job).command).toEqual(["sentinal-apply-namespaces"]);
    const env = envOf(container(job));
    expect(env[`${E}DATABASE_URL`].secretKeyRef.key).toBe("database-url");
    expect(Object.keys(env).some((k) => /TOKEN/.test(k))).toBe(false);
    const cm = find(docs, "ConfigMap", "-namespaces");
    expect(cm.data["namespaces.txt"]).toContain(
      "default endpoint --origin github.com/endpoint-esports-ltd/*",
    );
    expect(cm.data["namespaces.txt"]).toContain("default hcd");
  });

  it("should schedule the recall canary and its alert rule", () => {
    const docs = render([
      ...BASE,
      "--set",
      "canary.enabled=true",
      "--set",
      `canary.targets[0]=default/pid1_${"a".repeat(64)}`,
      "--set",
      "metrics.prometheusRule.enabled=true",
    ]);
    const cj = find(docs, "CronJob", "-canary");
    expect(cj.spec.concurrencyPolicy).toBe("Forbid");
    const c = cj.spec.jobTemplate.spec.template.spec.containers[0];
    expect(c.args[0]).toBe("canary");
    expect(envOf(c)[`${E}CANARY_TARGETS`]).toBe(
      `default/pid1_${"a".repeat(64)}`,
    );
    const rule = find(docs, "PrometheusRule", "");
    const alerts = rule.spec.groups[0].rules.map((r: Obj) => r.alert);
    expect(alerts).toContain("SentinalKnowledgeRecallCanaryFailed");
    expect(alerts).not.toContain("SentinalKnowledgeRecallBelowFloor");
  });

  it("should add gauge alerts only for the in-process canary", () => {
    const docs = render([
      ...BASE,
      "--set",
      "canary.inProcess.enabled=true",
      "--set",
      `canary.targets[0]=default/pid1_${"a".repeat(64)}`,
      "--set",
      "metrics.serviceMonitor.enabled=true",
      "--set",
      "metrics.prometheusRule.enabled=true",
    ]);
    const env = envOf(container(find(docs, "Deployment", "-embed")));
    expect(Number(env[`${E}CANARY_INTERVAL_MS`])).toBeGreaterThan(0);
    const alerts = find(docs, "PrometheusRule", "").spec.groups[0].rules.map(
      (r: Obj) => r.alert,
    );
    expect(alerts).toContain("SentinalKnowledgeRecallBelowFloor");
  });

  it("should run the bundled dev Postgres with generated passwords and a plain migrate Job", () => {
    const docs = render(["--set", "postgresql.bundled.enabled=true"]);
    const sts = find(docs, "StatefulSet", "-postgres-dev");
    expect(sts.spec.template.spec.containers[0].image).toMatch(
      /^pgvector\/pgvector:pg17/,
    );
    expect(sts.metadata.labels["sentinal.io/dev-only"]).toBe("true");
    const secret = find(docs, "Secret", "-postgres-dev");
    const pw = secret.data ?? secret.stringData;
    expect(Object.keys(pw)).toEqual(
      expect.arrayContaining([
        "postgres-password",
        "owner-password",
        "app-password",
      ]),
    );
    // A plain Job, named per revision (a Job's template is immutable).
    const job = find(docs, "Job", "-migrate-r1");
    expect(hookOf(job)).toBeUndefined();
    expect(envOf(container(job))[`${E}MIGRATE_DATABASE_URL`]).toContain(
      "$(KNOWLEDGE_OWNER_DB_PASSWORD)@rel-sentinal-knowledge-postgres-dev",
    );
    expect(has(docs, "Secret", "-migrate")).toBe(false);
  });

  it("should configure OIDC from the Zitadel example", () => {
    const docs = render([
      ...BASE,
      "-f",
      join(CHART, "examples", "values-oidc-zitadel.yaml"),
    ]);
    const env = envOf(container(find(docs, "Deployment", "-api")));
    expect(env[`${E}AUTH`]).toBe("oidc,tokens");
    expect(env[`${E}OIDC_TENANT_CLAIM`]).toBe("knowledge_tenant");
    expect(env[`${E}OIDC_INTROSPECTION_CLIENT_SECRET`].secretKeyRef.key).toBe(
      "oidc-introspection-client-secret",
    );
  });

  it("should lint cleanly with each example", () => {
    for (const extra of [
      [],
      ["-f", join(CHART, "examples", "values-external-pg.yaml")],
      ["-f", join(CHART, "examples", "values-oidc-zitadel.yaml")],
      ["-f", join(CHART, "examples", "values-namespaces.yaml")],
    ]) {
      const r = run([...helm!, "lint", CHART, "--strict", ...BASE, ...extra]);
      if (r.code !== 0) console.error(r.stdout, r.stderr);
      expect(r.code).toBe(0);
    }
  });
});

describe.skipIf(!(DEPLOY_ENABLED && helm && hasDocker()))("kubeconform", () => {
  it("should validate every rendered variant against Kubernetes schemas", () => {
    for (const args of [
      BASE,
      ["--set", "postgresql.bundled.enabled=true"],
      [
        ...BASE,
        "--set",
        "api.autoscaling.enabled=true",
        "--set",
        "embed.autoscaling.enabled=true",
        "--set",
        "ingress.enabled=true",
        "--set",
        "ingress.hosts[0]=knowledge.example.com",
        "--set",
        "canary.enabled=true",
        "--set",
        `canary.targets[0]=default/pid1_${"a".repeat(64)}`,
        "-f",
        join(CHART, "examples", "values-namespaces.yaml"),
      ],
    ]) {
      const out = template(args);
      expect(out.code).toBe(0);
      const r = Bun.spawnSync(
        [
          "docker",
          "run",
          "--rm",
          "-i",
          "ghcr.io/yannh/kubeconform:v0.7.0",
          "-strict",
          "-summary",
          "-ignore-missing-schemas",
          "-kubernetes-version",
          "1.31.0",
          "-",
        ],
        { stdin: Buffer.from(out.stdout) },
      );
      const text = r.stdout.toString() + r.stderr.toString();
      if (r.exitCode !== 0) console.error(text);
      expect(r.exitCode).toBe(0);
    }
  }, 300_000);
});

describe.skipIf(!!helm)("helm template", () => {
  it.skip("skipped: needs helm on PATH or a running Docker", () => {});
});
