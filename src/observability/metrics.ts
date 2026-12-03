import type { PortMetrics } from "../contracts.js";

/**
 * Prometheus metrics for the bridge, implementing `PortMetrics`.
 *
 * Text exposition format 0.0.4, no dependency. Label cardinality is bounded:
 * at most `maxRoutes` distinct route labels and `maxMethods` distinct upstream
 * method labels are kept; later values are counted under `other`. Every hook
 * swallows its own errors, because metrics must never break a request.
 */

/** The content type of the exposition, for the `GET /metrics` response. */
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** The label value used once a label has reached its cardinality cap. */
export const OVERFLOW_LABEL = "other";

/** Default histogram buckets, in seconds. */
export const DEFAULT_BUCKETS_SECONDS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

export interface PrometheusMetricsOptions {
  /** Distinct route label values kept before `other`. Default 64. */
  readonly maxRoutes?: number;
  /** Distinct upstream method label values kept before `other`. Default 64. */
  readonly maxMethods?: number;
  /** Histogram upper bounds in seconds, ascending. Default `DEFAULT_BUCKETS_SECONDS`. */
  readonly bucketsSeconds?: readonly number[];
  /** Metric name prefix. Default `stellar_port`. */
  readonly prefix?: string;
  /**
   * Gauges read at render time, e.g. open event streams. Not part of the
   * `PortMetrics` contract: the owner of the value passes a reader here.
   * A reader that throws or returns a non-finite number is skipped.
   */
  readonly gauges?: readonly PrometheusGauge[];
}

/** A gauge sampled when `/metrics` is rendered. `name` gets the prefix. */
export interface PrometheusGauge {
  readonly name: string;
  readonly help: string;
  readonly read: () => number;
}

const UPSTREAM_OUTCOMES = new Set(["ok", "error", "timeout"]);
const LABEL_MAX_LENGTH = 128;

interface Histogram {
  readonly counts: number[];
  sum: number;
  count: number;
}

/** A label set capped at `max` distinct values. */
class BoundedLabel {
  private readonly seen = new Set<string>();
  overflowed = 0;

  constructor(private readonly max: number) {}

  admit(raw: unknown): string {
    let value = typeof raw === "string" ? raw : String(raw);
    if (value.length === 0) value = "unknown";
    if (value.length > LABEL_MAX_LENGTH) value = value.slice(0, LABEL_MAX_LENGTH);
    if (this.seen.has(value)) return value;
    if (this.seen.size < this.max) {
      this.seen.add(value);
      return value;
    }
    this.overflowed += 1;
    return OVERFLOW_LABEL;
  }
}

export function createPrometheusMetrics(options: PrometheusMetricsOptions = {}): PortMetrics {
  const prefix = sanitizeName(options.prefix ?? "stellar_port");
  const buckets = normaliseBuckets(options.bucketsSeconds ?? DEFAULT_BUCKETS_SECONDS);
  const routes = new BoundedLabel(positiveInt(options.maxRoutes, 64));
  const methods = new BoundedLabel(positiveInt(options.maxMethods, 64));

  const requestCount = new Map<string, number>();
  const requestDuration = new Map<string, Histogram>();
  const upstreamCount = new Map<string, number>();
  const upstreamDuration = new Map<string, Histogram>();

  const observe = (histograms: Map<string, Histogram>, key: string, seconds: number) => {
    let histogram = histograms.get(key);
    if (!histogram) {
      histogram = { counts: buckets.map(() => 0), sum: 0, count: 0 };
      histograms.set(key, histogram);
    }
    for (let i = 0; i < buckets.length; i += 1) {
      if (seconds <= (buckets[i] as number)) histogram.counts[i] = (histogram.counts[i] as number) + 1;
    }
    histogram.sum += seconds;
    histogram.count += 1;
  };

  return {
    observeRequest(route, status, durationMs) {
      try {
        const routeLabel = routes.admit(route);
        const code = statusLabel(status);
        const key = labelKey({ route: routeLabel, code });
        requestCount.set(key, (requestCount.get(key) ?? 0) + 1);
        const seconds = toSeconds(durationMs);
        if (seconds !== null) observe(requestDuration, labelKey({ route: routeLabel }), seconds);
      } catch {
        // never throw from a metrics hook
      }
    },
    observeUpstream(method, outcome, durationMs) {
      try {
        const methodLabel = methods.admit(method);
        const outcomeLabel = UPSTREAM_OUTCOMES.has(outcome) ? outcome : OVERFLOW_LABEL;
        const key = labelKey({ method: methodLabel, outcome: outcomeLabel });
        upstreamCount.set(key, (upstreamCount.get(key) ?? 0) + 1);
        const seconds = toSeconds(durationMs);
        if (seconds !== null) observe(upstreamDuration, labelKey({ method: methodLabel }), seconds);
      } catch {
        // never throw from a metrics hook
      }
    },
    render() {
      try {
        const lines: string[] = [];
        counter(lines, `${prefix}_http_requests_total`, "HTTP requests served, by route template and status code.", requestCount);
        histogram(lines, `${prefix}_http_request_duration_seconds`, "HTTP request duration in seconds, by route template.", requestDuration, buckets);
        counter(lines, `${prefix}_upstream_requests_total`, "Stellar RPC calls, by method and outcome.", upstreamCount);
        histogram(lines, `${prefix}_upstream_request_duration_seconds`, "Stellar RPC call duration in seconds, by method.", upstreamDuration, buckets);
        const overflow = new Map<string, number>([
          [labelKey({ label: "route" }), routes.overflowed],
          [labelKey({ label: "method" }), methods.overflowed],
        ]);
        for (const gauge of options.gauges ?? []) {
          let value: number;
          try {
            value = gauge.read();
          } catch {
            continue;
          }
          if (typeof value !== "number" || !Number.isFinite(value)) continue;
          const name = `${prefix}_${sanitizeName(gauge.name)}`;
          lines.push(`# HELP ${name} ${escapeHelp(gauge.help)}`, `# TYPE ${name} gauge`, `${name} ${formatNumber(value)}`);
        }
        counter(lines, `${prefix}_metrics_label_overflow_total`, "Observations whose label value was replaced by \"other\" because of the cardinality cap.", overflow);
        return lines.join("\n") + "\n";
      } catch {
        return `# ${prefix} metrics render failed\n`;
      }
    },
  };
}

/** Serialised label set; insertion order is kept so the output is stable. */
function labelKey(labels: Record<string, string>): string {
  return Object.entries(labels)
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
    .join(",");
}

/** Escapes a label value per the text format: backslash, double quote, line feed. */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function counter(lines: string[], name: string, help: string, values: Map<string, number>): void {
  lines.push(`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} counter`);
  for (const [labels, value] of values) {
    lines.push(`${name}{${labels}} ${formatNumber(value)}`);
  }
}

function histogram(
  lines: string[],
  name: string,
  help: string,
  values: Map<string, Histogram>,
  buckets: readonly number[],
): void {
  lines.push(`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} histogram`);
  for (const [labels, h] of values) {
    for (let i = 0; i < buckets.length; i += 1) {
      lines.push(`${name}_bucket{${labels},le="${formatNumber(buckets[i] as number)}"} ${formatNumber(h.counts[i] as number)}`);
    }
    lines.push(`${name}_bucket{${labels},le="+Inf"} ${formatNumber(h.count)}`);
    lines.push(`${name}_sum{${labels}} ${formatNumber(h.sum)}`);
    lines.push(`${name}_count{${labels}} ${formatNumber(h.count)}`);
  }
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

function statusLabel(status: unknown): string {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? String(status)
    : OVERFLOW_LABEL;
}

function toSeconds(durationMs: unknown): number | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) return null;
  return Math.max(0, durationMs) / 1000;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function normaliseBuckets(values: readonly number[]): number[] {
  const finite = [...new Set(values.filter((v) => Number.isFinite(v) && v > 0))].sort((a, b) => a - b);
  return finite.length > 0 ? finite : [...DEFAULT_BUCKETS_SECONDS];
}

function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}
