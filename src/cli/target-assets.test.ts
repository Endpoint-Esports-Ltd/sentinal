/**
 * Target Asset Structural Tests — cross-target namespace leakage guard.
 *
 * Sentinal ships as extensions for two AI assistants (Claude Code and
 * OpenCode) with DIFFERENT agent-resolution conventions:
 *
 *   - **Claude Code** installs as a plugin via the `sentinal-marketplace`,
 *     and its plugin system namespaces everything as `sentinal:<name>`.
 *     Skills, commands, and sub-agents are all referenced as
 *     `sentinal:plan-reviewer`, `Skill(skill="sentinal:spec-implement")`,
 *     `/sentinal:spec`, etc.
 *
 *   - **OpenCode** installs as a flat directory under
 *     `~/.config/opencode/{agents,skills,commands,rules}` with NO
 *     namespacing. Agents are resolved by the bare filename of files in
 *     `targets/opencode/agents/*.md` — e.g., `plan-reviewer.md` is
 *     invoked as `Task(subagent_type="plan-reviewer")`.
 *
 * Because the two targets are mirrored via mass copy (see commit
 * `999cc5f`), it's easy for Claude-specific namespace prefixes to leak
 * into OpenCode files. This test walks every `.md` under
 * `targets/opencode/` and fails if any reference the `sentinal:`-
 * prefixed reviewer agents. If a future refactor reintroduces the leak,
 * this test catches it immediately.
 *
 * The preservation assertions at the bottom check the opposite
 * direction: Claude Code files MUST retain the `sentinal:` prefix.
 */

import { describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const OPENCODE_DIR = join(REPO_ROOT, "targets", "opencode");
const CLAUDE_DIR = join(REPO_ROOT, "targets", "claude-code");

function walkMarkdown(dir: string): string[] {
  const results: string[] = [];
  function walk(d: string): void {
    for (const entry of readdirSync(d)) {
      const full = join(d, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile() && entry.endsWith(".md")) {
        results.push(full);
      }
    }
  }
  walk(dir);
  return results;
}

describe("target asset namespace parity", () => {
  describe("targets/opencode/ — must NOT contain Claude Code namespace prefixes", () => {
    it("no .md file under targets/opencode/ references 'sentinal:plan-reviewer'", () => {
      const offenders: Array<{ file: string; lines: number[] }> = [];
      for (const file of walkMarkdown(OPENCODE_DIR)) {
        const content = readFileSync(file, "utf-8");
        if (!content.includes("sentinal:plan-reviewer")) continue;
        const lines: number[] = [];
        content.split("\n").forEach((line, idx) => {
          if (line.includes("sentinal:plan-reviewer")) lines.push(idx + 1);
        });
        offenders.push({
          file: file.replace(REPO_ROOT + "/", ""),
          lines,
        });
      }
      if (offenders.length > 0) {
        const report = offenders
          .map((o) => `  ${o.file}: lines ${o.lines.join(", ")}`)
          .join("\n");
        throw new Error(
          `OpenCode files must not reference 'sentinal:plan-reviewer' — ` +
            `that prefix is a Claude Code plugin namespace. OpenCode resolves ` +
            `agents by bare filename (see targets/opencode/agents/plan-reviewer.md). ` +
            `Use bare 'plan-reviewer' instead.\n\nOffenders:\n${report}`,
        );
      }
      expect(offenders).toEqual([]);
    });

    it("no .md file under targets/opencode/ references 'sentinal:spec-reviewer'", () => {
      const offenders: Array<{ file: string; lines: number[] }> = [];
      for (const file of walkMarkdown(OPENCODE_DIR)) {
        const content = readFileSync(file, "utf-8");
        if (!content.includes("sentinal:spec-reviewer")) continue;
        const lines: number[] = [];
        content.split("\n").forEach((line, idx) => {
          if (line.includes("sentinal:spec-reviewer")) lines.push(idx + 1);
        });
        offenders.push({
          file: file.replace(REPO_ROOT + "/", ""),
          lines,
        });
      }
      if (offenders.length > 0) {
        const report = offenders
          .map((o) => `  ${o.file}: lines ${o.lines.join(", ")}`)
          .join("\n");
        throw new Error(
          `OpenCode files must not reference 'sentinal:spec-reviewer' — ` +
            `that prefix is a Claude Code plugin namespace. OpenCode resolves ` +
            `agents by bare filename (see targets/opencode/agents/spec-reviewer.md). ` +
            `Use bare 'spec-reviewer' instead.\n\nOffenders:\n${report}`,
        );
      }
      expect(offenders).toEqual([]);
    });
  });

  describe("targets/claude-code/settings.json — required config keys", () => {
    const settingsPath = join(CLAUDE_DIR, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));

    it("statusLine.refreshInterval === 30", () => {
      expect(settings.statusLine?.refreshInterval).toBe(30);
    });

    it("plansDirectory === 'docs/plans'", () => {
      expect(settings.plansDirectory).toBe("docs/plans");
    });

    it("env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS === '10000'", () => {
      expect(settings.env?.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS).toBe(
        "10000",
      );
    });
  });

  /**
   * ⛔ A plugin-root `settings.json` is NOT a configuration channel.
   *
   * Claude Code reads exactly two keys out of it — `agent` and
   * `subagentStatusLine`:
   *
   * > | **Settings** | `settings.json` | Default configuration applied when the
   * > plugin is enabled. Only the `agent` and `subagentStatusLine` keys are
   * > supported |
   * >
   * > — docs.claude.com/en/docs/claude-code/plugins-reference,
   * >   *File locations reference* (re-verified 2026-08-20)
   *
   * Everything else in that file is **inert**: it satisfies a presence test
   * while changing nothing at runtime. Corroborating code evidence:
   * `configureStatusline()` (`commands/install-claude.ts`) exists precisely
   * because the plugin file's `statusLine` key does not apply — Sentinal has
   * to write the statusline into the user's own `~/.claude/settings.json`.
   * That is exactly the behaviour the two-key allowlist predicts.
   *
   * Nothing in `src/` reads this file. The installer writes it verbatim to
   * `<pluginDir>/settings.json` and never merges it into `~/.claude/settings.json`.
   *
   * This test is a **ratchet**, not an endorsement. The retained keys below
   * are knowingly inert and kept only because removing them would silently
   * revert in-flight work in `docs/plans/2026-04-20-claude-opencode-changelog-audit-phase-1.md`.
   * `permissions` was REMOVED (2026-08-20): a ~45-entry `allow` list containing
   * a bare `"Bash"` and `Bash(rm:*)` reads as a shipped security posture and
   * is not one. Its content now lives in the README as a snippet for the
   * user's OWN `~/.claude/settings.json`, which is where it takes effect.
   */
  describe("targets/claude-code/settings.json — no NEW inert keys", () => {
    const settings = JSON.parse(
      readFileSync(join(CLAUDE_DIR, "settings.json"), "utf-8"),
    ) as Record<string, unknown>;

    /** The only keys Claude Code actually honours in a plugin settings.json. */
    const EFFECTIVE_KEYS = ["agent", "subagentStatusLine"];

    /** Inert, knowingly retained. Do not extend this list — see the doc block. */
    const KNOWN_INERT_KEYS = [
      "env",
      "plansDirectory",
      "statusLine",
      "alwaysThinkingEnabled",
      "respectGitignore",
      "spinnerTipsOverride",
    ];

    it("does not ship a `permissions` block (inert here; belongs in the user's own settings.json)", () => {
      expect(
        settings.permissions,
        "targets/claude-code/settings.json declares `permissions`, but Claude " +
          "Code ignores every key of a plugin settings.json except `agent` and " +
          "`subagentStatusLine`. A permission allowlist here grants nothing and " +
          "misrepresents Sentinal's security posture. Document it as a snippet " +
          "for the user's ~/.claude/settings.json instead.",
      ).toBeUndefined();
    });

    it("introduces no key outside the two-key allowlist beyond the known-inert set", () => {
      const unexpected = Object.keys(settings).filter(
        (k) => !EFFECTIVE_KEYS.includes(k) && !KNOWN_INERT_KEYS.includes(k),
      );
      expect(
        unexpected,
        `New key(s) in targets/claude-code/settings.json that Claude Code will ` +
          `IGNORE: ${unexpected.join(", ")}. Only \`agent\` and ` +
          `\`subagentStatusLine\` take effect from a plugin-root settings.json ` +
          `(plugins reference, File locations reference). If you need this ` +
          `setting to apply, write it into the user's ~/.claude/settings.json ` +
          `the way configureStatusline() does, or document it as a snippet.`,
      ).toEqual([]);
    });
  });

  describe("targets/claude-code/hooks/hooks.json — once:true on session-init hooks", () => {
    const hooksPath = join(CLAUDE_DIR, "hooks", "hooks.json");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf-8"));
    const sessionStartHooks = hooks.hooks?.SessionStart ?? [];

    // After the Phase 4 args-exec-form migration, command is "sentinal" and the
    // hook name appears in the args array — match on args instead of command.
    function matchesHookName(
      name: string,
      item: Record<string, unknown>,
    ): boolean {
      const args = item.args as string[] | undefined;
      if (args) return args.some((a) => a.includes(name));
      return (item.command as string | undefined)?.includes(name) ?? false;
    }

    it("memory-restore SessionStart entry has once: true", () => {
      const entry = sessionStartHooks.find((h: Record<string, unknown>) =>
        (h.hooks as Array<Record<string, unknown>>)?.some((i) =>
          matchesHookName("memory-restore", i),
        ),
      );
      expect(entry?.once).toBe(true);
    });

    it("session-start SessionStart entry has once: true", () => {
      const entry = sessionStartHooks.find((h: Record<string, unknown>) =>
        (h.hooks as Array<Record<string, unknown>>)?.some((i) =>
          matchesHookName("session-start", i),
        ),
      );
      expect(entry?.once).toBe(true);
    });

    it("post-compact-restore SessionStart entry does NOT have once: true", () => {
      const entry = sessionStartHooks.find((h: Record<string, unknown>) =>
        (h.hooks as Array<Record<string, unknown>>)?.some((i) =>
          matchesHookName("post-compact-restore", i),
        ),
      );
      expect(entry?.once).toBeUndefined();
    });
  });

  describe("embedded OpenCode plugin — must be self-contained (no bare external imports)", () => {
    // Root cause guard for the 2026-06-10 Linux startup failure: the plugin
    // bundle shipped with `--external zod`, leaving bare `from "zod"` imports
    // in sentinal.mjs. Bun only auto-installs such imports when the loading
    // directory has NO node_modules/lockfile; machines with deps in
    // ~/.config/opencode/ (e.g. other plugins) get `Cannot find package 'zod'`
    // at import time, which kills OpenCode with "Unexpected server error"
    // BEFORE any logging. The shipped plugin must never bare-import anything
    // except node: builtins. (bun:sqlite / sqlite-vec / @xenova/transformers
    // stay external in build flags but must not be reachable from the
    // plugin's import graph either.)
    const FORBIDDEN_SPECIFIERS = [
      "zod",
      "bun:sqlite",
      "sqlite-vec",
      "@xenova/transformers",
      // Retrieval core embedder (v3) and its native runtime: resolved at
      // runtime by src/memory/native-deps.ts, never part of a plugin bundle.
      "@huggingface/transformers",
      "onnxruntime-node",
    ];

    it("EMBEDDED_OPENCODE_PLUGIN contains no bare imports of zod or native externals", async () => {
      const { EMBEDDED_OPENCODE_PLUGIN } = await import("./embedded-assets.js");
      const offenders: string[] = [];
      for (const spec of FORBIDDEN_SPECIFIERS) {
        const escaped = spec.replace(/[/@:]/g, (c) => `\\${c}`);
        const patterns = [
          new RegExp(`from\\s*["']${escaped}["']`),
          new RegExp(`require\\(\\s*["']${escaped}["']\\s*\\)`),
          new RegExp(`import\\(\\s*["']${escaped}["']\\s*\\)`),
        ];
        for (const re of patterns) {
          const m = EMBEDDED_OPENCODE_PLUGIN.match(re);
          if (m) offenders.push(`${spec} (${m[0]})`);
        }
      }
      if (offenders.length > 0) {
        throw new Error(
          `Embedded OpenCode plugin bundle has bare external imports that ` +
            `crash OpenCode at plugin load on machines where the import ` +
            `cannot resolve from ~/.config/opencode/ (no Bun auto-install ` +
            `when node_modules/lockfile present):\n  ${offenders.join("\n  ")}\n` +
            `Fix: ensure these are bundled (remove from --external in ` +
            `scripts/build-opencode.mjs) or unreachable from the plugin graph, ` +
            `then run 'bun run embed-assets'.`,
        );
      }
      expect(offenders).toEqual([]);
    });

    // The OpenCode 2 bundle (plugins/sentinal/index.js) is loaded from a
    // plugin DIRECTORY with no node_modules of its own, so the same rule
    // applies — plus `@opencode/*`: the V2 adapter uses `@opencode/plugin`
    // for TYPES only (`Plugin.define` is the identity function). A runtime
    // import would fail to resolve from ~/.config/opencode/plugins/sentinal/.
    it("EMBEDDED_OPENCODE_PLUGIN_V2 contains no bare imports of zod, @opencode/* or native externals", async () => {
      const { EMBEDDED_OPENCODE_PLUGIN_V2 } =
        await import("./embedded-assets.js");
      expect(EMBEDDED_OPENCODE_PLUGIN_V2.length).toBeGreaterThan(0);
      const offenders: string[] = [];
      const exact = FORBIDDEN_SPECIFIERS.map((s) =>
        s.replace(/[/@:]/g, (c) => `\\${c}`),
      );
      // Prefix match: any `@opencode/<pkg>` subpath is forbidden.
      const specs = [
        ...exact.map((e) => `${e}["']`),
        `\\@opencode\\/[^"']*["']`,
      ];
      for (const spec of specs) {
        const patterns = [
          new RegExp(`from\\s*["']${spec}`),
          new RegExp(`require\\(\\s*["']${spec}\\s*\\)`),
          new RegExp(`import\\(\\s*["']${spec}\\s*\\)`),
        ];
        for (const re of patterns) {
          const m = EMBEDDED_OPENCODE_PLUGIN_V2.match(re);
          if (m) offenders.push(m[0]);
        }
      }
      expect(offenders).toEqual([]);
    });

    it("EMBEDDED_OPENCODE_PLUGIN_V2_PACKAGE_JSON is the verified plugin-directory manifest (no exports)", async () => {
      const { EMBEDDED_OPENCODE_PLUGIN_V2_PACKAGE_JSON } =
        await import("./embedded-assets.js");
      expect(JSON.parse(EMBEDDED_OPENCODE_PLUGIN_V2_PACKAGE_JSON)).toEqual({
        name: "sentinal",
        type: "module",
      });
    });
  });

  // ── Version identity in the OpenCode bundle (issue #9) ──────────────────
  //
  // The shipped plugin bundles src/sidecar/version.ts, whose FIRST resolution
  // step is the `__SENTINAL_VERSION__` build define. `build:cli` passes it;
  // `build:opencode` did NOT. The bundle's package.json fallback then resolves
  // relative to ~/.config/opencode/plugins/, finds nothing, and returns
  // "0.0.0" — producing 36 occurrences of
  //   "client: version mismatch — sidecar is v1.36.3 but this client is v0.0.0"
  // in a single real sidecar.log. A permanent false alarm makes a GENUINE
  // version skew unnoticeable, which is the actual cost.
  //
  // Second failure (1.38.0 shipped a plugin reporting "1.37.1"): the define
  // read package.json, but semantic-release runs release-build.mjs BEFORE
  // @semantic-release/npm bumps package.json. The previous test compared the
  // bundle against package.json — the same stale source — so it could never
  // catch that. The version is now an explicit argument to
  // scripts/build-opencode.mjs, and this test proves the argument (and only
  // the argument) is what gets baked in.
  describe("OpenCode plugin bundle — version must be baked in", () => {
    const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "build-opencode.mjs");

    it("build:opencode routes through scripts/build-opencode.mjs with the package.json version", () => {
      const pkg = JSON.parse(
        readFileSync(join(REPO_ROOT, "package.json"), "utf-8"),
      ) as { scripts: Record<string, string> };
      const script = pkg.scripts["build:opencode"];
      expect(script).toContain("scripts/build-opencode.mjs");
      expect(script).toContain("require('./package.json').version");
      // No POSIX-only default expansion inside a package.json script.
      expect(script).not.toContain(":-");
    });

    it("a build for version 9.9.9-test bakes exactly 9.9.9-test into getSentinalVersion", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinal-oc-version-"));
      try {
        const outfile = join(dir, "sentinal.mjs");
        const build = Bun.spawnSync(
          [process.execPath, BUILD_SCRIPT, "9.9.9-test", outfile],
          { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
        );
        expect(build.stderr.toString()).not.toContain("error:");
        expect(build.exitCode).toBe(0);
        const bundle = readFileSync(outfile, "utf-8");

        // Execute the bundle's own getSentinalVersion (not a substring match):
        // with the define applied its first statement returns the literal.
        const m = bundle.match(
          /function getSentinalVersion\(\) \{[\s\S]*?\n\}/,
        );
        expect(m).not.toBeNull();
        // The package.json fallback references import.meta (module-only
        // syntax); point it at a nonexistent path so, were the define missing,
        // it would evaluate to the "0.0.0" fallback rather than fail to parse.
        const fn = m![0].replace(
          /import\.meta\.url/g,
          '"file:///nonexistent/x.js"',
        );
        const run = new Function(
          "cached2",
          "__require",
          `${fn}\nreturn getSentinalVersion();`,
        );
        expect(run(null, require)).toBe("9.9.9-test");

        const { readBakedVersion } = (await import(BUILD_SCRIPT)) as {
          readBakedVersion: (text: string) => string | null;
        };
        expect(readBakedVersion(bundle)).toBe("9.9.9-test");

        // Purity: same externals as before — no bare zod import leaks in.
        expect(bundle).not.toMatch(/from\s+["']zod["']/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it("a V2 build for version 9.9.9-test bakes exactly 9.9.9-test and writes the plugin-directory package.json", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinal-oc2-version-"));
      try {
        const outfile = join(dir, "sentinal-v2", "index.js");
        const { buildOpencodeV2, readBakedVersion } = (await import(
          BUILD_SCRIPT
        )) as {
          buildOpencodeV2: (version: string, outfile: string) => void;
          readBakedVersion: (text: string) => string | null;
        };
        buildOpencodeV2("9.9.9-test", outfile);
        const bundle = readFileSync(outfile, "utf-8");
        expect(readBakedVersion(bundle)).toBe("9.9.9-test");
        expect(bundle).not.toMatch(/from\s+["']zod["']/);
        expect(bundle).not.toMatch(/from\s*["']@opencode\//);
        const manifest = JSON.parse(
          readFileSync(join(dir, "sentinal-v2", "package.json"), "utf-8"),
        );
        expect(manifest).toEqual({ name: "sentinal", type: "module" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it("shippedPluginPaths() lists the V1 bundle, the V2 bundle and the embedded copy", async () => {
      const { shippedPluginPaths } = (await import(BUILD_SCRIPT)) as {
        shippedPluginPaths: () => string[];
      };
      const paths = shippedPluginPaths();
      expect(paths).toContain(
        join(REPO_ROOT, "targets/opencode/dist/sentinal.mjs"),
      );
      expect(paths).toContain(
        join(REPO_ROOT, "targets/opencode/dist/sentinal-v2/index.js"),
      );
      expect(paths).toContain(join(REPO_ROOT, "src/cli/embedded-assets.ts"));
    });

    it("build-opencode.mjs refuses to build without an explicit version", () => {
      const run = Bun.spawnSync([process.execPath, BUILD_SCRIPT], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain("Usage");
    });

    it("release-build.mjs and pre-release.mjs build the plugin with an explicit version and verify it", () => {
      for (const name of ["release-build.mjs", "pre-release.mjs"]) {
        const src = readFileSync(join(REPO_ROOT, "scripts", name), "utf-8");
        // Must not go through package.json's (possibly stale) version.
        expect(src).not.toContain("bun run build:opencode");
        expect(src).toContain("./build-opencode.mjs");
        expect(src).toMatch(/buildOpencode\(\s*version/);
        expect(src).toMatch(/verifyBakedVersion\(\s*version/);
        // The OpenCode 2 bundle is built with the same explicit version,
        // before embedding (embed-assets.mjs requires it).
        const v2 = src.search(/buildOpencodeV2\(\s*version/);
        expect(v2).toBeGreaterThan(-1);
        expect(v2).toBeLessThan(src.search(/scripts\/embed-assets\.mjs/));
      }
    });

    // D6 (docs/plans/2026-09-28-deferred-items.md): the Claude Code manifest
    // carries the release version. embed-assets copies plugin.json verbatim
    // into EMBEDDED_CC_PLUGIN_JSON, so the bake MUST precede it.
    it("release-build.mjs and pre-release.mjs bake plugin.json before embedding, then verify it", () => {
      for (const name of ["release-build.mjs", "pre-release.mjs"]) {
        const src = readFileSync(join(REPO_ROOT, "scripts", name), "utf-8");
        expect(src).toContain("./cc-plugin-version.mjs");
        const bake = src.search(
          /bakePluginVersion\(\s*CC_PLUGIN_JSON,\s*version\s*\)/,
        );
        const build = src.search(/buildOpencode\(\s*version/);
        const embed = src.search(/scripts\/embed-assets\.mjs/);
        const verify = src.search(/verifyPluginVersion\(\s*version/);
        expect(bake).toBeGreaterThan(-1);
        expect(bake).toBeLessThan(build);
        expect(bake).toBeLessThan(embed);
        expect(verify).toBeGreaterThan(embed);
      }
    });

    it("release-build.mjs fails the release when plugin.json lacks the version", () => {
      const src = readFileSync(
        join(REPO_ROOT, "scripts", "release-build.mjs"),
        "utf-8",
      );
      expect(src).toMatch(
        /pluginProblems\s*=\s*verifyPluginVersion\(version[\s\S]*?if \(pluginProblems\.length > 0\)[\s\S]*?process\.exit\(1\)/,
      );
    });

    it("@semantic-release/git commits the baked plugin.json", () => {
      const rc = JSON.parse(
        readFileSync(join(REPO_ROOT, ".releaserc.json"), "utf-8"),
      ) as { plugins: unknown[] };
      const git = rc.plugins.find(
        (p) => Array.isArray(p) && p[0] === "@semantic-release/git",
      ) as [string, { assets: string[] }];
      expect(git[1].assets).toContain(
        "targets/claude-code/.claude-plugin/plugin.json",
      );
    });

    it("committed plugin.json carries package.json's version (a local pre-release leaves no diff)", () => {
      const pkg = JSON.parse(
        readFileSync(join(REPO_ROOT, "package.json"), "utf-8"),
      ) as { version: string };
      const manifest = JSON.parse(
        readFileSync(
          join(CLAUDE_DIR, ".claude-plugin", "plugin.json"),
          "utf-8",
        ),
      ) as { version: string };
      expect(manifest.version).toBe(pkg.version);
    });
  });

  describe("targets/opencode/skills/ — every SKILL.md must have valid OpenCode skill frontmatter", () => {
    // Root cause guard for the 2026-07-18 master-workflow failure: OpenCode's
    // skill schema (@opencode-ai/sdk v2 AppSkillsResponses = { name, description,
    // location, content }) REQUIRES `name`, and `name` must match the skill's
    // folder name. Skills failing validation are filtered out and never shown to
    // the model, so `Skill(skill='spec-master-plan')` silently fails to resolve.
    // The spec-master-plan / spec-master-execute skills shipped with only
    // `description:` + `argument-hint:` (the latter copied from a Claude Code
    // COMMAND template — argument-hint is not a valid skill field; OpenCode's
    // SkillTool.Parameters is Schema.Struct({ name }), so skills take no args).
    const SKILLS_DIR = join(OPENCODE_DIR, "skills");

    function parseFrontmatter(content: string): Record<string, string> {
      const m = content.match(/^---\n([\s\S]*?)\n---/);
      if (!m) return {};
      const fields: Record<string, string> = {};
      for (const line of m[1].split("\n")) {
        const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (kv) fields[kv[1]] = kv[2].trim();
      }
      return fields;
    }

    const skillFolders = readdirSync(SKILLS_DIR).filter((entry) =>
      statSync(join(SKILLS_DIR, entry)).isDirectory(),
    );

    for (const folder of skillFolders) {
      const skillPath = join(SKILLS_DIR, folder, "SKILL.md");
      const content = readFileSync(skillPath, "utf-8");
      const fm = parseFrontmatter(content);

      it(`${folder}/SKILL.md declares a non-empty name matching its folder`, () => {
        expect(
          fm.name,
          `${folder}/SKILL.md is missing 'name:' frontmatter`,
        ).toBe(folder);
      });

      it(`${folder}/SKILL.md declares a non-empty description`, () => {
        expect(
          (fm.description ?? "").length,
          `${folder}/SKILL.md has empty 'description:'`,
        ).toBeGreaterThan(0);
      });

      it(`${folder}/SKILL.md does NOT declare 'argument-hint' (invalid on skills)`, () => {
        expect(
          fm["argument-hint"],
          `${folder}/SKILL.md declares 'argument-hint' — invalid on OpenCode ` +
            `skills (valid only on commands). OpenCode skills take no arguments.`,
        ).toBeUndefined();
      });
    }

    it("targets/opencode/commands/spec.md STILL declares argument-hint (valid on commands — preservation)", () => {
      const specCmd = readFileSync(
        join(OPENCODE_DIR, "commands", "spec.md"),
        "utf-8",
      );
      expect(parseFrontmatter(specCmd)["argument-hint"]).toBeDefined();
    });

    it("embedded EMBEDDED_OC_SKILLS copy is in sync — master skills carry name (actual user delivery path)", async () => {
      // `sentinal install` ships skills from EMBEDDED_OC_SKILLS in
      // embedded-assets.ts, NOT the live targets/ tree. If embed-assets wasn't
      // re-run after fixing targets/, the installed copy stays broken.
      const { EMBEDDED_OC_SKILLS } = await import("./embedded-assets.js");
      for (const folder of ["spec-master-plan", "spec-master-execute"]) {
        const key = `${folder}/SKILL.md`;
        const embedded = (EMBEDDED_OC_SKILLS as Record<string, string>)[key];
        expect(embedded, `embedded skill missing: ${key}`).toBeDefined();
        expect(
          parseFrontmatter(embedded)["name"],
          `embedded ${key} missing 'name:' — run 'bun run embed-assets' after ` +
            `editing targets/`,
        ).toBe(folder);
      }
    });
  });

  describe("targets/claude-code/ — must KEEP Claude Code namespace prefixes (preservation guard)", () => {
    it("Claude Code rules/task-and-workflow.md still references 'sentinal:plan-reviewer' and 'sentinal:spec-reviewer'", () => {
      const file = join(CLAUDE_DIR, "rules", "task-and-workflow.md");
      const content = readFileSync(file, "utf-8");
      // These are correct under Claude Code — the plugin system namespaces
      // all plugin-supplied sub-agents as `sentinal:<name>`. If either of
      // these assertions fails, someone over-corrected the OpenCode fix and
      // accidentally stripped the prefix from Claude Code.
      expect(content).toContain("sentinal:plan-reviewer");
      expect(content).toContain("sentinal:spec-reviewer");
    });

    it("Claude Code commands/spec-plan.md still references 'sentinal:plan-reviewer' for the Step 1.7 Task() launch", () => {
      const file = join(CLAUDE_DIR, "commands", "spec-plan.md");
      const content = readFileSync(file, "utf-8");
      expect(content).toContain('subagent_type="sentinal:plan-reviewer"');
    });

    it("Claude Code commands/spec-verify.md still references 'sentinal:spec-reviewer' for the Step 3.1 Task() launch", () => {
      const file = join(CLAUDE_DIR, "commands", "spec-verify.md");
      const content = readFileSync(file, "utf-8");
      expect(content).toContain('subagent_type="sentinal:spec-reviewer"');
    });
  });
});

describe("OpenCode subagent edit permissions (2026-10-01-opencode-subagent-edits)", () => {
  const cfg = JSON.parse(
    readFileSync(join(OPENCODE_DIR, "opencode.json"), "utf-8"),
  );

  it("ships the spec-task agent as an edit-allowed subagent", () => {
    const agent = readFileSync(
      join(OPENCODE_DIR, "agents", "spec-task.md"),
      "utf-8",
    );
    expect(agent).toMatch(/^mode: subagent$/m);
    expect(agent).toMatch(/^ {2}edit:\n {4}"\*": allow$/m);
  });

  it("allows doc edits by default and lets build/plan start spec-task", () => {
    for (const edit of [cfg.permission.edit, cfg.agent.plan.permission.edit]) {
      expect(edit[".sentinal/rules/**"]).toBe("allow");
      expect(edit[".sentinal/skills/**"]).toBe("allow");
      expect(edit["docs/**"]).toBe("allow");
      expect(edit["*"]).toBe("ask");
    }
    expect(cfg.agent.build.permission.task["spec-task"]).toBe("allow");
    expect(cfg.agent.plan.permission.task["spec-task"]).toBe("allow");
  });

  it("wave and child-plan subagents use spec-task, not general", () => {
    for (const f of ["spec-implement", "spec-master-execute"]) {
      const s = readFileSync(
        join(OPENCODE_DIR, "skills", f, "SKILL.md"),
        "utf-8",
      );
      expect(s).not.toContain('subagent_type="general"');
      expect(s).toContain('subagent_type="spec-task"');
    }
  });
});
