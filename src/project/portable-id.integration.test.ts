/**
 * Real-git integration tests for the portable project id (D6).
 * Each test builds throwaway repos in a temp dir with global/system git
 * config disabled, so a developer's `url.*.insteadOf` cannot change ids.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { portableProjectId, clearPortableIdCache } from "./portable-id.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const saved: Record<string, string | undefined> = {};
const KEYS = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "SENTINAL_PROJECT_ID",
  "SENTINAL_TRUST_PROJECT_ID_FILE",
];

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr?.toString()}`);
  }
}

function initRepo(dir: string, commit = true): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "T");
  if (commit) {
    writeFileSync(join(dir, "README.md"), "# t\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "init");
  }
}

let tmp: string;

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";
  delete process.env.SENTINAL_PROJECT_ID;
  delete process.env.SENTINAL_TRUST_PROJECT_ID_FILE;
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(() => {
  clearPortableIdCache();
  tmp = realpathSync(makeTmpDir());
});

describe("portableProjectId against real git", () => {
  it("should give the main checkout, a linked worktree and a subdirectory one id", () => {
    const main = join(tmp, "main");
    initRepo(main);
    git(main, "remote", "add", "origin", "git@github.com:Org/Repo.git");
    mkdirSync(join(main, "src", "deep"), { recursive: true });
    const wt = join(tmp, "wt");
    git(main, "worktree", "add", "-q", "-b", "feat", wt);

    const expected = `pid1_${sha("v1\ngithub.com/org/repo")}`;
    const ids = [main, join(main, "src", "deep"), wt].map((d) => {
      clearPortableIdCache();
      return portableProjectId(d);
    });
    for (const r of ids) {
      expect(r.id).toBe(expected);
      expect(r.source).toBe("origin");
      expect(r.displayName).toBe("github.com/org/repo");
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it("should give ssh (custom port), https and scp clones of one repo the same id", () => {
    const urls = [
      "ssh://git@host.example:2222/g/r.git",
      "https://host.example/g/r",
      "git@host.example:g/r.git",
    ];
    const ids = urls.map((u, i) => {
      const dir = join(tmp, `clone${i}`);
      initRepo(dir);
      git(dir, "remote", "add", "origin", u);
      return portableProjectId(dir).id;
    });
    expect(new Set(ids).size).toBe(1);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("should read .sentinal/project-id from the main checkout for a worktree", () => {
    const main = join(tmp, "main");
    initRepo(main);
    git(main, "remote", "add", "origin", "https://github.com/org/repo.git");
    const originId = `pid1_${sha("v1\ngithub.com/org/repo")}`;
    mkdirSync(join(main, ".sentinal"), { recursive: true });
    writeFileSync(join(main, ".sentinal", "project-id"), `${originId}\n`);
    const wt = join(tmp, "wt");
    git(main, "worktree", "add", "-q", "-b", "feat", wt);

    const r = portableProjectId(wt);
    expect(r.source).toBe("file");
    expect(r.idFile).toBe("matches-remote");
    rmSync(tmp, { recursive: true, force: true });
  });

  it("should give a repo with commits and no remote a portable pid1r_ id", () => {
    const dir = join(tmp, "lonely");
    initRepo(dir);
    const r = portableProjectId(dir);
    expect(r.id.startsWith("pid1r_")).toBe(true);
    expect(r).toMatchObject({ portable: true, forkAmbiguous: true });
    rmSync(tmp, { recursive: true, force: true });
  });

  it("should give an empty repo a non-portable pidl_ id", () => {
    const dir = join(tmp, "empty");
    initRepo(dir, false);
    const r = portableProjectId(dir);
    expect(r.id).toBe(`pidl_${sha(`v1\n${dir}`)}`);
    expect(r.portable).toBe(false);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("should never throw for a directory outside any repository", () => {
    const r = portableProjectId(tmp);
    expect(r.source).toBe("path");
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("bundle purity", () => {
  it("should never pull bun:sqlite into the portable-id or origin-glob bundles", async () => {
    const out = await Bun.build({
      entrypoints: [
        join(import.meta.dir, "portable-id.ts"),
        join(import.meta.dir, "origin-glob.ts"),
      ],
      target: "bun",
    });
    expect(out.success).toBe(true);
    for (const artifact of out.outputs) {
      expect(await artifact.text()).not.toContain("bun:sqlite");
    }
  }, 30_000);
});
