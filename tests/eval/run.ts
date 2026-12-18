/**
 * Retrieval eval CLI — `bun run eval:retrieval [flags]`.
 *
 *   --corpus <path>       default tests/eval/fixtures/synthetic-v1.json
 *   --adapter <name>      module tests/eval/adapters/<name>.ts (default hybrid-gte)
 *   --max-drop <n>        gate threshold on mean nDCG@10 (default 0.03)
 *   --update-baseline     write tests/eval/baselines/<corpus>.<adapter>.json
 *                         (refused unless the corpus is under tests/eval/fixtures/)
 *   --out <dir>           results dir (default tests/eval/out for fixtures,
 *                         $SENTINAL_HOME/eval for any other corpus)
 *
 * Exit 1 when a category regressed significantly against the baseline. A
 * corpus with no baseline (e.g. a private one) is only reported.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import {
  DEFAULT_MAX_DROP,
  assertBaselineCorpus,
  baselineFromResult,
  compareToBaseline,
  formatSummary,
  runEval,
} from "./runner.js";
import type { Baseline, EvalCorpus, RetrievalAdapter } from "./types.js";

const EVAL_DIR = resolve(import.meta.dir);

export interface RunArgs {
  corpus: string;
  adapter: string;
  maxDrop: number;
  updateBaseline: boolean;
  out?: string;
}

export function parseRunArgs(argv: readonly string[]): RunArgs {
  const args: RunArgs = {
    corpus: join(EVAL_DIR, "fixtures", "synthetic-v1.json"),
    adapter: "hybrid-gte",
    maxDrop: DEFAULT_MAX_DROP,
    updateBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) {
        throw new Error(`${flag} needs a value`);
      }
      return v;
    };
    switch (flag) {
      case "--corpus":
        args.corpus = value();
        break;
      case "--adapter": {
        const v = value();
        if (!/^[a-z0-9-]+$/.test(v)) throw new Error(`Bad adapter name: ${v}`);
        args.adapter = v;
        break;
      }
      case "--max-drop": {
        const v = Number(value());
        if (!Number.isFinite(v) || v < 0) {
          throw new Error("--max-drop must be a non-negative number");
        }
        args.maxDrop = v;
        break;
      }
      case "--update-baseline":
        args.updateBaseline = true;
        break;
      case "--out":
        args.out = value();
        break;
      default:
        throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return args;
}

/** Fixture corpora → tests/eval/out; anything else → $SENTINAL_HOME/eval. */
export function resolveOutDir(
  corpus: string,
  out: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  if (out) return out;
  if (resolve(corpus).startsWith(join(EVAL_DIR, "fixtures") + sep)) {
    return join(EVAL_DIR, "out");
  }
  return join(env.SENTINAL_HOME ?? join(homedir(), ".sentinal"), "eval");
}

async function loadAdapter(name: string): Promise<RetrievalAdapter> {
  const mod = (await import(join(EVAL_DIR, "adapters", `${name}.ts`))) as {
    createAdapter?: () => RetrievalAdapter | Promise<RetrievalAdapter>;
  };
  if (typeof mod.createAdapter !== "function") {
    throw new Error(`adapters/${name}.ts does not export createAdapter()`);
  }
  return mod.createAdapter();
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseRunArgs(argv);
  if (args.updateBaseline) assertBaselineCorpus(args.corpus);
  const corpus = JSON.parse(readFileSync(args.corpus, "utf-8")) as EvalCorpus;
  const adapter = await loadAdapter(args.adapter);

  const t0 = performance.now();
  const result = await runEval({ corpus, adapter });
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(`${result.adapter} on ${result.corpus} (${secs}s)`);
  console.log(formatSummary(result.summary));
  if (result.sessions) {
    const s = result.sessions;
    console.log(
      `session-start recall: plain ${s.plain.recall.toFixed(3)} (${Math.round(s.plain.tokens)} tok), diversified ${s.diversified.recall.toFixed(3)} (${Math.round(s.diversified.tokens)} tok), Δ ${s.diversifyDelta.mean.toFixed(3)} [${s.diversifyDelta.lo.toFixed(3)}, ${s.diversifyDelta.hi.toFixed(3)}]`,
    );
  }

  const outDir = resolveOutDir(args.corpus, args.out);
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = join(outDir, `${stamp}-${result.adapter}.json`);
  // ids and numbers only (see runner.ts)
  writeFileSync(
    outFile,
    JSON.stringify(
      { ...baselineFromResult(result), sessions: result.sessions },
      null,
      2,
    ),
  );
  console.log(`results: ${outFile}`);

  const baselinePath = join(
    EVAL_DIR,
    "baselines",
    `${basename(args.corpus, ".json")}.${result.adapter}.json`,
  );
  if (args.updateBaseline) {
    mkdirSync(join(EVAL_DIR, "baselines"), { recursive: true });
    writeFileSync(
      baselinePath,
      JSON.stringify(baselineFromResult(result), null, 2) + "\n",
    );
    console.log(`baseline written: ${baselinePath}`);
    return 0;
  }
  if (!existsSync(baselinePath)) {
    console.log("no baseline for this corpus/adapter — report only");
    return 0;
  }
  const base = JSON.parse(readFileSync(baselinePath, "utf-8")) as Baseline;
  const cmp = compareToBaseline(result, base, { maxDrop: args.maxDrop });
  for (const [name, c] of Object.entries(cmp.categories)) {
    console.log(
      `${name.padEnd(4)} nDCG@10 ${c.base.toFixed(3)} → ${c.cur.toFixed(3)} (Δ ${c.d.toFixed(3)} [${c.lo.toFixed(3)}, ${c.hi.toFixed(3)}])${c.regressed ? "  REGRESSED" : ""}`,
    );
  }
  if (cmp.missing.length) {
    console.log(
      `${cmp.missing.length} baseline queries are missing from this run (gate fails): ${cmp.missing.join(", ")}`,
    );
  }
  if (cmp.unpaired.length) {
    console.log(`${cmp.unpaired.length} queries have no baseline entry`);
  }
  console.log(cmp.pass ? "gate: PASS" : "gate: FAIL");
  return cmp.pass ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(2);
    },
  );
}
