/**
 * The recall canary without an HTTP principal: the one-shot CLI
 * (`knowledge-server canary`, a Phase 7 CronJob) and the optional
 * in-process interval (`CANARY_INTERVAL_MS`, default 0 = off).
 *
 * Targets are explicit `tenant/projectId` pairs (`CANARY_TARGETS` or CLI
 * flags): listing large projects across tenants would need an RLS bypass.
 * Each target runs as the subject `canary`, so it reads team rows only
 * (private rows of any author are invisible, as for every other caller).
 * The gauges carry no labels (never project ids), so with several targets
 * they report the WORST recall and pass only when every target passed.
 */
import type { Embedder } from "../../retrieval/index.js";
import { PROJECT_ID_RE } from "../protocol/ids.js";
import type { CanaryResponse } from "../protocol/server-admin.js";
import type { AppLog } from "./app.js";
import { runRecallCanary } from "./canary.js";
import type { ServerMetrics } from "./metrics.js";
import { errorText } from "./redact.js";
import type { ServerStorage } from "./storage/server-types.js";

export const CANARY_SUBJECT = "canary";

export interface CanaryTarget {
  tenantId: string;
  projectId: string;
}

export function parseCanaryTargets(spec: string): CanaryTarget[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const slash = entry.indexOf("/");
      const tenantId = entry.slice(0, slash);
      const projectId = entry.slice(slash + 1);
      if (slash <= 0 || !PROJECT_ID_RE.test(projectId)) {
        throw new Error(`canary target must be <tenant>/<projectId>: ${entry}`);
      }
      return { tenantId, projectId };
    });
}

export type TargetResult = CanaryTarget &
  ({ result: CanaryResponse } | { error: string });

export async function runCanaryTargets(a: {
  storage: ServerStorage;
  embedder: Embedder;
  targets: readonly CanaryTarget[];
  metrics?: Pick<
    ServerMetrics,
    "recallCanary" | "recallCanaryLastRun" | "recallCanaryPass"
  >;
  log?: AppLog;
  now?: () => number;
}): Promise<{ pass: boolean; results: TargetResult[] }> {
  const results: TargetResult[] = [];
  for (const t of a.targets) {
    try {
      const scope = { tenantId: t.tenantId, subject: CANARY_SUBJECT };
      const namespace = await a.storage.getAssignment(scope, t.projectId);
      if (!namespace) {
        results.push({ ...t, error: "project is not assigned" });
        continue;
      }
      const result = await runRecallCanary({
        storage: a.storage,
        embedder: a.embedder,
        ps: { ...scope, projectId: t.projectId, namespace },
        log: a.log,
      });
      results.push({ ...t, result });
    } catch (e) {
      results.push({ ...t, error: errorText(e) });
    }
  }
  const recalls = results.map((r) => ("result" in r ? r.result.recallAt10 : 0));
  const pass =
    results.length > 0 && results.every((r) => "result" in r && r.result.pass);
  a.metrics?.recallCanary.set({}, recalls.length ? Math.min(...recalls) : 0);
  a.metrics?.recallCanaryLastRun.set(
    {},
    Math.floor((a.now ?? Date.now)() / 1000),
  );
  a.metrics?.recallCanaryPass.set({}, pass ? 1 : 0);
  return { pass, results };
}

/** The one-shot CLI's output: a line per target; exit 1 unless all passed. */
export function canaryReport(r: {
  pass: boolean;
  results: readonly TargetResult[];
}): { code: 0 | 1; lines: string[] } {
  const lines = r.results.map((t) => {
    const who = `${t.tenantId}/${t.projectId}`;
    if (!("result" in t)) return `FAIL ${who} ${t.error}`;
    const x = t.result;
    return `${x.pass ? "PASS" : "FAIL"} ${who} recall@10 ${x.recallAt10.toFixed(3)} (${x.queries} queries, ${x.plan})`;
  });
  return { code: r.pass && r.results.length > 0 ? 0 : 1, lines };
}

/** Run `fn` every `intervalMs` (0 = never), one run at a time. */
export function startCanaryInterval(
  intervalMs: number,
  fn: () => Promise<void>,
): () => void {
  if (intervalMs <= 0) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try {
      await fn();
    } catch {
      /* the run logs its own failures */
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
