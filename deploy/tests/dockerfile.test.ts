/**
 * Phase 7 Task 1: structural checks of the knowledge-server image
 * (deploy/docker/Dockerfile). Always runs; no Docker needed.
 */
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRANSFORMERS_V3_VERSION } from "../../src/memory/setup-v3.js";
import { DEPLOY, read, ROOT, run } from "./lib.js";

const dockerfile = () => read("deploy/docker/Dockerfile");
/** The runtime (last) stage of the multi-stage build. */
const runtimeStage = () => {
  const stages = dockerfile().split(/^FROM /m);
  return stages[stages.length - 1]!;
};

describe("deploy/docker/Dockerfile", () => {
  it("should be a multi-stage build with a slim glibc runtime", () => {
    const froms = dockerfile().match(/^FROM .+$/gm) ?? [];
    expect(froms.length).toBeGreaterThanOrEqual(2);
    expect(froms[0]).toContain("oven/bun:1.3.10");
    expect(runtimeStage()).toMatch(/^debian:trixie-slim/);
  });

  it("should run as the non-root uid 10001", () => {
    expect(runtimeStage()).toMatch(/^USER 10001(:10001)?$/m);
    expect(runtimeStage()).toMatch(/useradd[^\n]*--uid 10001/);
  });

  it("should have a healthcheck on /healthz", () => {
    expect(runtimeStage()).toMatch(
      /^HEALTHCHECK [^\n]*(\\\n[^\n]*)*\/healthz/m,
    );
  });

  it("should load the baked model offline from SENTINAL_HOME", () => {
    const s = runtimeStage();
    expect(s).toContain("SENTINAL_HOME=/opt/sentinal");
    expect(s).toContain(
      "SENTINAL_KNOWLEDGE_SERVER_MODEL_CACHE=/opt/sentinal/models",
    );
    expect(s).toContain("SENTINAL_KNOWLEDGE_SERVER_MODEL_OFFLINE=true");
    expect(s).toContain("SENTINAL_KNOWLEDGE_SERVER_BIND=0.0.0.0");
    expect(s).toContain("/opt/sentinal/deps/hf3/bundle");
    expect(s).toContain("/opt/sentinal/models");
  });

  it("should provision v3 with the Phase 9 recipe at the pinned version", () => {
    const d = dockerfile();
    expect(d).toContain("provisionTransformersV3");
    expect(d).toContain("createServerEmbedder");
    const pin = /ARG TRANSFORMERS_V3_VERSION=(\S+)/.exec(d)?.[1];
    expect(pin).toBe(TRANSFORMERS_V3_VERSION);
    const pkg = JSON.parse(read("package.json")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@huggingface/transformers"]).toBe(pin);
  });

  it("should compile with the same externals as build:cli", () => {
    const d = dockerfile();
    for (const ext of [
      "@xenova/transformers",
      "@huggingface/transformers",
      "sqlite-vec",
    ]) {
      expect(d).toContain(`--external ${ext}`);
    }
    expect(d).toContain("--compile");
  });

  it("should copy only the target arch's onnxruntime libraries", () => {
    expect(runtimeStage()).toContain("TARGETARCH");
    expect(dockerfile()).toMatch(/napi-v3\/linux\/\$\{?ORT_ARCH/);
  });

  it("should run the knowledge server by default", () => {
    const s = runtimeStage();
    expect(s).toContain('ENTRYPOINT ["sentinal", "knowledge-server"]');
    expect(s).toContain('CMD ["serve"]');
    expect(s).toContain("EXPOSE 7433");
  });

  it("should ship the namespace bootstrap script and a 10001-owned secrets dir", () => {
    const s = runtimeStage();
    expect(s).toContain("/usr/local/bin/sentinal-apply-namespaces");
    expect(s).toMatch(/\/var\/lib\/sentinal\/secrets/);
    expect(existsSync(join(DEPLOY, "docker", "apply-namespaces.sh"))).toBe(
      true,
    );
  });
});

describe("deploy/docker/Dockerfile.dockerignore", () => {
  it("should keep local state and build output out of the context", () => {
    const lines = read("deploy/docker/Dockerfile.dockerignore")
      .split("\n")
      .map((l) => l.trim());
    for (const p of [
      "**/node_modules",
      ".git",
      ".sentinal",
      ".orca",
      "dist",
      "src/cli/embedded-assets.ts",
    ]) {
      expect(lines).toContain(p);
    }
  });

  it("should not exclude what the build needs", () => {
    const text = read("deploy/docker/Dockerfile.dockerignore");
    expect(text).not.toMatch(/^src\/?$/m);
    expect(text).not.toMatch(/^scripts\/?$/m);
    expect(text).not.toMatch(/^targets\/?$/m);
    expect(existsSync(join(ROOT, "bun.lock"))).toBe(true);
  });
});

describe("deploy/docker/apply-namespaces.sh", () => {
  const script = () => read("deploy/docker/apply-namespaces.sh");

  it("should create each namespace and set rules only when given", () => {
    const s = script();
    expect(s).toMatch(/^#!\/bin\/sh/);
    expect(s).toContain("set -eu");
    expect(s).toContain("namespaces create");
    expect(s).toContain("namespaces set-rules");
    expect(s).toContain("--tenant");
  });

  it("should run create/set-rules per line without expanding origin globs", () => {
    const dir = mkdtempSync(join(tmpdir(), "phase7-ns-"));
    try {
      const log = join(dir, "calls.log");
      const fake = join(dir, "fake-sentinal");
      writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${log}"\n`);
      chmodSync(fake, 0o755);
      // A file that a glob would match if the script expanded it.
      mkdirSync(join(dir, "github.com", "endpoint-esports-ltd", "x"), {
        recursive: true,
      });
      const lines = join(dir, "namespaces.txt");
      writeFileSync(
        lines,
        [
          "# comment",
          "",
          "default endpoint --origin github.com/endpoint-esports-ltd/*",
          "org-1 hcd",
          "org-1 ops --project pid1_" + "a".repeat(64),
        ].join("\n"),
      );
      const r = run(
        ["sh", join(DEPLOY, "docker", "apply-namespaces.sh"), lines],
        {
          cwd: dir,
          env: { SENTINAL_BIN: fake },
        },
      );
      expect(r.code).toBe(0);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "knowledge-server namespaces create endpoint --tenant default",
        "knowledge-server namespaces set-rules endpoint --tenant default --origin github.com/endpoint-esports-ltd/*",
        "knowledge-server namespaces create hcd --tenant org-1",
        "knowledge-server namespaces create ops --tenant org-1",
        `knowledge-server namespaces set-rules ops --tenant org-1 --project pid1_${"a".repeat(64)}`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should fail on a line without a namespace", () => {
    const dir = mkdtempSync(join(tmpdir(), "phase7-ns-"));
    try {
      const lines = join(dir, "bad.txt");
      writeFileSync(lines, "default\n");
      const r = run(
        ["sh", join(DEPLOY, "docker", "apply-namespaces.sh"), lines],
        {
          env: { SENTINAL_BIN: "/bin/true" },
        },
      );
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("bad line");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
