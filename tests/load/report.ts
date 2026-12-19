#!/usr/bin/env bun
/**
 * Load-suite report (Phase 4 Task 15): `bun tests/load/report.ts <out>`
 * turns run.sh's k6 summaries (`<out>/out/*.json`) and /metrics scrapes
 * (`<out>/out/<label>.<role>.{before,after}.metrics`) into markdown tables.
 * Server histograms are reported as the quantile of the delta between the
 * two scrapes (linear interpolation inside a bucket, as Prometheus does).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Buckets = [le: number, count: number][];

/** Cumulative buckets of `<metric>_bucket` whose labels include `filter`. */
export function parseBuckets(
  text: string,
  metric: string,
  filter: Record<string, string> = {},
): Buckets {
  const out = new Map<number, number>();
  const re = new RegExp(`^${metric}_bucket\\{([^}]*)\\} ([0-9.e+-]+)$`);
  for (const line of text.split("\n")) {
    const m = re.exec(line.trim());
    if (!m) continue;
    const labels = Object.fromEntries(
      [...m[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1]!, x[2]!]),
    );
    if (Object.entries(filter).some(([k, v]) => labels[k] !== v)) continue;
    const le = labels.le === "+Inf" ? Infinity : Number(labels.le);
    out.set(le, (out.get(le) ?? 0) + Number(m[2]));
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]);
}

/** Quantile `q` of `after − before` (seconds); null without samples. */
export function histogramQuantile(
  after: Buckets,
  q: number,
  before: Buckets = [],
): number | null {
  const prior = new Map(before);
  const b = after.map(([le, c]) => [le, c - (prior.get(le) ?? 0)] as const);
  const total = b.at(-1)?.[1] ?? 0;
  if (total <= 0) return null;
  const rank = q * total;
  let prevLe = 0;
  let prevCount = 0;
  for (const [le, count] of b) {
    if (count >= rank) {
      if (le === Infinity) return prevLe;
      const inBucket = count - prevCount;
      return inBucket <= 0
        ? le
        : prevLe + ((le - prevLe) * (rank - prevCount)) / inBucket;
    }
    prevLe = le;
    prevCount = count;
  }
  return prevLe;
}

export interface K6Row {
  metric: string;
  p50: number;
  p95: number;
  p99: number;
  ok: boolean | null;
}

interface K6Summary {
  metrics: Record<
    string,
    {
      values: Record<string, number>;
      thresholds?: Record<string, { ok: boolean }>;
    }
  >;
}

/** Tagged `http_req_duration{…}` sub-metrics, in summary order. */
export function k6Rows(summary: K6Summary): K6Row[] {
  const rows: K6Row[] = [];
  for (const [name, m] of Object.entries(summary.metrics)) {
    const tag = /^http_req_duration\{(.+)\}$/.exec(name);
    if (!tag) continue;
    const verdicts = Object.values(m.thresholds ?? {});
    rows.push({
      metric: tag[1]!,
      p50: m.values["p(50)"] ?? m.values.med ?? NaN,
      p95: m.values["p(95)"] ?? NaN,
      p99: m.values["p(99)"] ?? NaN,
      ok: verdicts.length ? verdicts.every((v) => v.ok) : null,
    });
  }
  return rows;
}

const ms = (x: number | null) =>
  x === null ? "–" : `${(x * 1000).toFixed(1)}`;

function serverRows(dir: string, label: string): string[] {
  const lines: string[] = [];
  for (const role of ["api", "embed", "all"]) {
    const a = join(dir, `${label}.${role}.after.metrics`);
    const b = join(dir, `${label}.${role}.before.metrics`);
    if (!existsSync(a)) continue;
    const after = readFileSync(a, "utf8");
    const before = existsSync(b) ? readFileSync(b, "utf8") : "";
    const show = (what: string, metric: string, filter = {}) => {
      const A = parseBuckets(after, metric, filter);
      const B = parseBuckets(before, metric, filter);
      const p50 = histogramQuantile(A, 0.5, B);
      if (p50 === null) return;
      lines.push(
        `| ${label} (${role}) | ${what} | ${ms(p50)} | ${ms(histogramQuantile(A, 0.95, B))} | ${ms(histogramQuantile(A, 0.99, B))} |`,
      );
    };
    show("query embedding", "sentinal_search_stage_seconds", {
      stage: "embed",
    });
    show("search db stage", "sentinal_search_stage_seconds", { stage: "db" });
    show("embedding lag", "sentinal_embedding_lag_seconds");
    show("embed queue wait", "sentinal_embed_queue_wait_seconds");
  }
  return lines;
}

function main(out: string) {
  const dir = join(out, "out");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  console.log("| Run | Requests | p50 ms | p95 ms | p99 ms | SLO |");
  console.log("| --- | --- | --- | --- | --- | --- |");
  for (const f of files) {
    const label = f.replace(/\.json$/, "");
    const summary = JSON.parse(readFileSync(join(dir, f), "utf8")) as K6Summary;
    for (const r of k6Rows(summary)) {
      const verdict = r.ok === null ? "" : r.ok ? "pass" : "FAIL";
      console.log(
        `| ${label} | ${r.metric} | ${r.p50.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.p99.toFixed(1)} | ${verdict} |`,
      );
    }
  }
  console.log("\n| Run | Server histogram | p50 ms | p95 ms | p99 ms |");
  console.log("| --- | --- | --- | --- | --- |");
  for (const f of files) {
    for (const line of serverRows(dir, f.replace(/\.json$/, "")))
      console.log(line);
  }
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: report.ts <out dir>");
    process.exit(2);
  }
  main(out);
}
