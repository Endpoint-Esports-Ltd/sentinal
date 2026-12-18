/**
 * Opt-in parity eval: the knowledge server's pipeline (Postgres) against
 * the Phase 9 `hybrid-gte` reference, on the frozen synthetic corpus.
 *
 *   SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 \
 *     bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts
 *
 * Per query set, the paired-bootstrap CI of nDCG (server − hybrid) must
 * contain 0, or lie above it. Excluded from the default run by its name.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { pairedBootstrap } from "../../../../tests/eval/bootstrap.js";
import { createHybridAdapter } from "../../../../tests/eval/adapters/hybrid-gte.js";
import { runEval } from "../../../../tests/eval/runner.js";
import type {
  EvalCorpus,
  RetrievalAdapter,
} from "../../../../tests/eval/types.js";
import { createServerEmbedder } from "../embed/provider.js";
import { runMigrations } from "../storage/pg/migrate.js";
import { createPgStorage } from "../storage/pg/storage.js";
import { pgTestEnv } from "../testing/pg-harness.js";
import { createServerAdapter } from "./server-adapter.js";

const env = pgTestEnv();
const enabled = !("skip" in env) && process.env.SENTINAL_EVAL_SERVER === "1";

const CORPUS = join(
  import.meta.dir,
  "../../../../tests/eval/fixtures/synthetic-v1.json",
);
const cacheDir =
  process.env.SENTINAL_EVAL_MODEL_CACHE ??
  join(process.env.SENTINAL_HOME ?? join(homedir(), ".sentinal"), "models");

describe.skipIf(!enabled)("server eval parity (Postgres, real model)", () => {
  it("should match hybrid-gte per query set", async () => {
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
      const server = await runEval({
        corpus,
        adapter: createServerAdapter({
          storage,
          embedder,
        }) as unknown as RetrievalAdapter,
      });
      await embedder.close();
      const hybridAdapter = createHybridAdapter();
      const hybrid = await runEval({ corpus, adapter: hybridAdapter });
      await hybridAdapter.close?.();

      const byQid = new Map(hybrid.perQuery.map((q) => [q.qid, q]));
      const report: Record<string, unknown> = {};
      for (const set of ["A", "B", "C", "D"] as const) {
        const diffs = server.perQuery
          .filter((q) => q.set === set)
          .map((q) => q.ndcg - byQid.get(q.qid)!.ndcg);
        const ci = pairedBootstrap(diffs);
        report[set] = {
          server: server.summary[set]?.ndcg,
          hybrid: hybrid.summary[set]?.ndcg,
          ...ci,
        };
      }
      report.sessions = {
        server: server.sessions?.plain,
        hybrid: hybrid.sessions?.plain,
      };
      console.log(JSON.stringify(report, null, 2));
      for (const set of ["A", "B", "C", "D"] as const) {
        expect((report[set] as { hi: number }).hi).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await sql.close();
      await pg.dispose();
    }
  }, 900_000);
});
