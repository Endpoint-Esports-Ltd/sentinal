import { describe, expect, it } from "bun:test";
import { histogramQuantile, k6Rows, parseBuckets } from "./report.js";

const scrape = (b: number[]) => `# TYPE sentinal_embedding_lag_seconds histogram
sentinal_embedding_lag_seconds_bucket{le="0.5"} ${b[0]}
sentinal_embedding_lag_seconds_bucket{le="1"} ${b[1]}
sentinal_embedding_lag_seconds_bucket{le="2"} ${b[2]}
sentinal_embedding_lag_seconds_bucket{le="+Inf"} ${b[3]}
sentinal_search_stage_seconds_bucket{stage="embed",plan="exact",le="0.01"} 5
sentinal_search_stage_seconds_bucket{stage="embed",plan="exact",le="+Inf"} 6
sentinal_search_stage_seconds_bucket{stage="db",plan="exact",le="0.01"} 1
`;

describe("load report", () => {
  it("should parse cumulative buckets for a metric and label filter", () => {
    expect(
      parseBuckets(scrape([1, 2, 3, 4]), "sentinal_search_stage_seconds", {
        stage: "embed",
      }),
    ).toEqual([
      [0.01, 5],
      [Infinity, 6],
    ]);
  });

  it("should interpolate a quantile from the delta of two scrapes", () => {
    const before = parseBuckets(
      scrape([0, 0, 0, 0]),
      "sentinal_embedding_lag_seconds",
    );
    const after = parseBuckets(
      scrape([50, 90, 100, 100]),
      "sentinal_embedding_lag_seconds",
    );
    // 95th of 100: in the (1, 2] bucket, 5 of 10 → 1.5 s.
    expect(histogramQuantile(after, 0.95, before)).toBeCloseTo(1.5, 6);
    expect(histogramQuantile(after, 0.5, before)).toBeCloseTo(0.5, 6);
  });

  it("should report the bucket bound when the quantile is in +Inf, and null without samples", () => {
    const b = parseBuckets(
      scrape([0, 0, 0, 10]),
      "sentinal_embedding_lag_seconds",
    );
    expect(histogramQuantile(b, 0.95)).toBe(2);
    expect(histogramQuantile([], 0.95)).toBeNull();
  });

  it("should list tagged k6 duration metrics with percentiles and verdicts", () => {
    const rows = k6Rows({
      metrics: {
        "http_req_duration{name:search,size:1000}": {
          values: { "p(50)": 10, "p(95)": 40, "p(99)": 70, count: 5 },
          thresholds: { "p(95)<=80": { ok: true }, "p(50)<=30": { ok: true } },
        },
        "http_req_duration{name:write}": {
          values: { "p(50)": 20, "p(95)": 60, "p(99)": 90 },
          thresholds: { "p(95)<=50": { ok: false } },
        },
        http_reqs: { values: { count: 3 } },
      },
    });
    expect(rows).toEqual([
      { metric: "name:search,size:1000", p50: 10, p95: 40, p99: 70, ok: true },
      { metric: "name:write", p50: 20, p95: 60, p99: 90, ok: false },
    ]);
  });
});
