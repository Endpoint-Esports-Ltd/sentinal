import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { HF3_BUNDLE_REL_PATH } from "./native-deps.js";
import {
  HF3_BUNDLE_META_REL_PATH,
  HF3_FAILED_REL_PATH,
  TRANSFORMERS_V3_VERSION,
  V3_BACKOFF_MS,
  isV3BundleFresh,
  provisionTransformersV3,
  runV3Step,
  V3_BUN_BUILD_SCRIPT,
  V3_SHARP_STUB,
  v3BackoffRemaining,
} from "./setup-v3.js";
import type { V3Spawner } from "./setup-v3.js";

interface Call {
  cmd: string[];
  cwd: string;
  env?: Record<string, string>;
}

function touch(path: string, content = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** Fake spawner that materializes what each real command would produce. */
function fakeSpawner(
  depsDir: string,
  calls: Call[],
  o: {
    missing?: string[];
    failInstall?: string[];
    bundleWith?: "bun" | "esbuild" | "none";
    smokeExit?: number;
  } = {},
): V3Spawner {
  const hf3 = join(depsDir, "hf3");
  return (cmd, opts) => {
    if (o.missing?.includes(cmd[0]!)) throw new Error(`spawn ${cmd[0]} ENOENT`);
    calls.push({ cmd, cwd: opts.cwd, env: opts.env });
    const isInstall =
      (cmd[0] === "bun" && cmd[1] === "add") ||
      (cmd[0] === "npm" && cmd[1] === "install");
    if (isInstall) {
      if (o.failInstall?.includes(cmd[0]!)) return 1;
      const pkg = join(hf3, "node_modules", "@huggingface", "transformers");
      touch(
        join(pkg, "package.json"),
        JSON.stringify({ name: "@huggingface/transformers", version: "3.8.1" }),
      );
      touch(join(pkg, "dist", "transformers.node.mjs"), "export {}");
      touch(
        join(
          hf3,
          "node_modules",
          "onnxruntime-node",
          "bin",
          "napi-v3",
          "x.node",
        ),
      );
      return 0;
    }
    const bundle = join(depsDir, HF3_BUNDLE_REL_PATH);
    if (cmd[0] === "bun" && cmd[1]?.endsWith(".build-bundle.ts")) {
      if ((o.bundleWith ?? "bun") === "bun") touch(bundle, "export {}");
      return o.bundleWith === "bun" || o.bundleWith === undefined ? 0 : 1;
    }
    if (cmd[0] === "npx") {
      if (o.bundleWith === "esbuild") touch(bundle, "export {}");
      return o.bundleWith === "esbuild" ? 0 : 1;
    }
    if (cmd[0] === "bun" && cmd[1] === "-e") return o.smokeExit ?? 0;
    return 0;
  };
}

describe("provisionTransformersV3", () => {
  let depsDir: string;
  beforeEach(() => {
    depsDir = mkdtempSync(join(tmpdir(), "sentinal-hf3-"));
  });
  afterEach(() => rmSync(depsDir, { recursive: true, force: true }));

  it("pins the spike-verified version and matches package.json", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf-8"),
    ) as { dependencies: Record<string, string> };
    expect(TRANSFORMERS_V3_VERSION).toBe("3.8.1");
    expect(pkg.dependencies["@huggingface/transformers"]).toBe(
      TRANSFORMERS_V3_VERSION,
    );
  });

  it("installs with bun into <deps>/hf3, bundles, copies bin, smokes and records meta", async () => {
    const calls: Call[] = [];
    const r = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, calls),
    });
    expect(r.ok).toBe(true);
    const hf3 = join(depsDir, "hf3");
    expect(calls[0]).toMatchObject({
      cmd: ["bun", "add", "@huggingface/transformers@3.8.1"],
      cwd: hf3,
    });
    expect(
      JSON.parse(readFileSync(join(hf3, "package.json"), "utf-8")),
    ).toEqual({ private: true });
    const script = readFileSync(join(hf3, ".build-bundle.ts"), "utf-8");
    expect(script).toContain("dist/transformers.node.mjs");
    // the sharp stub must be TRUTHY: v3 throws at import when sharp is null
    expect(script).toContain("export default function sharp()");
    expect(existsSync(join(hf3, "bin", "napi-v3", "x.node"))).toBe(true);
    expect(calls.some((c) => c.cmd[0] === "bun" && c.cmd[1] === "-e")).toBe(
      true,
    );
    expect(isV3BundleFresh(depsDir)).toBe(true);
    expect(r.report.join("\n")).toContain(
      "Bundled @huggingface/transformers 3.8.1 via bun",
    );
  });

  it("falls back to npm with the CUDA download disabled", async () => {
    const calls: Call[] = [];
    const r = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, calls, {
        missing: ["bun"],
        bundleWith: "esbuild",
      }),
    });
    expect(r.ok).toBe(true);
    const npm = calls.find((c) => c.cmd[0] === "npm")!;
    expect(npm.cmd).toEqual([
      "npm",
      "install",
      "--prefix",
      join(depsDir, "hf3"),
      "@huggingface/transformers@3.8.1",
    ]);
    expect(npm.env?.ONNXRUNTIME_NODE_INSTALL_CUDA).toBe("skip");
    const esbuild = calls.find((c) => c.cmd[0] === "npx")!;
    expect(esbuild.cmd.join(" ")).toContain("--external:*.node");
    expect(esbuild.cmd.some((a) => a.startsWith("--alias:sharp="))).toBe(true);
    const stub = readFileSync(join(depsDir, "hf3", ".sharp-stub.js"), "utf-8");
    expect(stub).toContain("export default function sharp()");
  });

  it("does not record meta when the smoke fails, and records a failure", async () => {
    const r = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, [], { smokeExit: 1 }),
    });
    expect(r.ok).toBe(false);
    expect(existsSync(join(depsDir, HF3_BUNDLE_META_REL_PATH))).toBe(false);
    expect(isV3BundleFresh(depsDir)).toBe(false);
    expect(existsSync(join(depsDir, HF3_FAILED_REL_PATH))).toBe(true);
  });

  it("backs off after a failure unless forced, and clears it on success", async () => {
    const now = 1_000_000_000;
    const failed = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, [], { failInstall: ["bun", "npm"] }),
      now: () => now,
    });
    expect(failed.ok).toBe(false);
    expect(v3BackoffRemaining(depsDir, now + 1000)).toBe(V3_BACKOFF_MS - 1000);

    const calls: Call[] = [];
    const skipped = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, calls),
      now: () => now + 1000,
    });
    expect(skipped.skipped).toBe(true);
    expect(calls).toHaveLength(0);
    expect(skipped.report.join("\n")).toContain("skipped");

    expect(v3BackoffRemaining(depsDir, now + V3_BACKOFF_MS + 1)).toBeNull();

    const forced = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, []),
      now: () => now + 2000,
      force: true,
    });
    expect(forced.ok).toBe(true);
    expect(existsSync(join(depsDir, HF3_FAILED_REL_PATH))).toBe(false);
  });

  it("a failed re-provision of the same version invalidates the old meta", async () => {
    const ok = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, []),
    });
    expect(ok.ok).toBe(true);
    expect(isV3BundleFresh(depsDir)).toBe(true);
    const broken = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, [], { smokeExit: 1 }),
      force: true,
    });
    expect(broken.ok).toBe(false);
    expect(isV3BundleFresh(depsDir)).toBe(false);
  });

  it("the smoke import uses a quoted file URL (paths with quotes are safe)", async () => {
    const odd = join(depsDir, "it's here");
    const calls: Call[] = [];
    const r = await provisionTransformersV3({
      depsDir: odd,
      spawner: fakeSpawner(odd, calls),
    });
    expect(r.ok).toBe(true);
    const smoke = calls.find((c) => c.cmd[0] === "bun" && c.cmd[1] === "-e")!;
    expect(smoke.cmd[2]).toContain(
      JSON.stringify(pathToFileURL(join(odd, HF3_BUNDLE_REL_PATH)).href),
    );
  });

  it("reports when neither bun nor npm exists", async () => {
    const r = await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, [], { missing: ["bun", "npm"] }),
    });
    expect(r.ok).toBe(false);
    expect(r.report.join("\n")).toContain("neither bun nor npm");
  });

  it("freshness compares the meta version with the installed version", async () => {
    await provisionTransformersV3({
      depsDir,
      spawner: fakeSpawner(depsDir, []),
    });
    expect(isV3BundleFresh(depsDir)).toBe(true);
    const pkgJson = join(
      depsDir,
      "hf3",
      "node_modules",
      "@huggingface",
      "transformers",
      "package.json",
    );
    writeFileSync(pkgJson, JSON.stringify({ version: "3.9.0" }));
    expect(isV3BundleFresh(depsDir)).toBe(false);
  });
});

describe("runV3Step", () => {
  it("reports OK, or MISSING (required) with the provisioner's report", async () => {
    expect(
      await runV3Step(async () => ({ ok: true, report: ["built"] }), {
        depsDir: "/d",
      }),
    ).toEqual({
      ok: true,
      lines: ["", "built", "@huggingface/transformers: OK"],
    });
    expect(
      await runV3Step(async () => ({ ok: false, report: [] }), {
        depsDir: "/d",
      }),
    ).toEqual({
      ok: false,
      lines: [
        "@huggingface/transformers: MISSING (required for vector search)",
      ],
    });
  });

  it("turns a thrown provisioner into a report line", async () => {
    const r = await runV3Step(
      async () => {
        throw new Error("boom");
      },
      { depsDir: "/d" },
    );
    expect(r.ok).toBe(false);
    expect(r.lines).toContain("v3 setup error: boom");
  });
});

describe("v3 bundle recipe exports (reused by the server image, Phases 2/7)", () => {
  it("exports the Bun.build script and the throwing sharp stub", () => {
    expect(V3_SHARP_STUB).toContain("export default function sharp()");
    expect(V3_SHARP_STUB).toContain("throw");
    expect(V3_BUN_BUILD_SCRIPT).toContain("Bun.build");
    expect(V3_BUN_BUILD_SCRIPT).toContain(JSON.stringify(V3_SHARP_STUB));
    expect(V3_BUN_BUILD_SCRIPT).toContain("dist/transformers.node.mjs");
  });
});
