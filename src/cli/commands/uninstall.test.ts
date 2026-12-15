/**
 * Uninstall Command Tests
 *
 * Tests the detection helper and preserveBinary flag behavior.
 * Uses tmpdir-based paths to avoid touching real installations.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { join } from "node:path";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { detectInstalledTargets, cleanupOpenCodeConfig } from "./uninstall.js";
import { MCP_SERVERS_OPENCODE } from "./install-constants.js";
import { uninstallOpenCode } from "./uninstall-opencode.js";

describe("detectInstalledTargets", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should detect no installations when dirs are empty", () => {
    const result = detectInstalledTargets({
      marketplaceDir: join(tmpDir, "no-such-dir"),
      xdgConfig: tmpDir,
    });
    expect(result.claude).toBe(false);
    expect(result.opencode).toBe(false);
  });

  it("should detect Claude Code when marketplace dir exists", () => {
    const marketplaceDir = join(tmpDir, "marketplace");
    mkdirSync(marketplaceDir, { recursive: true });

    const result = detectInstalledTargets({
      marketplaceDir,
      xdgConfig: tmpDir,
    });
    expect(result.claude).toBe(true);
    expect(result.opencode).toBe(false);
  });

  it("should detect OpenCode when plugin file exists", () => {
    const pluginsDir = join(tmpDir, "opencode", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(join(pluginsDir, "sentinal.mjs"), "// plugin", "utf-8");

    const result = detectInstalledTargets({
      marketplaceDir: join(tmpDir, "no-such-dir"),
      xdgConfig: tmpDir,
    });
    expect(result.claude).toBe(false);
    expect(result.opencode).toBe(true);
  });

  it("should detect OpenCode when agent files exist", () => {
    const agentsDir = join(tmpDir, "opencode", "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "plan-reviewer.md"), "# Agent", "utf-8");

    const result = detectInstalledTargets({
      marketplaceDir: join(tmpDir, "no-such-dir"),
      xdgConfig: tmpDir,
    });
    expect(result.opencode).toBe(true);
  });

  it("should detect OpenCode when skill dirs exist", () => {
    const skillDir = join(tmpDir, "opencode", "skills", "spec-plan");
    mkdirSync(skillDir, { recursive: true });

    const result = detectInstalledTargets({
      marketplaceDir: join(tmpDir, "no-such-dir"),
      xdgConfig: tmpDir,
    });
    expect(result.opencode).toBe(true);
  });

  it("should detect both when both artifact types exist", () => {
    const marketplaceDir = join(tmpDir, "marketplace");
    mkdirSync(marketplaceDir, { recursive: true });

    const pluginsDir = join(tmpDir, "opencode", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(join(pluginsDir, "sentinal.mjs"), "// plugin", "utf-8");

    const result = detectInstalledTargets({
      marketplaceDir,
      xdgConfig: tmpDir,
    });
    expect(result.claude).toBe(true);
    expect(result.opencode).toBe(true);
  });

  it("should detect OpenCode via .ts plugin variant", () => {
    const pluginsDir = join(tmpDir, "opencode", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(join(pluginsDir, "sentinal.ts"), "// plugin", "utf-8");

    const result = detectInstalledTargets({
      marketplaceDir: join(tmpDir, "no-such-dir"),
      xdgConfig: tmpDir,
    });
    expect(result.opencode).toBe(true);
  });
});

// ─── cleanupOpenCodeConfig tests ────────────────────────────────────────────

describe("cleanupOpenCodeConfig", () => {
  it("removes sentinal permission keys (skill, plan edit globs)", () => {
    const config: Record<string, unknown> = {
      permission: {
        skill: { "*": "allow", "spec-*": "allow" },
        edit: {
          "*": "ask",
          "docs/plans/*.md": "allow",
          "docs/plans/**/*.md": "allow",
        },
      },
    };
    const result = cleanupOpenCodeConfig(config);
    expect(result.permission).toBeUndefined();
  });

  it("preserves user-added permission keys", () => {
    const config: Record<string, unknown> = {
      permission: {
        // Customised (missing "spec-*") — value-matching keeps it (M7b)
        skill: { "*": "allow" },
        edit: {
          "*": "ask",
          "docs/plans/*.md": "allow",
          "src/custom/**": "allow",
        },
      },
    };
    const result = cleanupOpenCodeConfig(config);
    expect(result.permission).toBeDefined();
    const perm = result.permission as Record<string, unknown>;
    expect(perm.skill).toEqual({ "*": "allow" });
    expect(perm.edit).toEqual({ "*": "ask", "src/custom/**": "allow" });
  });

  it("removes reviewer task keys but NEVER touches explore/general (M7b)", () => {
    const config: Record<string, unknown> = {
      agent: {
        build: {
          permission: {
            task: {
              "*": "ask",
              "plan-reviewer": "allow",
              "spec-reviewer": "allow",
              explore: "allow",
              general: "allow",
            },
            edit: { "*": "allow" },
          },
        },
      },
    };
    const result = cleanupOpenCodeConfig(config);
    // Generic names (explore/general) are never attributed to Sentinal, so
    // the task block — and with it the agent — survives the uninstall.
    const permission = (result.agent as Record<string, Record<string, unknown>>)
      .build.permission as Record<string, unknown>;
    expect(permission.task).toEqual({
      "*": "ask",
      explore: "allow",
      general: "allow",
    });
    expect(permission.edit).toBeUndefined(); // shipped default → removed
  });

  it("preserves user-added agent task keys", () => {
    const config: Record<string, unknown> = {
      agent: {
        build: {
          permission: {
            task: {
              "*": "ask",
              "plan-reviewer": "allow",
              "custom-agent": "allow",
            },
          },
        },
      },
    };
    const result = cleanupOpenCodeConfig(config);
    const build = (result.agent as Record<string, Record<string, unknown>>)
      ?.build;
    const task = (build?.permission as Record<string, unknown>)?.task as Record<
      string,
      string
    >;
    expect(task["plan-reviewer"]).toBeUndefined();
    expect(task["custom-agent"]).toBe("allow");
    expect(task["*"]).toBe("ask");
  });

  it("cleans up docs/plans/*.json edit entries", () => {
    const config: Record<string, unknown> = {
      agent: {
        plan: {
          permission: {
            task: { "*": "ask", "plan-reviewer": "allow" },
            edit: {
              "*": "ask",
              "docs/plans/*.md": "allow",
              "docs/plans/**/*.md": "allow",
              "docs/plans/*.json": "allow",
            },
          },
        },
      },
    };
    const result = cleanupOpenCodeConfig(config);
    expect(result.agent).toBeUndefined();
  });

  it("removes sentinal MCP keys at their shipped default values", () => {
    const clone = (v: unknown) => JSON.parse(JSON.stringify(v));
    const config: Record<string, unknown> = {
      mcp: {
        context7: clone(MCP_SERVERS_OPENCODE.context7),
        "web-search": clone(MCP_SERVERS_OPENCODE["web-search"]),
        // sentinal is force-managed: removed regardless of value
        sentinal: { type: "local", command: ["/some/old/bin", "mcp-server"] },
        "custom-mcp": {},
      },
    };
    const result = cleanupOpenCodeConfig(config);
    expect(result.mcp).toEqual({ "custom-mcp": {} });
  });

  it("removes sentinal plugin entries from plugin array", () => {
    const config: Record<string, unknown> = {
      plugin: ["./plugins/sentinal.mjs", "custom-plugin"],
    };
    const result = cleanupOpenCodeConfig(config);
    expect(result.plugin).toEqual(["custom-plugin"]);
  });
});

describe("cleanupOpenCodeConfig — roundtrip with deepMergeAdditive", () => {
  it("install then uninstall leaves only user keys", async () => {
    const { deepMergeAdditive } = await import("./install.js");

    const userConfig: Record<string, unknown> = {
      plugin: ["custom-plugin"],
      mcp: { "custom-mcp": { type: "local" } },
      permission: { edit: { "*": "ask", "src/**": "allow" } },
      agent: {
        build: {
          permission: { task: { "*": "ask", "custom-agent": "allow" } },
        },
      },
    };

    const sentinalPermission = {
      skill: { "*": "allow", "spec-*": "allow" },
      edit: {
        "*": "ask",
        "docs/plans/*.md": "allow",
        "docs/plans/**/*.md": "allow",
      },
    };
    const sentinalAgent = {
      build: {
        permission: {
          task: {
            "*": "ask",
            "plan-reviewer": "allow",
            "spec-reviewer": "allow",
            explore: "allow",
            general: "allow",
          },
          edit: { "*": "allow" },
        },
      },
      plan: {
        permission: {
          task: {
            "*": "ask",
            "plan-reviewer": "allow",
            "spec-reviewer": "allow",
            explore: "allow",
            general: "allow",
          },
          edit: {
            "*": "ask",
            "docs/plans/*.md": "allow",
            "docs/plans/**/*.md": "allow",
          },
        },
      },
    };

    const afterInstall: Record<string, unknown> = {
      ...userConfig,
      plugin: [...(userConfig.plugin as string[]), "./plugins/sentinal.mjs"],
      permission: deepMergeAdditive(
        userConfig.permission as Record<string, unknown>,
        sentinalPermission,
      ),
      agent: deepMergeAdditive(
        userConfig.agent as Record<string, unknown>,
        sentinalAgent,
      ),
    };

    const afterUninstall = cleanupOpenCodeConfig(afterInstall);

    expect(afterUninstall.plugin).toEqual(["custom-plugin"]);
    expect(
      (afterUninstall.permission as Record<string, unknown>)?.edit,
    ).toEqual({ "*": "ask", "src/**": "allow" });
    const buildTask = (
      (afterUninstall.agent as Record<string, Record<string, unknown>>)?.build
        ?.permission as Record<string, unknown>
    )?.task as Record<string, string>;
    expect(buildTask?.["custom-agent"]).toBe("allow");
    expect(buildTask?.["plan-reviewer"]).toBeUndefined();
    // explore/general are never touched (M7b) — the plan agent's task block
    // (and with it the agent entry) survives the uninstall.
    const planTask = (
      (afterUninstall.agent as Record<string, Record<string, unknown>>)?.plan
        ?.permission as Record<string, unknown>
    )?.task as Record<string, string>;
    expect(planTask).toEqual({
      "*": "ask",
      explore: "allow",
      general: "allow",
    });
  });
});

// ─── OpenCode 2 plugin directory (Task 8) ───────────────────────────────────

describe("uninstallOpenCode — V1 + V2 plugin artifacts", () => {
  let tmpDir: string;
  const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    process.env.XDG_CONFIG_HOME = tmpDir;
  });

  afterEach(() => {
    if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function seed(extra?: string): string {
    const pluginsDir = join(tmpDir, "opencode", "plugins");
    mkdirSync(join(pluginsDir, "sentinal"), { recursive: true });
    writeFileSync(join(pluginsDir, "sentinal.mjs"), "// v1");
    writeFileSync(join(pluginsDir, "sentinal", "index.js"), "// v2");
    writeFileSync(
      join(pluginsDir, "sentinal", "package.json"),
      '{"name":"sentinal","type":"module"}',
    );
    if (extra) writeFileSync(join(pluginsDir, "sentinal", extra), "user");
    return pluginsDir;
  }

  it("detects OpenCode from the V2 plugin directory alone", () => {
    const pluginsDir = join(tmpDir, "opencode", "plugins", "sentinal");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(join(pluginsDir, "index.js"), "// v2");
    const result = detectInstalledTargets({
      marketplaceDir: join(tmpDir, "no-such-dir"),
      xdgConfig: tmpDir,
    });
    expect(result.opencode).toBe(true);
  });

  it("removes both the .mjs and the plugins/sentinal/ directory", async () => {
    const pluginsDir = seed();
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await uninstallOpenCode({ preserveBinary: true });
    } finally {
      logSpy.mockRestore();
    }
    expect(existsSync(join(pluginsDir, "sentinal.mjs"))).toBe(false);
    expect(existsSync(join(pluginsDir, "sentinal"))).toBe(false);
  });

  it("refuses to delete a plugins/sentinal/ directory with unexpected files", async () => {
    const pluginsDir = seed("mine.js");
    const lines: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...a) => {
      lines.push(a.join(" "));
    });
    try {
      await uninstallOpenCode({ preserveBinary: true });
    } finally {
      logSpy.mockRestore();
    }
    expect(existsSync(join(pluginsDir, "sentinal.mjs"))).toBe(false);
    expect(existsSync(join(pluginsDir, "sentinal", "index.js"))).toBe(true);
    expect(existsSync(join(pluginsDir, "sentinal", "mine.js"))).toBe(true);
    expect(lines.join("\n")).toContain("mine.js");
  });
});
