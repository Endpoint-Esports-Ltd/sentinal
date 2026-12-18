/**
 * Phase 7 Task 3 (opt-in, SENTINAL_TEST_DEPLOY=1): bring the compose stack up
 * with deploy/scripts/compose-smoke.sh and check it end to end; afterwards no
 * phase7-smoke container, network or volume may remain.
 *
 *   SENTINAL_TEST_DEPLOY=1 [IMAGE=<tag>] bun test deploy/tests/compose-smoke.test.ts
 */
import { describe, expect, it } from "bun:test";
import { DEPLOY_ENABLED, hasDocker, run } from "./lib.js";

const enabled = DEPLOY_ENABLED && hasDocker();

const leftovers = (prefix: string) =>
  ["ps -a", "network ls", "volume ls"].flatMap((what) =>
    run(["docker", ...what.split(" "), "--format", "{{.Names}}"])
      .stdout.split("\n")
      .filter((n) => n.startsWith(prefix)),
  );

describe.skipIf(!enabled)("compose smoke (docker)", () => {
  it("should serve, embed, search, bootstrap namespaces and clean up", () => {
    const project = `phase7-smoke-${Date.now().toString(36)}`;
    const r = run(["bash", "deploy/scripts/compose-smoke.sh"], {
      env: { SMOKE_PROJECT: project },
      timeoutMs: 1_500_000,
    });
    if (r.code !== 0)
      console.error(r.stdout.slice(-6000), r.stderr.slice(-6000));
    expect(r.code).toBe(0);
    for (const step of [
      "readyz via lb: 200",
      "write: 201",
      "auto-assigned to endpoint by the origin rule",
      "embedded",
      "search found the write",
      "both api replicas served requests",
      "namespaces: endpoint hcd",
      "canary:",
      "smoke OK",
    ]) {
      expect(r.stdout).toContain(step);
    }
    expect(leftovers(project)).toEqual([]);
  }, 1_500_000);
});

describe.skipIf(enabled)("compose smoke (docker)", () => {
  it.skip("skipped: set SENTINAL_TEST_DEPLOY=1 with a running Docker", () => {});
});
