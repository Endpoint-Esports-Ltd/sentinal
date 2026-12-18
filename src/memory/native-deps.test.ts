import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, platform, arch } from "node:os";
import {
  DEPS_DIR,
  getDepsDir,
  resolveTransformers,
  resolveSqliteVecPath,
  resolveTransformersV3,
  nativeDepsStatus,
  HF3_BUNDLE_REL_PATH,
  HF3_DIR_NAME,
} from "./native-deps.js";
import { readFileSync } from "node:fs";
import { getSentinalHome } from "./db-path.js";

describe("native-deps", () => {
  let tmpDeps: string;

  beforeEach(() => {
    tmpDeps = mkdtempSync(join(tmpdir(), "sentinal-deps-"));
  });

  afterEach(() => {
    rmSync(tmpDeps, { recursive: true, force: true });
  });

  describe("DEPS_DIR / getDepsDir", () => {
    it("getDepsDir() resolves under the SENTINAL_HOME tree", () => {
      // D2: routed through getSentinalHome() (the test preload redirects it).
      expect(getDepsDir()).toBe(join(getSentinalHome(), "deps"));
    });

    it("DEPS_DIR (deprecated load-time constant, kept for setup.ts/setup-bundle.ts)", () => {
      // The test preload now sets SENTINAL_HOME BEFORE dynamically importing
      // vector-store.js, so this load-time constant resolves under the
      // isolated test home (it used to be frozen to the real ~/.sentinal).
      // Still deprecated — new code must use getDepsDir() (read fresh).
      expect(DEPS_DIR.endsWith("deps")).toBe(true);
      expect(DEPS_DIR).toBe(join(getSentinalHome(), "deps"));
    });
  });

  describe("resolveTransformers", () => {
    it("should return the module when the bare import succeeds", async () => {
      const fake = { pipeline: () => {}, env: {} };
      const result = await resolveTransformers({
        importer: async (spec: string) => {
          expect(spec).toBe("@xenova/transformers");
          return fake;
        },
      });
      expect(result).toBe(fake as never);
    });

    it("should fall back to the deps dir when the bare import fails", async () => {
      // Lay out a fake installed package in the temp deps dir
      const pkgDir = join(tmpDeps, "node_modules", "@xenova", "transformers");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "@xenova/transformers", main: "./index.js" }),
      );
      writeFileSync(join(pkgDir, "index.js"), "");

      const fake = { pipeline: () => {}, env: {} };
      const calls: string[] = [];
      const result = await resolveTransformers({
        depsDir: tmpDeps,
        importer: async (spec: string) => {
          calls.push(spec);
          if (spec === "@xenova/transformers") {
            throw new Error("Cannot find module");
          }
          return fake;
        },
      });

      expect(result).toBe(fake as never);
      expect(calls).toHaveLength(2);
      // Fallback must be a file URL into the deps dir entry point
      expect(calls[1]!.startsWith("file://")).toBe(true);
      expect(calls[1]!).toContain("transformers");
    });

    it("should return null when both resolutions fail", async () => {
      const result = await resolveTransformers({
        depsDir: tmpDeps, // empty — no package installed
        importer: async () => {
          throw new Error("Cannot find module");
        },
      });
      expect(result).toBeNull();
    });

    it("should prefer the self-contained bundle over the node_modules entry", async () => {
      // Both the bundle and the node_modules package exist
      mkdirSync(join(tmpDeps, "bundle"), { recursive: true });
      writeFileSync(
        join(tmpDeps, "bundle", "transformers.bundle.mjs"),
        "export const pipeline = 1;",
      );
      const pkgDir = join(tmpDeps, "node_modules", "@xenova", "transformers");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ main: "./index.js" }),
      );
      writeFileSync(join(pkgDir, "index.js"), "");

      const fake = { pipeline: () => {}, env: {} };
      const calls: string[] = [];
      const result = await resolveTransformers({
        depsDir: tmpDeps,
        importer: async (spec: string) => {
          calls.push(spec);
          if (spec === "@xenova/transformers") {
            throw new Error("Cannot find module");
          }
          return fake;
        },
      });

      expect(result).toBe(fake as never);
      // Second attempt must be the BUNDLE (works in compiled binaries),
      // not the node_modules entry (which does not).
      expect(calls[1]!).toContain("transformers.bundle.mjs");
    });

    it("should fall back to node_modules entry when no bundle exists", async () => {
      const pkgDir = join(tmpDeps, "node_modules", "@xenova", "transformers");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ main: "./index.js" }),
      );
      writeFileSync(join(pkgDir, "index.js"), "");

      const fake = { pipeline: () => {}, env: {} };
      const calls: string[] = [];
      const result = await resolveTransformers({
        depsDir: tmpDeps,
        importer: async (spec: string) => {
          calls.push(spec);
          if (spec === "@xenova/transformers") {
            throw new Error("Cannot find module");
          }
          return fake;
        },
      });

      expect(result).toBe(fake as never);
      expect(calls[1]!).toContain("index.js");
    });
  });

  describe("resolveSqliteVecPath", () => {
    it("should use getLoadablePath from the bare import when available", async () => {
      const result = await resolveSqliteVecPath({
        importer: async () => ({ getLoadablePath: () => "/x/vec0.dylib" }),
      });
      expect(result).toBe("/x/vec0.dylib");
    });

    it("should fall back to the platform package in the deps dir", async () => {
      const ext = platform() === "darwin" ? ".dylib" : ".so";
      const pkgDir = join(
        tmpDeps,
        "node_modules",
        `sqlite-vec-${platform()}-${arch()}`,
      );
      mkdirSync(pkgDir, { recursive: true });
      const dylibPath = join(pkgDir, `vec0${ext}`);
      writeFileSync(dylibPath, "");

      const result = await resolveSqliteVecPath({
        depsDir: tmpDeps,
        importer: async () => {
          throw new Error("Cannot find module");
        },
      });
      expect(result).toBe(dylibPath);
    });

    it("should return null when nothing resolves", async () => {
      const result = await resolveSqliteVecPath({
        depsDir: tmpDeps,
        importer: async () => {
          throw new Error("Cannot find module");
        },
      });
      expect(result).toBeNull();
    });
  });

  describe("nativeDepsStatus", () => {
    it("should report both missing with a setup hint", async () => {
      const status = await nativeDepsStatus({
        depsDir: tmpDeps,
        importer: async () => {
          throw new Error("Cannot find module");
        },
      });
      expect(status.transformers).toBe(false);
      expect(status.sqliteVec).toBe(false);
      expect(status.hint).toContain("sentinal memory setup");
    });

    it("should report available with no hint when both resolve", async () => {
      const status = await nativeDepsStatus({
        importer: async (spec: string) => {
          if (spec === "@xenova/transformers") return { pipeline: () => {} };
          return { getLoadablePath: () => "/x/vec0.dylib" };
        },
      });
      expect(status.transformers).toBe(true);
      expect(status.sqliteVec).toBe(true);
      expect(status.hint).toBeNull();
    });

    it("should capture resolution error details for diagnosis", async () => {
      const status = await nativeDepsStatus({
        depsDir: tmpDeps,
        importer: async () => {
          throw new Error("dlopen failed: bad CPU type");
        },
      });
      expect(status.transformers).toBe(false);
      expect(status.errors.length).toBeGreaterThan(0);
      expect(status.errors.join(" ")).toContain("dlopen failed");
    });
  });

  describe("resolveTransformersV3", () => {
    it("lives in its own hf3 directory (onnxruntime 1.21 must not clash with v2's 1.14)", () => {
      expect(HF3_DIR_NAME).toBe("hf3");
      expect(HF3_BUNDLE_REL_PATH).toBe(
        join("hf3", "bundle", "transformers.bundle.mjs"),
      );
    });

    it("returns the bare import when it resolves", async () => {
      const mod = { pipeline: () => {}, env: {} };
      const calls: string[] = [];
      const out = await resolveTransformersV3({
        depsDir: tmpDeps,
        importer: async (spec) => {
          calls.push(spec);
          return mod;
        },
      });
      expect(out as unknown).toBe(mod);
      expect(calls).toEqual(["@huggingface/transformers"]);
    });

    it("falls back to the hf3 bundle (the only variant compiled binaries load)", async () => {
      mkdirSync(join(tmpDeps, "hf3", "bundle"), { recursive: true });
      writeFileSync(join(tmpDeps, HF3_BUNDLE_REL_PATH), "export {}");
      const mod = { pipeline: () => {}, env: {} };
      const calls: string[] = [];
      const out = await resolveTransformersV3({
        depsDir: tmpDeps,
        importer: async (spec) => {
          calls.push(spec);
          if (spec === "@huggingface/transformers") {
            throw new Error("Cannot find module");
          }
          return mod;
        },
      });
      expect(out as unknown).toBe(mod);
      expect(calls[1]!).toContain("hf3/bundle/transformers.bundle.mjs");
    });

    it("returns null with errors when neither resolves", async () => {
      const errors: string[] = [];
      const out = await resolveTransformersV3({
        depsDir: tmpDeps,
        errors,
        importer: async () => {
          throw new Error("Cannot find module");
        },
      });
      expect(out).toBeNull();
      expect(errors.join("\n")).toContain("transformers v3 bare import");
      expect(errors.join("\n")).toContain("not found");
    });

    it("rejects a module without pipeline()", async () => {
      const errors: string[] = [];
      const out = await resolveTransformersV3({
        depsDir: tmpDeps,
        errors,
        importer: async () => ({ default: {} }),
      });
      expect(out).toBeNull();
      expect(errors.join(" ")).toContain("no pipeline");
    });
  });

  describe("loadTransformers (Worker loader module export)", () => {
    it("is exported so an embedder Worker can name native-deps.ts as its loader module", async () => {
      const mod = await import("./native-deps.js");
      expect(typeof mod.loadTransformers).toBe("function");
    });
  });

  describe("nativeDepsStatus includeV3", () => {
    const importer = async (spec: string) => {
      if (spec === "@xenova/transformers") return { pipeline: () => {} };
      if (spec === "@huggingface/transformers") throw new Error("missing");
      return { getLoadablePath: () => "/x/vec0.dylib" };
    };

    it("omits transformersV3 unless asked (sidecar behaviour unchanged)", async () => {
      const status = await nativeDepsStatus({ depsDir: tmpDeps, importer });
      expect(status.transformersV3).toBeUndefined();
      expect(status.hint).toBeNull();
    });

    it("reports transformersV3 when asked, without changing the hint", async () => {
      const status = await nativeDepsStatus({
        depsDir: tmpDeps,
        importer,
        includeV3: true,
      });
      expect(status.transformersV3).toBe(false);
      expect(status.hint).toBeNull();
    });
  });

  describe("compile externals", () => {
    // Every module resolved at runtime by this file must be --external in
    // EVERY `bun build --compile` — otherwise bun tries to bundle it and the
    // native .node/.dylib breaks inside the binary.
    const root = join(import.meta.dir, "..", "..");
    const REQUIRED = [
      "@xenova/transformers",
      "@huggingface/transformers",
      "sqlite-vec",
    ];
    const sources: Record<string, string> = {
      "package.json build:cli": (
        JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
          scripts: Record<string, string>;
        }
      ).scripts["build:cli"]!,
      "scripts/release-build.mjs": readFileSync(
        join(root, "scripts", "release-build.mjs"),
        "utf-8",
      ),
      "scripts/pre-release.mjs": readFileSync(
        join(root, "scripts", "pre-release.mjs"),
        "utf-8",
      ),
    };

    for (const [where, text] of Object.entries(sources)) {
      it(`${where} externalizes every runtime-resolved native dep`, () => {
        const missing = REQUIRED.filter(
          (dep) => !text.includes(`--external ${dep}`),
        );
        expect(missing).toEqual([]);
      });
    }

    it("pins @huggingface/transformers exactly (spike-verified 3.8.1)", () => {
      const pkg = JSON.parse(
        readFileSync(join(root, "package.json"), "utf-8"),
      ) as { dependencies: Record<string, string> };
      expect(pkg.dependencies["@huggingface/transformers"]).toBe("3.8.1");
      expect(pkg.dependencies["@xenova/transformers"]).toBeDefined();
    });
  });
});
