/**
 * `sentinal knowledge-server canary` — one-shot recall canary (Phase 4
 * Task 11) for a CronJob: HNSW vs exact recall@10 on each target, one line
 * per target, exit 1 when any target is below the threshold, unassigned or
 * failed. Connects as the app role (`DATABASE_URL`, RLS applies) and reads
 * team rows only (subject `canary`). Imports the server lazily.
 */
import type { KnowledgeServerSubcommand } from "./knowledge-server-subcommands.js";

const PREFIX = "SENTINAL_KNOWLEDGE_SERVER_";

export const canary: KnowledgeServerSubcommand = {
  name: "canary",
  description: "Run the HNSW recall canary once (exit 1 below recall@10 0.95)",
  configure(cmd) {
    cmd.option(
      "--targets <list>",
      `comma list of <tenant>/<projectId> (env ${PREFIX}CANARY_TARGETS)`,
    );
  },
  async action(opts) {
    const { SQL } = await import("bun");
    const { loadServerConfig, requireDatabaseUrl } =
      await import("../../knowledge/server/config.js");
    const { canaryReport, parseCanaryTargets, runCanaryTargets } =
      await import("../../knowledge/server/canary-schedule.js");
    const { createServerEmbedder } =
      await import("../../knowledge/server/embed/provider.js");
    const { createPgStorage } =
      await import("../../knowledge/server/storage/pg/storage.js");
    let code: number;
    let sql: InstanceType<typeof SQL> | null = null;
    let embedder: ReturnType<typeof createServerEmbedder> | null = null;
    try {
      const cfg = loadServerConfig(process.env);
      const targets =
        opts.targets !== undefined
          ? parseCanaryTargets(String(opts.targets))
          : cfg.canaryTargets;
      if (targets.length === 0) {
        throw new Error(
          `no targets: pass --targets or set ${PREFIX}CANARY_TARGETS`,
        );
      }
      sql = new SQL({ url: requireDatabaseUrl(cfg, "serve"), max: 2 });
      embedder = createServerEmbedder({
        cacheDir: cfg.modelCache,
        localModelPath: cfg.modelPath,
        offline: cfg.modelOffline,
        threads: cfg.embedThreads,
      });
      await embedder.warmup();
      const storage = createPgStorage(sql, {
        exactMaxRows: cfg.exactMaxRows,
        efSearch: cfg.efSearch,
        modelId: embedder.modelKey,
      });
      const report = canaryReport(
        await runCanaryTargets({ storage, embedder, targets }),
      );
      for (const line of report.lines) console.log(line);
      code = report.code;
    } catch (e) {
      console.error(`knowledge-server: ${e instanceof Error ? e.message : e}`);
      code = 1;
    } finally {
      await embedder?.close();
      await sql?.close();
    }
    process.exit(code);
  },
};
