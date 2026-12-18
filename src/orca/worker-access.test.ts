/**
 * Prompt-free, read-only access for pre-warmed OpenCode workers
 * (docs/plans/2026-10-01-orca-worker-access.md). Pure — no orca/opencode.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKER_AGENTS,
  opencodeLaunch,
  workerAllowDirs,
  workerScratchDirs,
} from "./worker-access.js";

/** Undo POSIX single quoting of `env OPENCODE_CONFIG_CONTENT='…' opencode`. */
function configOf(command: string): any {
  const m = /^env OPENCODE_CONFIG_CONTENT='((?:[^']|'\\'')*)' opencode$/.exec(
    command,
  );
  if (!m) throw new Error(`unexpected command: ${command}`);
  return JSON.parse(m[1]!.replaceAll("'\\''", "'"));
}

const base = { agent: "opencode", env: {}, platform: "darwin" as const };

describe("workerAllowDirs", () => {
  it("returns the defaults plus absolute extras, expanding ~, deduping, ignoring relative/empty", () => {
    expect(
      workerAllowDirs(
        { SENTINAL_ORCA_WORKER_ALLOW_DIRS: " ~/x/ , rel/dir, ,/abs/y,/r " },
        ["/r", "/c/co"],
        "/home/u",
      ),
    ).toEqual(["/r", "/c/co", "/home/u/x", "/abs/y"]);
  });

  it("is null when turned off", () => {
    expect(
      workerAllowDirs(
        { SENTINAL_ORCA_WORKER_ALLOW_DIRS: "none" },
        ["/r"],
        "/h",
      ),
    ).toBeNull();
  });
});

describe("opencodeLaunch", () => {
  it("allows the dirs without a prompt and denies edits there for every built-in agent (Truth 1)", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/r/.orca/worktrees/w",
      dirs: ["/r", "/c/co"],
      realpath: (p) => p,
    });
    expect(r.command.startsWith("env OPENCODE_CONFIG_CONTENT='")).toBe(true);
    const c = configOf(r.command);
    expect(c.permission.external_directory).toEqual({
      "/r/**": "allow",
      "/c/co/**": "allow",
    });
    expect(c.permission.edit["../../../*"]).toBe("deny");
    expect(c.permission.edit["../../../../c/co/*"]).toBe("deny");
    expect(WORKER_AGENTS).toContain("spec-task");
    for (const a of WORKER_AGENTS) {
      expect(c.agent[a].permission.edit["../../../*"]).toBe("deny");
    }
    expect(r.access).toEqual({ dirs: ["/r", "/c/co"], readOnly: true });
  });

  it("emits no rule for the worktree itself or a directory inside it (Truth 2)", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/co",
      dirs: ["/co", "/co/sub", "/r"],
      realpath: (p) => p,
    });
    const c = configOf(r.command);
    expect(Object.keys(c.permission.external_directory)).toEqual(["/r/**"]);
    expect(Object.keys(c.permission.edit)).toEqual(["../r/*", "/r/*"]);
    expect(r.access?.dirs).toEqual(["/r"]);
  });

  it("placement current: the coordinator checkout is the worktree, so only the main checkout remains", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/w/orca-support",
      dirs: ["/w/orca-support", "/p/sentinal"],
      realpath: (p) => p,
    });
    expect(r.access?.dirs).toEqual(["/p/sentinal"]);
  });

  it("plain command for another agent, Windows, no dirs, or only skipped dirs", () => {
    const w = { worktree: "/r/w", realpath: (p: string) => p };
    expect(
      opencodeLaunch({ ...base, ...w, agent: "claude", dirs: ["/r"] }).command,
    ).toBe("claude");
    expect(
      opencodeLaunch({ ...base, ...w, platform: "win32", dirs: ["/r"] })
        .command,
    ).toBe("opencode");
    expect(opencodeLaunch({ ...base, ...w, dirs: null }).command).toBe(
      "opencode",
    );
    expect(opencodeLaunch({ ...base, ...w, dirs: ["/r/w"] }).command).toBe(
      "opencode",
    );
  });

  it("quotes paths containing ' $ and ! safely", () => {
    const odd = "/p/it's $HOME!";
    const r = opencodeLaunch({
      ...base,
      worktree: "/w",
      dirs: [odd],
      realpath: (p) => p,
    });
    expect(configOf(r.command).permission.external_directory).toEqual({
      [`${odd}/**`]: "allow",
    });
    expect(r.command).not.toContain("\n");
  });

  it("skips (and reports) a directory with glob characters", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/w",
      dirs: ["/p/a*b", "/r"],
      realpath: (p) => p,
    });
    expect(r.access?.dirs).toEqual(["/r"]);
    expect(r.skippedDirs).toEqual(["/p/a*b"]);
  });

  it("merges into an existing JSON OPENCODE_CONFIG_CONTENT, wrapping a string edit rule", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/r/w",
      dirs: ["/r"],
      realpath: (p) => p,
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: "x/y",
          permission: { edit: "allow", bash: "ask" },
        }),
      },
    });
    const c = configOf(r.command);
    expect(c.model).toBe("x/y");
    expect(c.permission.bash).toBe("ask");
    expect(c.permission.edit).toEqual({
      "*": "allow",
      "../*": "deny",
      "/r/*": "deny",
    });
  });

  it("skips (plain command) when the existing variable is not a JSON object", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/r/w",
      dirs: ["/r"],
      realpath: (p) => p,
      env: { OPENCODE_CONFIG_CONTENT: "not json" },
    });
    expect(r.command).toBe("opencode");
    expect(r.skipped).toContain("OPENCODE_CONFIG_CONTENT");
  });

  it("resolves symlinks before computing relative patterns (/var vs /private/var)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wa-")));
    const real = join(root, "real");
    mkdirSync(join(real, "wt"), { recursive: true });
    const link = join(root, "link");
    symlinkSync(real, link);
    const r = opencodeLaunch({
      ...base,
      worktree: join(real, "wt"),
      dirs: [link],
    });
    expect(Object.keys(configOf(r.command).permission.edit)).toEqual([
      "../*",
      `${real}/*`,
    ]);
  });
});

describe("opencodeLaunch — review fixes", () => {
  it("treats a directory named like ..cache inside the worktree as the worker's own", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/w",
      dirs: ["/w/..cache", "/r"],
      realpath: (p) => p,
    });
    expect(r.access?.dirs).toEqual(["/r"]);
  });

  it("checks glob characters on the resolved path (symlink target)", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/w",
      dirs: ["/link", "/r"],
      realpath: (p) => (p === "/link" ? "/real/a*b" : p),
    });
    expect(r.skippedDirs).toEqual(["/link"]);
    expect(r.access?.dirs).toEqual(["/r"]);
  });

  it("keeps a string permission (top level and per agent) as a catch-all rule", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/r/w",
      dirs: ["/r"],
      realpath: (p) => p,
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: "ask",
          agent: { build: { permission: "allow", model: "m" } },
        }),
      },
    });
    const c = configOf(r.command);
    expect(c.permission["*"]).toBe("ask");
    expect(c.permission.edit).toEqual({ "../*": "deny", "/r/*": "deny" });
    expect(c.agent.build.model).toBe("m");
    expect(c.agent.build.permission["*"]).toBe("allow");
    expect(c.agent.build.permission.edit).toEqual({
      "../*": "deny",
      "/r/*": "deny",
    });
  });
});

describe("opencodeLaunch — OpenCode 2 (spike F13: edit rules match the absolute realpath)", () => {
  it("adds absolute realpath denies beside the relative ones, top level and for every agent", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/r/.orca/worktrees/w",
      dirs: ["/r", "/c/co"],
      realpath: (p) => p,
    });
    const c = configOf(r.command);
    const expected = {
      "../../../*": "deny",
      "/r/*": "deny",
      "../../../../c/co/*": "deny",
      "/c/co/*": "deny",
    };
    expect(c.permission.edit).toEqual(expected);
    for (const a of WORKER_AGENTS) {
      expect(c.agent[a].permission.edit).toEqual(expected);
    }
  });

  it("denies the coordinator checkout by its realpath, never the symlinked form (/var vs /private/var)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wa2-")));
    const coord = join(root, "coord");
    mkdirSync(join(root, "wt"), { recursive: true });
    mkdirSync(coord);
    const link = join(root, "coord-link");
    symlinkSync(coord, link);
    const c = configOf(
      opencodeLaunch({ ...base, worktree: join(root, "wt"), dirs: [link] })
        .command,
    );
    expect(c.permission.edit[`${coord}/*`]).toBe("deny");
    expect(c.permission.edit[`${link}/*`]).toBeUndefined();
    expect(c.permission.edit["../coord/*"]).toBe("deny");
  });
});

// Scratch dirs (2026-11-09): workers stalled on "Access external directory /tmp".
describe("workerScratchDirs + opencodeLaunch scratch", () => {
  it("defaults to /tmp and the OS temp dir, literal and real forms, deduped", () => {
    const real = (p: string) => (p === "/tmp" ? "/private/tmp" : p);
    expect(workerScratchDirs({}, "/var/folders/T", real)).toEqual([
      "/tmp",
      "/private/tmp",
      "/var/folders/T",
    ]);
  });

  it("adds SENTINAL_ORCA_WORKER_SCRATCH_DIRS entries and is [] when none", () => {
    const id = (p: string) => p;
    expect(
      workerScratchDirs(
        { SENTINAL_ORCA_WORKER_SCRATCH_DIRS: "/scratch, rel" },
        "/t",
        id,
      ),
    ).toEqual(["/tmp", "/t", "/scratch"]);
    expect(
      workerScratchDirs(
        { SENTINAL_ORCA_WORKER_SCRATCH_DIRS: "none" },
        "/t",
        id,
      ),
    ).toEqual([]);
  });

  it("allows scratch dirs without a prompt and never denies edits there", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/r/.orca/worktrees/w",
      dirs: ["/r"],
      scratch: ["/tmp", "/private/tmp"],
      realpath: (p) => p,
    });
    const c = configOf(r.command);
    expect(c.permission.external_directory["/tmp/**"]).toBe("allow");
    expect(c.permission.external_directory["/private/tmp/**"]).toBe("allow");
    const denies = Object.keys(c.permission.edit);
    expect(denies.some((k) => k.includes("tmp"))).toBe(false);
    expect(r.access).toEqual({
      dirs: ["/r"],
      readOnly: true,
      scratch: ["/tmp", "/private/tmp"],
    });
  });

  it("uses the inline config for scratch dirs even with no checkout dirs to grant", () => {
    const r = opencodeLaunch({
      ...base,
      worktree: "/co",
      dirs: ["/co"],
      scratch: ["/tmp"],
      realpath: (p) => p,
    });
    expect(configOf(r.command).permission.external_directory).toEqual({
      "/tmp/**": "allow",
    });
  });
});
