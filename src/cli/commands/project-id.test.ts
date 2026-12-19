import { describe, it, expect } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { formatProjectId, knowledgeResolution } from "./project-id.js";
import type { PortableProjectId } from "../../project/portable-id.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const base: PortableProjectId = {
  id: `pid1_${"a".repeat(64)}`,
  source: "origin",
  displayName: "github.com/org/repo",
  portable: true,
  forkAmbiguous: false,
  idFile: "absent",
  warnings: [],
};

describe("formatProjectId", () => {
  it("should print id, source, display name, portability and id-file status", () => {
    const out = formatProjectId(base);
    expect(out).toContain(`Project ID:    ${base.id}`);
    expect(out).toContain("Source:        origin");
    expect(out).toContain("Display name:  github.com/org/repo");
    expect(out).toContain("Portable:      yes");
    expect(out).toContain("ID file:       absent");
  });

  it("should mark path ids as local only and show a missing display name", () => {
    const out = formatProjectId({
      ...base,
      id: `pidl_${"b".repeat(64)}`,
      source: "path",
      displayName: null,
      portable: false,
    });
    expect(out).toContain("Portable:      no (local only)");
    expect(out).toContain("Display name:  (none)");
  });

  it("should flag fork-ambiguous root-commit ids", () => {
    const out = formatProjectId({
      ...base,
      source: "root-commit",
      forkAmbiguous: true,
    });
    expect(out).toContain("Portable:      yes (shared by forks)");
  });

  it("should describe each id-file trust status", () => {
    expect(formatProjectId({ ...base, idFile: "matches-remote" })).toContain(
      "present, matches the remote",
    );
    expect(formatProjectId({ ...base, idFile: "trusted-opt-in" })).toContain(
      "present, trusted (opt-in)",
    );
    expect(formatProjectId({ ...base, idFile: "ignored-untrusted" })).toContain(
      "present, ignored (untrusted)",
    );
    expect(formatProjectId({ ...base, idFile: "invalid" })).toContain(
      "present, invalid",
    );
  });

  it("should not include warnings (they go to stderr)", () => {
    const out = formatProjectId({ ...base, warnings: ["careful"] });
    expect(out).not.toContain("careful");
  });
});

describe("sentinal project id (CLI)", () => {
  const cliEntry = join(import.meta.dir, "..", "index.ts");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    SENTINAL_PROJECT_ID: "",
    SENTINAL_TRUST_PROJECT_ID_FILE: "",
  };
  const git = (cwd: string, ...args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd, env });

  it("should print the resolved id as JSON for --cwd", () => {
    const dir = realpathSync(makeTmpDir());
    try {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "remote", "add", "origin", "git@github.com:Org/Repo.git");
      writeFileSync(join(dir, "README.md"), "x\n");
      const r = Bun.spawnSync(
        [
          "bun",
          cliEntry,
          "project",
          "id",
          "--json",
          "--cwd",
          dir,
          "--no-resolve",
          "--skip-update-check",
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(r.stdout.toString());
      expect(parsed).toMatchObject({
        id: `pid1_${sha("v1\ngithub.com/org/repo")}`,
        source: "origin",
        displayName: "github.com/org/repo",
        portable: true,
        forkAmbiguous: false,
        idFile: "absent",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("should print text and send warnings to stderr", () => {
    const dir = realpathSync(makeTmpDir());
    try {
      git(dir, "init", "-q", "-b", "main");
      const r = Bun.spawnSync(
        ["bun", cliEntry, "project", "id", "--cwd", dir, "--skip-update-check"],
        {
          // Isolated home: no knowledge.json → resolution is local, offline.
          env: { ...env, SENTINAL_HOME: join(dir, ".home") },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toContain("Source:        path");
      expect(r.stdout.toString()).toContain(
        "Knowledge:     local (no knowledge server configured)",
      );
      expect(r.stderr.toString()).toContain("warning:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("project id knowledge row", () => {
  it("should add a Knowledge row when given", () => {
    const out = formatProjectId(base, "env/default via match");
    expect(out).toContain("Knowledge:     env/default via match");
    expect(formatProjectId(base)).not.toContain("Knowledge:");
  });

  it("should resolve against a fake server and say local without one", async () => {
    const { mkdirSync } = await import("node:fs");
    const { fakeServer } =
      await import("../../knowledge/client/fake-server.js");
    const { clearHttpRegistry } =
      await import("../../knowledge/client/http.js");
    const { cliTestDeps } = await import("./knowledge/cli-fixture.js");
    const tmp = realpathSync(makeTmpDir());
    try {
      const repo = join(tmp, "repo");
      mkdirSync(repo);
      const cli = cliTestDeps(tmp, repo, await fakeServer());
      const routed = await knowledgeResolution(cli);
      expect(routed.text).toContain("env/(auto-assign) via default");
      expect(routed.json).toMatchObject({ kind: "routed", server: "env" });
      const local = await knowledgeResolution({
        ...cli,
        env: { SENTINAL_HOME: tmp },
      });
      expect(local.text).toBe("local (no knowledge server configured)");
      expect(local.json).toEqual({ kind: "local" });
    } finally {
      clearHttpRegistry();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
