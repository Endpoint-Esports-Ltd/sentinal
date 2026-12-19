/**
 * Phase 7 Task 5: CI for the deployment (.github/workflows/deploy.yml) and its
 * release chaining (.github/workflows/release.yml). Approval condition (b):
 * nothing published by default, third-party actions pinned to full SHAs,
 * least-privilege permissions, no secrets on pull_request.
 */
import { describe, expect, it } from "bun:test";
import { read, readYaml } from "./lib.js";

type Obj = Record<string, any>;
type Step = { uses?: string; run?: string; with?: Obj; env?: Obj; if?: string };
type Job = {
  "runs-on"?: string;
  permissions?: Obj;
  steps?: Step[];
  strategy?: { matrix?: Obj };
  if?: string;
  needs?: string | string[];
  uses?: string;
  with?: Obj;
  outputs?: Obj;
};

const deploy = () => readYaml<Obj>(".github/workflows/deploy.yml");
const release = () => readYaml<Obj>(".github/workflows/release.yml");
// Bun.YAML keeps `on` as a string key.
const on = (wf: Obj) => wf.on ?? wf.true;
const jobs = (wf: Obj) => wf.jobs as Record<string, Job>;
const runText = (job: Job) =>
  (job.steps ?? []).map((s) => s.run ?? "").join("\n");

describe(".github/workflows/deploy.yml", () => {
  it("should run on pull requests, pushes to main and as a reusable workflow", () => {
    const o = on(deploy());
    expect(o.pull_request).toBeDefined();
    expect(o.pull_request_target).toBeUndefined();
    expect(o.push.branches).toEqual(["main"]);
    expect(o.workflow_call.inputs.version.type).toBe("string");
    expect(o.workflow_call.inputs.push.type).toBe("boolean");
    expect(o.workflow_call.inputs.push.default).toBe(false);
  });

  it("should be read-only by default", () => {
    expect(deploy().permissions).toEqual({ contents: "read" });
  });

  it("should lint and template the chart and run the deploy tests", () => {
    const chart = jobs(deploy()).chart!;
    const text = runText(chart);
    expect(text).toContain("helm lint");
    expect(text).toContain("helm template");
    expect(text).toContain("kubeconform");
    expect(text).toContain("bun test deploy/tests");
    expect(
      chart.steps!.some((s) => s.uses?.startsWith("azure/setup-helm@")),
    ).toBe(true);
  });

  it("should build and check the image natively on amd64 and arm64", () => {
    const image = jobs(deploy()).image!;
    const include = image.strategy!.matrix!.include as Obj[];
    expect(include.map((i) => [i.runner, i.arch])).toEqual([
      ["ubuntu-24.04", "amd64"],
      ["ubuntu-24.04-arm", "arm64"],
    ]);
    const text = runText(image);
    expect(text).toContain("deploy/scripts/image-offline-check.sh");
    expect(text).toContain("deploy/scripts/compose-smoke.sh");
    expect(text).toMatch(/phase7/); // the leftover check
    expect(image.permissions ?? deploy().permissions).toEqual({
      contents: "read",
    });
  });

  it("should push only from gated jobs with packages: write", () => {
    const all = jobs(deploy());
    for (const [name, job] of Object.entries(all)) {
      const pkg = job.permissions?.packages;
      if (["publish", "manifest"].includes(name)) {
        expect(pkg).toBe("write");
        expect(job.if).toContain("inputs.push");
      } else {
        expect(pkg).toBeUndefined();
      }
    }
  });

  it("should push multi-arch by digest and merge one manifest list", () => {
    const publish = jobs(deploy()).publish!;
    const include = publish.strategy!.matrix!.include as Obj[];
    expect(include.map((i) => i.platform)).toEqual([
      "linux/amd64",
      "linux/arm64",
    ]);
    const build = publish.steps!.find((s) =>
      s.uses?.startsWith("docker/build-push-action@"),
    )!;
    expect(build.with!.outputs).toContain("push-by-digest=true");
    expect(runText(jobs(deploy()).manifest!)).toContain(
      "docker buildx imagetools create",
    );
  });

  it("should build releases from the tagged commit", () => {
    for (const job of Object.values(jobs(deploy()))) {
      for (const st of job.steps ?? []) {
        if (!st.uses?.startsWith("actions/checkout@")) continue;
        expect(st.with!.ref).toBe(
          "${{ inputs.version && format('v{0}', inputs.version) || github.sha }}",
        );
      }
    }
  });

  it("should use no repository secrets (fork pull requests get none)", () => {
    expect(read(".github/workflows/deploy.yml")).not.toMatch(/secrets\./);
  });
});

describe(".github/workflows/release.yml — image chaining", () => {
  it("should expose the version semantic-release tagged at HEAD", () => {
    const rel = jobs(release()).release!;
    expect(rel.outputs!.version).toBe("${{ steps.version.outputs.version }}");
    const step = rel.steps!.find((s) => (s as Obj).id === "version")!;
    expect(step.run).toContain("git tag --points-at HEAD");
  });

  it("should call deploy.yml with push gated on KNOWLEDGE_IMAGE_PUSH", () => {
    const image = jobs(release()).image!;
    expect(image.uses).toBe("./.github/workflows/deploy.yml");
    expect(image.needs).toBe("release");
    expect(image.if).toContain("needs.release.outputs.version != ''");
    expect(image.with!.version).toBe("${{ needs.release.outputs.version }}");
    expect(image.with!.push).toBe("${{ vars.KNOWLEDGE_IMAGE_PUSH == 'true' }}");
    expect(image.permissions).toEqual({ contents: "read", packages: "write" });
  });

  it("should keep the existing release behaviour", () => {
    const text = read(".github/workflows/release.yml");
    expect(text).toContain("npx semantic-release");
    expect(text).toContain("bun test --timeout 30000");
    expect(text).toContain("SENTINAL_TEST_PG_URL");
  });
});

describe("action pinning", () => {
  for (const file of ["deploy.yml", "release.yml"]) {
    it(`should pin every action in ${file} to a full commit SHA`, () => {
      const uses = [
        ...read(`.github/workflows/${file}`).matchAll(/uses:\s*(\S+)/g),
      ].map((m) => m[1]!);
      expect(uses.length).toBeGreaterThan(0);
      for (const u of uses) {
        if (u.startsWith("./")) continue;
        expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    });
  }
});
