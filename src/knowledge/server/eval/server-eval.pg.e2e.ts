/**
 * Opt-in parity eval (Phase 4): the knowledge server's production ranking
 * (Postgres) against the REAL local pipeline (`local-sidecar`, the gate)
 * and the Phase 9 `hybrid-gte` reference (reported), on one corpus.
 *
 *   SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 \
 *     bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts
 *
 * Knobs: `SENTINAL_EVAL_CORPUS` (default the frozen synthetic corpus; a
 * private corpus prints metrics only — never commit its output),
 * `SENTINAL_EVAL_ENTITY_MODE` (`list` | `boost`; default the production
 * default), `SENTINAL_EVAL_FRESHNESS=0` (plain fusion),
 * `SENTINAL_EVAL_COMPONENT=fts` (keyword list alone, no embedding; implies
 * server-only), `SENTINAL_EVAL_COMPARE=0` (server only, for tuning loops: prints the
 * server's numbers and skips the gate).
 *
 * Gate, per query set A–D: the paired-bootstrap CI of nDCG@10
 * (server − local-sidecar) has hi ≥ 0. Point estimates, CIs and session
 * recall are printed for the plan's record (the plan's point-estimate gate
 * is judged there, and a miss within the CI is escalated, not hidden).
 * Excluded from the default run by its name.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createHybridAdapter } from "../../../../tests/eval/adapters/hybrid-gte.js";
import { createLocalSidecarAdapter } from "../../../../tests/eval/adapters/local-sidecar.js";
import { pairedBootstrap } from "../../../../tests/eval/bootstrap.js";
import { sessionRecall } from "../../../../tests/eval/metrics.js";
import { runEval } from "../../../../tests/eval/runner.js";
import type {
  EvalCorpus,
  EvalResult,
  RetrievalAdapter,
} from "../../../../tests/eval/types.js";
import { createServerEmbedder } from "../embed/provider.js";
import type { EntityMode } from "../search/pipeline.js";
import { runMigrations } from "../storage/pg/migrate.js";
import { createPgStorage } from "../storage/pg/storage.js";
import { pgTestEnv } from "../testing/pg-harness.js";
import { createServerAdapter } from "./server-adapter.js";

const env = pgTestEnv();
const enabled = !("skip" in env) && process.env.SENTINAL_EVAL_SERVER === "1";

const CORPUS =
  process.env.SENTINAL_EVAL_CORPUS ??
  join(import.meta.dir, "../../../../tests/eval/fixtures/synthetic-v1.json");
const entityMode = process.env.SENTINAL_EVAL_ENTITY_MODE as
  EntityMode | undefined;
const freshness = process.env.SENTINAL_EVAL_FRESHNESS !== "0";
const component =
  process.env.SENTINAL_EVAL_COMPONENT === "fts" ? "fts" : undefined;
const compareRuns = process.env.SENTINAL_EVAL_COMPARE !== "0" && !component;
const cacheDir =
  process.env.SENTINAL_EVAL_MODEL_CACHE ??
  join(process.env.SENTINAL_HOME ?? join(homedir(), ".sentinal"), "models");

const SETS = ["A", "B", "C", "D"] as const;

function compare(server: EvalResult, other: EvalResult) {
  const byQid = new Map(other.perQuery.map((q) => [q.qid, q]));
  const out: Record<string, { other?: number; lo: number; hi: number }> = {};
  for (const set of SETS) {
    const diffs = server.perQuery
      .filter((q) => q.set === set && byQid.has(q.qid))
      .map((q) => q.ndcg - byQid.get(q.qid)!.ndcg);
    if (diffs.length === 0) continue;
    const ci = pairedBootstrap(diffs);
    out[set] = { other: other.summary[set]?.ndcg, lo: ci.lo, hi: ci.hi };
  }
  return out;
}

/** Per-session plain-mode recall, in corpus order (for a paired CI). */
type SessionRecalls = number[];

async function evalWith(
  corpus: EvalCorpus,
  adapter: RetrievalAdapter,
): Promise<EvalResult & { sessionRecalls: SessionRecalls }> {
  const sessionRecalls: SessionRecalls = [];
  const inner = adapter.sessionContext?.bind(adapter);
  const recorded: RetrievalAdapter = inner
    ? {
        ...adapter,
        name: adapter.name,
        index: adapter.index.bind(adapter),
        search: adapter.search.bind(adapter),
        close: adapter.close?.bind(adapter),
        async sessionContext(c, budget, opts) {
          const r = await inner(c, budget, opts);
          if (!opts.diversify) sessionRecalls.push(sessionRecall(r.ids, c.rel));
          return r;
        },
      }
    : adapter;
  try {
    return {
      ...(await runEval({ corpus, adapter: recorded })),
      sessionRecalls,
    };
  } finally {
    await adapter.close?.();
  }
}

/** Paired bootstrap CI of session recall, server − other. */
function compareSessions(server: SessionRecalls, other: SessionRecalls) {
  if (server.length === 0 || server.length !== other.length) return null;
  const ci = pairedBootstrap(server.map((x, i) => x - other[i]!));
  return { mean: ci.mean, lo: ci.lo, hi: ci.hi };
}

describe.skipIf(!enabled)("server eval parity (Postgres, real model)", () => {
  it("should match local-sidecar per query set", async () => {
    const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as EvalCorpus;
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    const sql = new SQL({ url: pg.appUrl, max: 4 });
    try {
      const embedder = createServerEmbedder({ cacheDir });
      await embedder.warmup();
      const storage = createPgStorage(sql, {
        exactMaxRows: 30_000,
        efSearch: 150,
        modelId: embedder.modelKey,
      });
      const server = await evalWith(
        corpus,
        createServerAdapter({
          storage,
          embedder,
          freshness,
          entityMode,
          component,
        }) as unknown as RetrievalAdapter,
      );
      if (!compareRuns) {
        console.log(
          JSON.stringify({
            serverOnly: true,
            entityMode: entityMode ?? "default",
            freshness,
            server: Object.fromEntries(
              SETS.map((s) => [s, server.summary[s]?.ndcg]),
            ),
            sessions: server.sessions?.plain,
          }),
        );
        return;
      }
      const local = await evalWith(corpus, createLocalSidecarAdapter());
      const hybrid = await evalWith(corpus, createHybridAdapter());

      const vsLocal = compare(server, local);
      const report = {
        corpus: corpus.name ?? CORPUS.split("/").pop(),
        entityMode: entityMode ?? "default",
        freshness,
        server: Object.fromEntries(
          SETS.map((s) => [s, server.summary[s]?.ndcg]),
        ),
        vsLocalSidecar: vsLocal,
        vsHybridGte: compare(server, hybrid),
        sessions: {
          server: server.sessions?.plain,
          localSidecar: local.sessions?.plain,
          hybridGte: hybrid.sessions?.plain,
          vsLocalSidecar: compareSessions(
            server.sessionRecalls,
            local.sessionRecalls,
          ),
        },
      };
      console.log(JSON.stringify(report, null, 2));
      for (const set of Object.keys(vsLocal)) {
        expect(vsLocal[set]!.hi).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await sql.close();
      await pg.dispose();
    }
  }, 1_800_000);
});
