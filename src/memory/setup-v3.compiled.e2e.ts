/**
 * Opt-in e2e (network): `@huggingface/transformers` v3 loads inside a
 * COMPILED binary through the bundle `provisionTransformersV3` builds —
 * the 2026-12-18 loading spike, reproduced with the real code.
 *
 *   bun test ./src/memory/setup-v3.compiled.e2e.ts
 *
 * Provisions a temp SENTINAL_HOME (never ~/.sentinal), deletes
 * hf3/node_modules so only bundle/ + bin/ remain (what a user's machine has
 * after setup), compiles an entry that calls resolveTransformersV3 +
 * createEmbedder, and runs it from a directory with no node_modules.
 * SENTINAL_EVAL_MODEL_CACHE reuses an existing model download.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { provisionTransformersV3 } from "./setup-v3.js";

const REPO = resolve(import.meta.dir, "..", "..");
const hasBun = Boolean(Bun.which("bun"));

describe.skipIf(!hasBun)("transformers v3 in a compiled binary", () => {
  const home = mkdtempSync(join(tmpdir(), "sentinal-v3-e2e-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("provisions, compiles and embeds with only the bundle on disk", async () => {
    const depsDir = join(home, "deps");
    const provisioned = await provisionTransformersV3({ depsDir });
    expect({ ok: provisioned.ok, report: provisioned.report }).toMatchObject({
      ok: true,
    });
    rmSync(join(depsDir, "hf3", "node_modules"), {
      recursive: true,
      force: true,
    });

    const work = join(home, "work");
    const entry = join(home, "entry.ts");
    writeFileSync(
      entry,
      `import { resolveTransformersV3 } from ${JSON.stringify(join(REPO, "src/memory/native-deps.ts"))};
import { createEmbedder } from ${JSON.stringify(join(REPO, "src/retrieval/embedder.ts"))};
const errors: string[] = [];
const t0 = performance.now();
const e = createEmbedder({
  loader: () => resolveTransformersV3({ errors }),
  cacheDir: process.env.MODEL_CACHE,
});
const { loadMs } = await e.warmup();
const [v] = await e.embedQueries(["compiled binary smoke"]);
let n = 0;
for (const x of v!) n += x * x;
console.log(JSON.stringify({ dim: v!.length, norm: Math.sqrt(n), loadMs, totalMs: Math.round(performance.now() - t0), errors }));
`,
    );
    const bin = join(home, "v3-smoke");
    const build = spawnSync(
      "bun",
      [
        "build",
        "--compile",
        entry,
        "--outfile",
        bin,
        "--external",
        "@huggingface/transformers",
        "--external",
        "@xenova/transformers",
        "--external",
        "sqlite-vec",
      ],
      { cwd: REPO, encoding: "utf-8" },
    );
    expect(build.status).toBe(0);

    spawnSync("mkdir", ["-p", work]);
    const run = spawnSync(bin, [], {
      cwd: work,
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        SENTINAL_HOME: home,
        MODEL_CACHE:
          process.env.SENTINAL_EVAL_MODEL_CACHE ?? join(home, "models"),
      },
      timeout: 240_000,
    });
    if (run.status !== 0) console.error(run.stderr);
    expect(run.status).toBe(0);
    const out = JSON.parse(run.stdout.trim().split("\n").pop()!) as {
      dim: number;
      norm: number;
      loadMs: number;
      totalMs: number;
      errors: string[];
    };
    console.log(
      `compiled v3 load: ${out.loadMs} ms (total ${out.totalMs} ms); resolution: ${out.errors.join(" | ")}`,
    );
    expect(out.dim).toBe(384);
    expect(out.norm).toBeCloseTo(1, 4);
    // the bare import fails inside the binary; the bundle is what loaded
    expect(out.errors.some((e) => e.includes("bare import"))).toBe(true);
  }, 600_000);
});
