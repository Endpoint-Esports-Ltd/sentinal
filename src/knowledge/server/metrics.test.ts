import { describe, expect, it } from "bun:test";
import {
  createRegistry,
  createServerMetrics,
  routeTemplate,
} from "./metrics.js";

describe("createRegistry", () => {
  it("should render counters, gauges and histograms in Prometheus text", () => {
    const r = createRegistry();
    const c = r.counter("x_total", "Things.", ["result"]);
    c.inc({ result: "hit" });
    c.inc({ result: "hit" }, 2);
    const g = r.gauge("x_ok", "Ok.");
    g.set({}, 1);
    const h = r.histogram("x_seconds", "Time.", ["stage"], [0.1, 1]);
    h.observe({ stage: "db" }, 0.05);
    h.observe({ stage: "db" }, 0.5);
    h.observe({ stage: "db" }, 5);
    const text = r.render();
    expect(text).toContain("# HELP x_total Things.\n# TYPE x_total counter\n");
    expect(text).toContain('x_total{result="hit"} 3\n');
    expect(text).toContain("# TYPE x_ok gauge\nx_ok 1\n");
    expect(text).toContain('x_seconds_bucket{stage="db",le="0.1"} 1\n');
    expect(text).toContain('x_seconds_bucket{stage="db",le="1"} 2\n');
    expect(text).toContain('x_seconds_bucket{stage="db",le="+Inf"} 3\n');
    expect(text).toContain('x_seconds_sum{stage="db"} 5.55\n');
    expect(text).toContain('x_seconds_count{stage="db"} 3\n');
  });

  it("should reject undeclared label names and unsafe label values", () => {
    const r = createRegistry();
    const c = r.counter("y_total", "Y.", ["route"]);
    expect(() => c.inc({ project: "p" } as never)).toThrow();
    // Values are templates/enums only: never ids, subjects or query text.
    expect(() => c.inc({ route: "pid1_" + "a".repeat(64) })).toThrow();
    expect(() => c.inc({ route: "how do we deploy" })).toThrow();
    expect(() => c.inc({ route: 'x"y' })).toThrow();
    c.inc({ route: "/v1/projects/{pid}/search" });
  });

  it("should run collectors before rendering", () => {
    const r = createRegistry();
    const g = r.gauge("w_ok", "W.");
    let v = 0;
    r.collect(() => g.set({}, ++v));
    expect(r.render()).toContain("w_ok 1\n");
    expect(r.render()).toContain("w_ok 2\n");
  });

  it("should refuse duplicate metric names", () => {
    const r = createRegistry();
    r.gauge("z", "Z.");
    expect(() => r.gauge("z", "Z.")).toThrow();
  });
});

describe("routeTemplate", () => {
  it("should turn named groups into {name} placeholders", () => {
    expect(
      routeTemplate(
        /^\/v1\/projects\/(?<pid>[^/]+)\/observations\/(?<id>[0-9]+)\/share$/,
      ),
    ).toBe("/v1/projects/{pid}/observations/{id}/share");
    expect(routeTemplate(/^\/v1\/search\/related$/)).toBe("/v1/search/related");
    expect(routeTemplate(/^\/healthz$/)).toBe("/healthz");
  });
});

describe("createServerMetrics", () => {
  it("should declare the Truth 5 series", () => {
    const m = createServerMetrics();
    m.searchStage.observe({ stage: "db", plan: "exact" }, 0.01);
    m.resultCache.inc({ result: "miss" });
    m.tokensFileOk.set({}, 1);
    m.embeddingLag.observe({}, 2);
    const text = m.registry.render();
    for (const s of [
      "sentinal_search_stage_seconds_bucket",
      "sentinal_result_cache_total",
      "sentinal_tokens_file_ok",
      "sentinal_embedding_lag_seconds",
      "sentinal_http_request_seconds",
      "sentinal_recall_canary",
    ]) {
      expect(text).toContain(s);
    }
  });
});
