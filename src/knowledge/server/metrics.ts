/**
 * Prometheus metrics for the knowledge server (Phase 4): a small registry
 * (counters, gauges, histograms, text exposition 0.0.4) and the server's
 * series.
 *
 * Approval condition: labels NEVER carry project ids, subjects, tokens or
 * query text. Every metric declares its label names up front, and every
 * label value must be a short template/enum token — no whitespace, no
 * quotes, and no long hex run (project ids, hashes, token material) — or
 * the call throws, so a careless label fails its test instead of leaking.
 */

type Labels = Record<string, string>;

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const VALUE_RE = /^[A-Za-z0-9_./{}:+-]{1,120}$/;
const SECRET_RUN = /[0-9a-fA-F]{16,}/;

function checkLabels(declared: readonly string[], labels: Labels): void {
  for (const [k, v] of Object.entries(labels)) {
    if (!declared.includes(k)) throw new Error(`undeclared label ${k}`);
    if (!VALUE_RE.test(v) || SECRET_RUN.test(v)) {
      throw new Error(`unsafe value for label ${k}`);
    }
  }
}

const labelKey = (declared: readonly string[], labels: Labels) =>
  declared
    .filter((k) => labels[k] !== undefined)
    .map((k) => `${k}="${labels[k]}"`)
    .join(",");

const fmt = (n: number) =>
  Number.isFinite(n)
    ? String(Number(n.toPrecision(12)))
    : n > 0
      ? "+Inf"
      : "-Inf";

const series = (name: string, key: string, value: number, extra = "") => {
  const all = [key, extra].filter(Boolean).join(",");
  return `${name}${all ? `{${all}}` : ""} ${fmt(value)}\n`;
};

export interface Counter {
  inc(labels?: Labels, by?: number): void;
}
export interface Gauge {
  set(labels: Labels, value: number): void;
}
export interface Histogram {
  observe(labels: Labels, value: number): void;
}

export interface Registry {
  counter(name: string, help: string, labels?: readonly string[]): Counter;
  gauge(name: string, help: string, labels?: readonly string[]): Gauge;
  histogram(
    name: string,
    help: string,
    labels?: readonly string[],
    buckets?: readonly number[],
  ): Histogram;
  /** Run `fn` before every render (refresh gauges at scrape time). */
  collect(fn: () => void): void;
  render(): string;
}

/** Seconds buckets from 1 ms to 30 s. */
export const SECONDS_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

interface HistogramData {
  counts: number[];
  sum: number;
  count: number;
}

function header(name: string, help: string, type: string): string {
  return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n`;
}

function renderHistogram(
  name: string,
  bounds: readonly number[],
  data: Map<string, HistogramData>,
): string {
  let out = "";
  for (const [k, d] of data) {
    for (let i = 0; i < bounds.length; i++) {
      const le = 'le="' + fmt(bounds[i]!) + '"';
      out += series(name + "_bucket", k, d.counts[i] ?? 0, le);
    }
    out += series(name + "_bucket", k, d.count, 'le="+Inf"');
    out += series(name + "_sum", k, d.sum);
    out += series(name + "_count", k, d.count);
  }
  return out;
}

function observeInto(
  data: Map<string, HistogramData>,
  bounds: readonly number[],
  k: string,
  value: number,
): void {
  let d = data.get(k);
  if (!d) {
    d = { counts: bounds.map(() => 0), sum: 0, count: 0 };
    data.set(k, d);
  }
  for (let i = 0; i < bounds.length; i++) {
    if (value <= bounds[i]!) d.counts[i] = (d.counts[i] ?? 0) + 1;
  }
  d.sum += value;
  d.count += 1;
}

export function createRegistry(): Registry {
  const renderers = new Map<string, () => string>();
  const collectors: (() => void)[] = [];
  function register(name: string, render: () => string): void {
    if (!NAME_RE.test(name)) throw new Error(`bad metric name ${name}`);
    if (renderers.has(name)) throw new Error(`duplicate metric ${name}`);
    renderers.set(name, render);
  }

  function scalar(
    type: "counter" | "gauge",
    name: string,
    help: string,
    declared: readonly string[],
  ): (labels: Labels, f: (cur: number) => number) => void {
    const values = new Map<string, number>();
    register(name, () => {
      let out = header(name, help, type);
      for (const [k, v] of values) out += series(name, k, v);
      return out;
    });
    return (labels, f) => {
      checkLabels(declared, labels);
      const k = labelKey(declared, labels);
      values.set(k, f(values.get(k) ?? 0));
    };
  }

  return {
    counter(name, help, declared = []) {
      const update = scalar("counter", name, help, declared);
      return { inc: (labels = {}, by = 1) => update(labels, (c) => c + by) };
    },
    gauge(name, help, declared = []) {
      const update = scalar("gauge", name, help, declared);
      return { set: (labels, value) => update(labels, () => value) };
    },
    histogram(name, help, declared = [], buckets = SECONDS_BUCKETS) {
      const bounds = [...buckets].sort((x, y) => x - y);
      const data = new Map<string, HistogramData>();
      register(
        name,
        () =>
          header(name, help, "histogram") + renderHistogram(name, bounds, data),
      );
      return {
        observe(labels, value) {
          checkLabels(declared, labels);
          observeInto(data, bounds, labelKey(declared, labels), value);
        },
      };
    },
    collect: (fn) => void collectors.push(fn),
    render() {
      for (const c of collectors) c();
      return [...renderers.values()].map((r) => r()).join("");
    },
  };
}

/** `/^\/v1\/projects\/(?<pid>[^/]+)\/x$/` → `/v1/projects/{pid}/x`. */
export function routeTemplate(path: RegExp): string {
  return path.source
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\(\?<(\w+)>[^)]*\)/g, "{$1}")
    .replace(/\\\//g, "/");
}

export type ServerMetrics = ReturnType<typeof createServerMetrics>;

export function createServerMetrics(registry: Registry = createRegistry()) {
  return {
    registry,
    httpRequests: registry.counter(
      "sentinal_http_requests_total",
      "HTTP requests by route template, method and status.",
      ["route", "method", "status"],
    ),
    httpSeconds: registry.histogram(
      "sentinal_http_request_seconds",
      "HTTP request duration by route template and method.",
      ["route", "method"],
    ),
    searchStage: registry.histogram(
      "sentinal_search_stage_seconds",
      "Search time per stage (embed, db, rank, serialize) and vector plan.",
      ["stage", "plan"],
    ),
    searchPrune: registry.counter(
      "sentinal_search_prune_total",
      "Keyword-list MaxScore pruning by result (hit = pruned list kept, fallback = full statement re-run).",
      ["result"],
    ),
    resultCache: registry.counter(
      "sentinal_result_cache_total",
      "Search result cache lookups by result (hit, miss).",
      ["result"],
    ),
    queueWait: registry.histogram(
      "sentinal_embed_queue_wait_seconds",
      "Time from enqueue to claim of an embed job.",
    ),
    embeddingLag: registry.histogram(
      "sentinal_embedding_lag_seconds",
      "Time from enqueue until the observation's vectors are stored.",
      [],
      [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900],
    ),
    documentEmbed: registry.histogram(
      "sentinal_embed_document_seconds",
      "Embedding time per document.",
    ),
    tokensFileOk: registry.gauge(
      "sentinal_tokens_file_ok",
      "1 when the tokens file loaded and validated, else 0 (absent when unused).",
    ),
    tokensFileTokens: registry.gauge(
      "sentinal_tokens_file_tokens",
      "Tokens in the loaded tokens file.",
    ),
    recallCanary: registry.gauge(
      "sentinal_recall_canary",
      "Last recall@10 of the HNSW path against an exact scan.",
    ),
    recallCanaryLastRun: registry.gauge(
      "sentinal_recall_canary_last_run_timestamp_seconds",
      "When the recall canary last ran (Unix seconds).",
    ),
    recallCanaryPass: registry.gauge(
      "sentinal_recall_canary_pass",
      "1 when the last canary met the 0.95 floor, else 0.",
    ),
  };
}
