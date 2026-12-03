import { describe, expect, it } from "vitest";
import {
  createPrometheusMetrics,
  escapeLabelValue,
  OVERFLOW_LABEL,
  PROMETHEUS_CONTENT_TYPE,
} from "../src/observability/index.js";

/** Grammar of text format 0.0.4 lines this module emits. */
const COMMENT = /^# (HELP|TYPE) [a-zA-Z_:][a-zA-Z0-9_:]* .*$/;
const SAMPLE = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{([a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*",?)*\})? (?:[+-]?Inf|NaN|-?[0-9.eE+-]+)$/;

function sampleValue(text: string, line: string): number {
  const found = text.split("\n").find((l) => l.startsWith(line + " "));
  if (!found) throw new Error("no sample " + line + "\n" + text);
  return Number(found.slice(line.length + 1));
}

describe("createPrometheusMetrics", () => {
  it("renders valid text exposition with HELP and TYPE once per family", () => {
    const metrics = createPrometheusMetrics();
    metrics.observeRequest("/accounts/{id}", 200, 12);
    metrics.observeRequest("/accounts/{id}", 404, 3);
    metrics.observeUpstream("getLedgerEntries", "ok", 40);
    metrics.observeUpstream("getEvents", "timeout", 30_000);
    const text = metrics.render();
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.trimEnd().split("\n");
    for (const line of lines) {
      expect(COMMENT.test(line) || SAMPLE.test(line), line).toBe(true);
    }
    const types = lines.filter((l) => l.startsWith("# TYPE "));
    expect(types).toEqual([
      "# TYPE stellar_port_http_requests_total counter",
      "# TYPE stellar_port_http_request_duration_seconds histogram",
      "# TYPE stellar_port_upstream_requests_total counter",
      "# TYPE stellar_port_upstream_request_duration_seconds histogram",
      "# TYPE stellar_port_metrics_label_overflow_total counter",
    ]);
    expect(PROMETHEUS_CONTENT_TYPE).toBe("text/plain; version=0.0.4; charset=utf-8");
  });

  it("counts requests by route and status", () => {
    const metrics = createPrometheusMetrics();
    metrics.observeRequest("/payments", 200, 1);
    metrics.observeRequest("/payments", 200, 1);
    metrics.observeRequest("/payments", 503, 1);
    const text = metrics.render();
    expect(sampleValue(text, 'stellar_port_http_requests_total{route="/payments",code="200"}')).toBe(2);
    expect(sampleValue(text, 'stellar_port_http_requests_total{route="/payments",code="503"}')).toBe(1);
  });

  it("emits cumulative histogram buckets, +Inf, sum and count in seconds", () => {
    const metrics = createPrometheusMetrics({ bucketsSeconds: [0.01, 0.1, 1] });
    metrics.observeRequest("/", 200, 5); // 0.005 s
    metrics.observeRequest("/", 200, 50); // 0.05 s
    metrics.observeRequest("/", 200, 5000); // 5 s
    const text = metrics.render();
    const base = 'stellar_port_http_request_duration_seconds';
    expect(sampleValue(text, `${base}_bucket{route="/",le="0.01"}`)).toBe(1);
    expect(sampleValue(text, `${base}_bucket{route="/",le="0.1"}`)).toBe(2);
    expect(sampleValue(text, `${base}_bucket{route="/",le="1"}`)).toBe(2);
    expect(sampleValue(text, `${base}_bucket{route="/",le="+Inf"}`)).toBe(3);
    expect(sampleValue(text, `${base}_count{route="/"}`)).toBe(3);
    expect(sampleValue(text, `${base}_sum{route="/"}`)).toBeCloseTo(5.055, 9);
  });

  it("caps route and method cardinality with an overflow bucket", () => {
    const metrics = createPrometheusMetrics({ maxRoutes: 2, maxMethods: 1 });
    metrics.observeRequest("/a", 200, 1);
    metrics.observeRequest("/b", 200, 1);
    metrics.observeRequest("/c", 200, 1);
    metrics.observeRequest("/d", 200, 1);
    metrics.observeRequest("/a", 200, 1);
    metrics.observeUpstream("getHealth", "ok", 1);
    metrics.observeUpstream("getEvents", "ok", 1);
    const text = metrics.render();
    expect(text).not.toContain('route="/c"');
    expect(text).not.toContain('route="/d"');
    expect(sampleValue(text, `stellar_port_http_requests_total{route="${OVERFLOW_LABEL}",code="200"}`)).toBe(2);
    expect(sampleValue(text, 'stellar_port_http_requests_total{route="/a",code="200"}')).toBe(2);
    expect(sampleValue(text, `stellar_port_upstream_requests_total{method="${OVERFLOW_LABEL}",outcome="ok"}`)).toBe(1);
    expect(sampleValue(text, 'stellar_port_metrics_label_overflow_total{label="route"}')).toBe(2);
    expect(sampleValue(text, 'stellar_port_metrics_label_overflow_total{label="method"}')).toBe(1);
  });

  it("keeps the series count bounded under many distinct routes", () => {
    const metrics = createPrometheusMetrics({ maxRoutes: 8 });
    for (let i = 0; i < 10_000; i += 1) metrics.observeRequest("/accounts/G" + i, 200, 1);
    const routes = new Set(metrics.render().match(/route="[^"]*"/g));
    expect(routes.size).toBe(9); // 8 kept + other
  });

  it("escapes label values", () => {
    expect(escapeLabelValue('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
    const metrics = createPrometheusMetrics();
    metrics.observeRequest('/x"\n', 200, 1);
    expect(metrics.render()).toContain('route="/x\\"\\n"');
  });

  it("never throws on bad input and maps invalid status and outcome to other", () => {
    const metrics = createPrometheusMetrics();
    const anyMetrics = metrics as unknown as {
      observeRequest(route: unknown, status: unknown, ms: unknown): void;
      observeUpstream(method: unknown, outcome: unknown, ms: unknown): void;
    };
    expect(() => {
      anyMetrics.observeRequest(undefined, Number.NaN, Number.NaN);
      anyMetrics.observeRequest({ toString: () => { throw new Error("boom"); } }, 200, 1);
      anyMetrics.observeRequest("/", 999, -5);
      anyMetrics.observeUpstream(null, "weird", Infinity);
    }).not.toThrow();
    const text = metrics.render();
    expect(text).toContain('code="other"');
    expect(text).toContain('outcome="other"');
    // a negative duration counts as zero, a NaN duration is not observed
    expect(sampleValue(text, 'stellar_port_http_request_duration_seconds_sum{route="/"}')).toBe(0);
  });

  it("renders only HELP and TYPE before any observation", () => {
    const text = createPrometheusMetrics().render();
    expect(text.split("\n").filter((l) => l && !l.startsWith("#") && !l.includes("overflow"))).toEqual([]);
  });

  it("renders gauges read at render time and skips readers that fail", () => {
    let open = 2;
    const metrics = createPrometheusMetrics({
      gauges: [
        { name: "sse_open_streams", help: "Event streams open right now.", read: () => open },
        { name: "broken", help: "throws", read: () => { throw new Error("x"); } },
        { name: "nan", help: "not a number", read: () => Number.NaN },
      ],
    });
    expect(metrics.render()).toContain("# HELP stellar_port_sse_open_streams Event streams open right now.\n# TYPE stellar_port_sse_open_streams gauge\nstellar_port_sse_open_streams 2\n");
    open = 0;
    const text = metrics.render();
    expect(text).toContain("stellar_port_sse_open_streams 0\n");
    expect(text).not.toContain("stellar_port_broken");
    expect(text).not.toContain("stellar_port_nan");
  });
});
