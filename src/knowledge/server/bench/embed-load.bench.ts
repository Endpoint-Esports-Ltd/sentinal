/**
 * Manual bench (approval condition 2 of the Phase 2 plan): search latency
 * on one `serve --role all` replica while it embeds a batch of 32.
 *
 *   SENTINAL_TEST_PG_URL=postgres://… \
 *   SENTINAL_KNOWLEDGE_SERVER_MODEL_CACHE=<dir> \
 *     bun src/knowledge/server/bench/embed-load.bench.ts
 *
 * Real model, real Postgres, real HTTP. Not a test: the name keeps it out
 * of `bun test`. Prints one JSON report (latencies in ms).
 */
import { SQL } from "bun";
import { newUuidV7 } from "../../protocol/index.js";
import { loadServerConfig } from "../config.js";
import { startServer } from "../serve.js";
import { runMigrations } from "../storage/pg/migrate.js";
import { pgTestEnv } from "../testing/pg-harness.js";
import { percentiles } from "./stats.js";

const SEED = 200;
const BATCH = 32;
const CLIENTS = 4;
const BASELINE_REQUESTS = 400;
const PROJECT = "pid1_" + "b".repeat(64);
const WORDS = (
  "sidecar socket retry fallback port worktree slot pool tenant embed " +
  "queue vector index search ranking freshness session context budget " +
  "token migration role policy"
).split(" ");

function text(seed: number, words: number): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++) {
    out.push(WORDS[(seed * 7 + i * 13) % WORDS.length]!);
  }
  return out.join(" ");
}

async function main(): Promise<void> {
  const env = pgTestEnv();
  if ("skip" in env) throw new Error(env.skip);
  const pg = await env.create();
  const owner = new SQL({ url: pg.ownerUrl, max: 1 });
  await runMigrations(owner, { appRole: pg.appRole });
  await owner.close();
  const cfg = loadServerConfig({
    ...process.env,
    SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: pg.appUrl,
    SENTINAL_KNOWLEDGE_SERVER_PORT: "0",
    SENTINAL_KNOWLEDGE_SERVER_ROLE: "all",
  });
  const server = await startServer(cfg, { version: "bench" });
  const base = `${server.url}/v1/projects/${PROJECT}`;
  try {
    for (let i = 0; (await fetch(`${server.url}/readyz`)).status !== 200; i++) {
      if (i > 600) throw new Error("server never became ready");
      await Bun.sleep(100);
    }
    const write = async (i: number, words: number) => {
      const r = await fetch(`${base}/observations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uid: newUuidV7(),
          sessionId: "bench",
          type: "decision",
          title: `bench ${i}: ${text(i, 8)}`,
          content: text(i + 1, words),
          timestamp: Date.now(),
          visibility: "team",
        }),
      });
      await r.arrayBuffer();
      if (r.status !== 201 && r.status !== 200) {
        throw new Error(`write ${i}: HTTP ${r.status}`);
      }
    };
    const pending = async () => {
      const r = await fetch(`${base}/stats`);
      return ((await r.json()) as { pendingEmbeddings: number })
        .pendingEmbeddings;
    };
    const drained = async () => {
      while ((await pending()) > 0) await Bun.sleep(50);
    };
    const search = async (i: number) => {
      const t = performance.now();
      const r = await fetch(`${base}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: text(i, 6), limit: 10 }),
      });
      await r.arrayBuffer();
      if (r.status !== 200) throw new Error(`search: HTTP ${r.status}`);
      return performance.now() - t;
    };

    for (let i = 0; i < SEED; i++) await write(i, 120);
    await drained();

    let n = 0;
    const baseline: number[] = [];
    await Promise.all(
      Array.from({ length: CLIENTS }, async () => {
        while (n < BASELINE_REQUESTS) baseline.push(await search(n++));
      }),
    );

    // ~400-word documents: several chunks each, a heavy realistic batch.
    // Run twice: the first batch also pays one-time costs (new input shapes).
    const batches: { batchMs: number; latencies: number[] }[] = [];
    for (let round = 0; round < 2; round++) {
      // Clients start BEFORE the writes: the queue wakes on the first write,
      // so the whole batch is embedded inside the measured window.
      const latencies: number[] = [];
      let done = false;
      const t0 = performance.now();
      const clients = Array.from({ length: CLIENTS }, async () => {
        while (!done) latencies.push(await search(n++));
      });
      for (let i = 0; i < BATCH; i++) {
        await write(SEED + round * BATCH + i, 400);
      }
      await drained();
      const batchMs = performance.now() - t0;
      done = true;
      await Promise.all(clients);
      batches.push({ batchMs, latencies });
    }

    console.log(
      JSON.stringify(
        {
          model: "Xenova/gte-small q8",
          seed: SEED,
          batch: BATCH,
          clients: CLIENTS,
          baseline: percentiles(baseline),
          duringBatch: batches.map((x) => ({
            batchMs: Math.round(x.batchMs),
            ...percentiles(x.latencies),
          })),
        },
        null,
        2,
      ),
    );
  } finally {
    await server.stop();
    await pg.dispose();
  }
}

await main();
