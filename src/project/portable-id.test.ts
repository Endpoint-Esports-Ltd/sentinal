import { describe, it, expect, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import {
  portableProjectId,
  portableIdForProjectKey,
  portableIdFromOrigin,
  isValidProjectId,
  clearPortableIdCache,
  type PortableIdDeps,
} from "./portable-id.js";

// ─── Fakes ──────────────────────────────────────────────────────────────────

const ROOT = "/repos/main";
const ORIGIN = "github.com/endpoint-esports-ltd/sentinal";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ORIGIN_ID = `pid1_${sha(`v1\n${ORIGIN}`)}`;
const OTHER_ID = `pid1_${"a".repeat(64)}`;
const ROOT_SHA_A = "1".repeat(40);
const ROOT_SHA_B = "0".repeat(40);

interface World {
  remotes?: Array<[string, string]>;
  roots?: string[];
  files?: Record<string, string>;
  env?: Record<string, string | undefined>;
  gitThrows?: boolean;
}

function remoteV(remotes: Array<[string, string]>): string {
  return remotes
    .flatMap(([n, u]) => [`${n}\t${u} (fetch)`, `${n}\t${u} (push)`])
    .join("\n");
}

function deps(w: World, calls: string[][] = []): PortableIdDeps {
  return {
    identity: () => ROOT,
    git: (args, cwd) => {
      calls.push([cwd, ...args]);
      if (w.gitThrows) throw new Error("git exploded");
      if (args[0] === "remote") {
        return { stdout: remoteV(w.remotes ?? []), exitCode: 0 };
      }
      if (args[0] === "rev-list") {
        return w.roots && w.roots.length > 0
          ? { stdout: w.roots.join("\n"), exitCode: 0 }
          : { stdout: "", exitCode: 128 };
      }
      return { stdout: "", exitCode: 1 };
    },
    readFile: (p) => w.files?.[p] ?? null,
    env: w.env ?? {},
    homedir: () => "/home/u",
    exists: () => true,
  };
}

const ID_FILE = join(ROOT, ".sentinal", "project-id");

beforeEach(() => clearPortableIdCache());

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe("portableIdFromOrigin / isValidProjectId", () => {
  it("should hash 'v1\\n' + normalized origin with the pid1_ prefix", () => {
    expect(portableIdFromOrigin(ORIGIN)).toBe(ORIGIN_ID);
  });

  it("should accept only the three wire formats", () => {
    expect(isValidProjectId(ORIGIN_ID)).toBe(true);
    expect(isValidProjectId(`pid1r_${"b".repeat(64)}`)).toBe(true);
    expect(isValidProjectId(`pidl_${"c".repeat(64)}`)).toBe(true);
    expect(isValidProjectId(`pid2_${"c".repeat(64)}`)).toBe(false);
    expect(isValidProjectId(`pid1_${"C".repeat(64)}`)).toBe(false);
    expect(isValidProjectId(`pid1_${"c".repeat(63)}`)).toBe(false);
    expect(isValidProjectId("")).toBe(false);
    expect(isValidProjectId(undefined as unknown as string)).toBe(false);
  });
});

// ─── Precedence ─────────────────────────────────────────────────────────────

describe("portableProjectId precedence", () => {
  const origin: Array<[string, string]> = [
    ["origin", "git@github.com:Endpoint-Esports-Ltd/sentinal.git"],
  ];

  it("should derive from origin and expose the normalized displayName", () => {
    const r = portableProjectId("/repos/main/sub", deps({ remotes: origin }));
    expect(r).toMatchObject({
      id: ORIGIN_ID,
      source: "origin",
      displayName: ORIGIN,
      portable: true,
      forkAmbiguous: false,
      idFile: "absent",
    });
  });

  it("should run git in the main checkout, not the given subdirectory", () => {
    const calls: string[][] = [];
    portableProjectId("/repos/main/sub", deps({ remotes: origin }, calls));
    expect(calls.every((c) => c[0] === ROOT)).toBe(true);
  });

  it("should let a valid SENTINAL_PROJECT_ID win over everything", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: { [ID_FILE]: OTHER_ID },
        env: { SENTINAL_PROJECT_ID: OTHER_ID },
      }),
    );
    expect(r.source).toBe("env");
    expect(r.id).toBe(OTHER_ID);
    expect(r.displayName).toBe(ORIGIN);
  });

  it("should ignore an invalid SENTINAL_PROJECT_ID with a warning", () => {
    const r = portableProjectId(
      ROOT,
      deps({ remotes: origin, env: { SENTINAL_PROJECT_ID: "nope" } }),
    );
    expect(r.source).toBe("origin");
    expect(r.warnings.join("\n")).toContain("SENTINAL_PROJECT_ID");
  });

  it("should use the only remote when there is no origin", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: [
          ["upstream", "https://github.com/endpoint-esports-ltd/sentinal"],
        ],
      }),
    );
    expect(r.source).toBe("remote");
    expect(r.id).toBe(ORIGIN_ID);
  });

  it("should prefer origin among several remotes", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: [
          ["fork", "git@github.com:someone/sentinal.git"],
          ["origin", "https://github.com/endpoint-esports-ltd/sentinal.git"],
        ],
      }),
    );
    expect(r.source).toBe("origin");
    expect(r.id).toBe(ORIGIN_ID);
  });

  it("should fall to the root commit when several remotes and none is origin", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: [
          ["a", "git@github.com:x/y.git"],
          ["b", "git@github.com:x/z.git"],
        ],
        roots: [ROOT_SHA_A],
      }),
    );
    expect(r.source).toBe("root-commit");
    expect(r.displayName).toBeNull();
    expect(r.warnings.join("\n")).toMatch(/a, b/);
  });

  it("should skip a local-path origin and use the root commit", () => {
    const r = portableProjectId(
      ROOT,
      deps({ remotes: [["origin", "/srv/git/repo.git"]], roots: [ROOT_SHA_A] }),
    );
    expect(r.source).toBe("root-commit");
    expect(r.displayName).toBeNull();
    expect(r.warnings.join("\n")).toContain("local path");
  });

  it("should derive a portable, fork-ambiguous pid1r_ id from the smallest root commit", () => {
    const r = portableProjectId(
      ROOT,
      deps({ roots: [ROOT_SHA_A, ROOT_SHA_B] }),
    );
    expect(r).toMatchObject({
      id: `pid1r_${sha(`v1\n${ROOT_SHA_B}`)}`,
      source: "root-commit",
      portable: true,
      forkAmbiguous: true,
    });
    expect(r.warnings.join("\n")).toContain("fork");
  });

  it("should fall back to a non-portable pidl_ path id", () => {
    const r = portableProjectId(ROOT, deps({}));
    expect(r).toMatchObject({
      id: `pidl_${sha(`v1\n${ROOT}`)}`,
      source: "path",
      portable: false,
      forkAmbiguous: false,
      displayName: null,
    });
  });

  it("should never throw when git throws", () => {
    const r = portableProjectId(ROOT, deps({ gitThrows: true }));
    expect(r.source).toBe("path");
    expect(isValidProjectId(r.id)).toBe(true);
  });

  it("should never throw when process.cwd() throws (deleted working directory)", () => {
    const original = process.cwd;
    process.cwd = () => {
      throw new Error("ENOENT: cwd deleted");
    };
    try {
      const r = portableProjectId("", deps({}));
      expect(r.source).toBe("path");
      expect(isValidProjectId(r.id)).toBe(true);
    } finally {
      process.cwd = original;
    }
  });

  it("should never throw when the identity resolver throws", () => {
    const d = deps({});
    d.identity = () => {
      throw new Error("boom");
    };
    const r = portableProjectId("/some/where", d);
    expect(r.id.startsWith("pidl_")).toBe(true);
  });

  it("should hash the realpath in the failure fallback, so a symlink gives the same id", () => {
    const real = realpathSync(makeTmpDir());
    const link = `${real}-link`;
    symlinkSync(real, link);
    try {
      const d = deps({});
      d.identity = () => {
        throw new Error("boom");
      };
      expect(portableProjectId(link, d).id).toBe(`pidl_${sha(`v1\n${real}`)}`);
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});

// ─── Trust rule (D6, coordinator decision c) ────────────────────────────────

describe("committed .sentinal/project-id trust rule", () => {
  const origin: Array<[string, string]> = [
    ["origin", "https://github.com/endpoint-esports-ltd/sentinal.git"],
  ];

  it("should report absent when there is no file", () => {
    expect(portableProjectId(ROOT, deps({ remotes: origin })).idFile).toBe(
      "absent",
    );
  });

  it("should honour a file equal to the origin-derived id", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: { [ID_FILE]: `# comment\n\n${ORIGIN_ID}\n` },
      }),
    );
    expect(r).toMatchObject({
      source: "file",
      id: ORIGIN_ID,
      idFile: "matches-remote",
    });
  });

  it("should ignore a differing file without opt-in and warn", () => {
    const r = portableProjectId(
      ROOT,
      deps({ remotes: origin, files: { [ID_FILE]: OTHER_ID } }),
    );
    expect(r).toMatchObject({
      source: "origin",
      id: ORIGIN_ID,
      idFile: "ignored-untrusted",
    });
    expect(r.warnings.join("\n")).toContain("trustProjectIdFiles");
  });

  it("should ignore the file with zero remotes and no opt-in (tarball case)", () => {
    const r = portableProjectId(
      ROOT,
      deps({ files: { [ID_FILE]: OTHER_ID }, roots: [ROOT_SHA_A] }),
    );
    expect(r).toMatchObject({
      source: "root-commit",
      idFile: "ignored-untrusted",
    });
    expect(r.warnings.join("\n")).toContain("no usable remote");
    expect(r.warnings.join("\n")).not.toContain("differs from");
  });

  it("should honour a differing file when SENTINAL_TRUST_PROJECT_ID_FILE=1", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: { [ID_FILE]: OTHER_ID },
        env: { SENTINAL_TRUST_PROJECT_ID_FILE: "1" },
      }),
    );
    expect(r).toMatchObject({
      source: "file",
      id: OTHER_ID,
      idFile: "trusted-opt-in",
    });
  });

  it("should honour a differing file when the user's knowledge.json opts in", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: {
          [ID_FILE]: OTHER_ID,
          "/home/u/.sentinal/knowledge.json": JSON.stringify({
            trustProjectIdFiles: true,
          }),
        },
      }),
    );
    expect(r.idFile).toBe("trusted-opt-in");
  });

  it("should read knowledge.json from SENTINAL_KNOWLEDGE_CONFIG, then SENTINAL_HOME", () => {
    const optIn = JSON.stringify({ trustProjectIdFiles: true });
    const viaConfig = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: { [ID_FILE]: OTHER_ID, "/cfg/k.json": optIn },
        env: { SENTINAL_KNOWLEDGE_CONFIG: "/cfg/k.json" },
      }),
    );
    expect(viaConfig.idFile).toBe("trusted-opt-in");
    const viaHome = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: { [ID_FILE]: OTHER_ID, "/sh/knowledge.json": optIn },
        env: { SENTINAL_HOME: "/sh" },
      }),
    );
    expect(viaHome.idFile).toBe("trusted-opt-in");
  });

  it("should never read the opt-in from the project's own .sentinal/knowledge.json", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: {
          [ID_FILE]: OTHER_ID,
          [join(ROOT, ".sentinal", "knowledge.json")]: JSON.stringify({
            trustProjectIdFiles: true,
          }),
        },
      }),
    );
    expect(r.idFile).toBe("ignored-untrusted");
  });

  it("should treat an unparseable knowledge.json as not opted in", () => {
    const r = portableProjectId(
      ROOT,
      deps({
        remotes: origin,
        files: {
          [ID_FILE]: OTHER_ID,
          "/home/u/.sentinal/knowledge.json": "{oops",
        },
      }),
    );
    expect(r.idFile).toBe("ignored-untrusted");
  });

  it("should flag an invalid file and fall through", () => {
    const r = portableProjectId(
      ROOT,
      deps({ remotes: origin, files: { [ID_FILE]: "not-an-id" } }),
    );
    expect(r).toMatchObject({ source: "origin", idFile: "invalid" });
    expect(r.warnings.join("\n")).toContain(".sentinal/project-id");
  });
});

// ─── Memo ───────────────────────────────────────────────────────────────────

describe("memoization (default deps only)", () => {
  it("should not memoize when deps are injected", () => {
    const calls: string[][] = [];
    const d = deps({ remotes: [["origin", "git@h:a/b"]] }, calls);
    portableProjectId(ROOT, d);
    portableProjectId(ROOT, d);
    expect(calls.filter((c) => c[1] === "remote").length).toBe(2);
  });

  it("should memoize per identity + env and re-resolve when the env changes", () => {
    const calls: string[][] = [];
    const base = deps({ remotes: [["origin", "git@h:a/b"]] }, calls);
    const env: Record<string, string | undefined> = {};
    const d: PortableIdDeps = { ...base, env, memo: true };
    const a = portableProjectId(ROOT, d);
    const b = portableProjectId("/repos/main/x", d);
    expect(b).toEqual(a);
    expect(calls.filter((c) => c[1] === "remote").length).toBe(1);
    env.SENTINAL_PROJECT_ID = OTHER_ID;
    expect(portableProjectId(ROOT, d).id).toBe(OTHER_ID);
    clearPortableIdCache();
    delete env.SENTINAL_PROJECT_ID;
    portableProjectId(ROOT, d);
    expect(calls.filter((c) => c[1] === "remote").length).toBe(3);
  });

  it("should return copies so callers cannot mutate the cached warnings", () => {
    const d: PortableIdDeps = { ...deps({}), memo: true };
    portableProjectId(ROOT, d).warnings.push("mutated");
    expect(portableProjectId(ROOT, d).warnings).not.toContain("mutated");
  });
});

// ─── Path keys (Phase 5 mapping) ────────────────────────────────────────────

describe("portableIdForProjectKey", () => {
  it("should resolve an existing path key like portableProjectId", () => {
    const d = deps({
      remotes: [["origin", "git@github.com:Endpoint-Esports-Ltd/sentinal"]],
    });
    expect(portableIdForProjectKey(ROOT, d).id).toBe(ORIGIN_ID);
  });

  it("should map a vanished path key to its pidl_ id without spawning git", () => {
    const calls: string[][] = [];
    const d = { ...deps({}, calls), exists: () => false };
    const r = portableIdForProjectKey("/gone/repo", d);
    expect(r).toMatchObject({
      id: `pidl_${sha("v1\n/gone/repo")}`,
      source: "path",
      portable: false,
    });
    expect(r.warnings.join("\n")).toContain("does not exist");
    expect(calls.length).toBe(0);
  });

  it("should never throw on a blank key", () => {
    const r = portableIdForProjectKey("   ", deps({}));
    expect(r.source).toBe("path");
    expect(isValidProjectId(r.id)).toBe(true);
  });
});
