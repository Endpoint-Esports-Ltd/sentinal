/**
 * Phase 7 Task 1 (opt-in, SENTINAL_TEST_DEPLOY=1): build the image and run
 * deploy/scripts/image-offline-check.sh — /readyz must turn ready on a
 * network with no egress, and nothing it created may be left behind.
 *
 *   SENTINAL_TEST_DEPLOY=1 bun test deploy/tests/image.test.ts
 *
 * IMAGE=<tag> reuses an already built image instead of building one.
 */
import { describe, expect, it } from "bun:test";
import { DEPLOY_ENABLED, hasDocker, ROOT, run } from "./lib.js";

const enabled = DEPLOY_ENABLED && hasDocker();
const IMAGE = process.env.IMAGE ?? "phase7-sentinal-knowledge:test";

const phase7Leftovers = () =>
  ["ps -a", "network ls", "volume ls"].flatMap((what) =>
    run(["docker", ...what.split(" "), "--format", "{{.Names}}"])
      .stdout.split("\n")
      .filter((n) => n.startsWith("phase7-offline-")),
  );

describe.skipIf(!enabled)("knowledge-server image (docker)", () => {
  it("should build", () => {
    if (process.env.IMAGE) return;
    const r = run(
      [
        "docker",
        "build",
        "-f",
        "deploy/docker/Dockerfile",
        "--build-arg",
        "VERSION=0.0.0-phase7-test",
        "-t",
        IMAGE,
        ".",
      ],
      { cwd: ROOT, timeoutMs: 1_500_000 },
    );
    if (r.code !== 0) console.error(r.stderr.slice(-4000));
    expect(r.code).toBe(0);
  }, 1_500_000);

  it("should turn ready with no network and leave nothing behind", () => {
    const r = run(["bash", "deploy/scripts/image-offline-check.sh", IMAGE], {
      timeoutMs: 300_000,
    });
    if (r.code !== 0) console.error(r.stdout, r.stderr);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("/readyz 200");
    expect(r.stdout).toContain("found by search");
    expect(phase7Leftovers()).toEqual([]);
  }, 300_000);

  it("should run as uid 10001 with a healthcheck", () => {
    const r = run([
      "docker",
      "image",
      "inspect",
      IMAGE,
      "--format",
      "{{.Config.User}} {{json .Config.Healthcheck.Test}}",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("10001:10001");
    expect(r.stdout).toContain("/healthz");
  });
});

describe.skipIf(enabled)("knowledge-server image (docker)", () => {
  it.skip("skipped: set SENTINAL_TEST_DEPLOY=1 with a running Docker", () => {});
});
