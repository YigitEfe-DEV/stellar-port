import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CapabilityManifest, ParityReport, ReadinessReport, ScanReport } from "../src/contracts.js";
import { createPrometheusMetrics } from "../src/observability/index.js";
import {
  caseSummary,
  checkSummary,
  findingLocation,
  isSample,
  parsePrometheus,
  scanSummary,
  sortCases,
  sortFindings,
  sortMismatches,
  sumBy,
  truncatedCount,
  validateReport,
} from "../dashboard/lib.js";

// Typed against src/contracts.ts so a contract change breaks this test first.
const parity: ParityReport = {
  schema: "stellar-port/parity@1",
  generatedAt: "2026-12-03T00:00:00.000Z",
  network: "test",
  reference: "fixtures",
  candidate: "port",
  totals: { compared: 3, equivalent: 1, unknown: 1, mismatched: 1, financialMismatches: 1 },
  mismatches: [
    { category: "field_mismatch", endpoint: "/b", request: "/b", pointer: "/x", expected: 1, actual: 2, financial: false },
    { category: "incorrect_amount", endpoint: "/a", request: "/a", pointer: "/amount", expected: "1.0000000", actual: "0.1000000", financial: true },
  ],
};
const scan: ScanReport = {
  schema: "stellar-port/scan@1",
  generatedAt: "2026-12-03T00:00:00.000Z",
  root: ".",
  filesScanned: 1,
  findings: [
    { file: "a.ts", line: 2, usage: ".payments()", endpoint: "/payments", support: "supported", rpcNative: "getEvents" },
    { file: "a.ts", line: 1, usage: "x", endpoint: null, support: "unknown", rpcNative: null },
    { file: "b.ts", line: 1, usage: ".trades()", endpoint: "/trades", support: "unsupported", rpcNative: null },
  ],
};
const readiness: ReadinessReport = {
  schema: "stellar-port/readiness@1",
  generatedAt: "2026-12-03T00:00:00.000Z",
  verdict: "unknown",
  checks: [
    { id: "a", status: "pass", detail: "" },
    { id: "b", status: "unknown", detail: "" },
    { id: "c", status: "fail", detail: "" },
  ],
};
const capabilities: CapabilityManifest = {
  schema: "stellar-port/capabilities@1",
  network: { passphrase: null, matchesConfig: "unknown" },
  rpc: { version: null, protocolVersion: null },
  methods: { getHealth: "available" },
  ledgers: { oldest: null, latest: null },
  classicEvents: "unknown",
  probedAt: "2026-12-03T00:00:00.000Z",
};

describe("dashboard validateReport", () => {
  it("accepts every contract shape and names its kind", () => {
    expect(validateReport(parity)).toEqual({ kind: "parity", errors: [], warnings: [] });
    expect(validateReport(scan)).toEqual({ kind: "scan", errors: [], warnings: [] });
    expect(validateReport(readiness)).toEqual({ kind: "readiness", errors: [], warnings: [] });
    expect(validateReport(capabilities)).toEqual({ kind: "capabilities", errors: [], warnings: [] });
  });

  it("rejects unknown or missing schema tags", () => {
    expect(validateReport({ schema: "stellar-port/parity@2" }).kind).toBeNull();
    expect(validateReport({}).errors[0]).toMatch(/unknown schema tag/);
    expect(validateReport([]).errors).toEqual(["not a JSON object"]);
    expect(validateReport(null).kind).toBeNull();
  });

  it("reports structural errors", () => {
    const bad = { ...parity, totals: { ...parity.totals, unknown: -1 }, mismatches: [{ category: "nope" }] };
    const { kind, errors } = validateReport(bad);
    expect(kind).toBe("parity");
    expect(errors).toContain("totals.unknown must be a non-negative integer");
    expect(errors.some((e) => e.includes("category"))).toBe(true);
  });

  it("warns when totals are inconsistent but still renders", () => {
    const odd = { ...parity, totals: { ...parity.totals, compared: 99, financialMismatches: 0 } };
    const result = validateReport(odd);
    expect(result.errors).toEqual([]);
    expect(result.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("validates the shipped sample files and sees they are samples", () => {
    const dir = join(import.meta.dirname, "..", "dashboard", "samples");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(4);
    for (const file of files) {
      const doc = JSON.parse(readFileSync(join(dir, file), "utf8"));
      expect(validateReport(doc).errors, file).toEqual([]);
      expect(doc.sample, file).toBe(true);
      expect(isSample(doc, file)).toBe(true);
    }
    expect(isSample(parity, "parity.json")).toBe(false);
    expect(isSample(parity, "parity-sample.json")).toBe(true);
  });
});

describe("dashboard ordering", () => {
  it("puts financial mismatches first", () => {
    expect(sortMismatches(parity.mismatches).map((m) => m.financial)).toEqual([true, false]);
  });

  it("keeps unknown separate from supported and pass", () => {
    expect(scanSummary(scan.findings)).toEqual({ unsupported: 1, unknown: 1, partial: 0, planned: 0, supported: 1 });
    expect(sortFindings(scan.findings).map((f) => f.support)).toEqual(["unsupported", "unknown", "supported"]);
    expect(checkSummary(readiness.checks)).toEqual({ fail: 1, unknown: 1, pass: 1 });
  });
});

describe("dashboard parsePrometheus", () => {
  it("round-trips the output of createPrometheusMetrics", () => {
    const metrics = createPrometheusMetrics();
    metrics.observeRequest('/q"x', 200, 1);
    metrics.observeRequest('/q"x', 200, 1);
    metrics.observeUpstream("getEvents", "timeout", 1);
    const samples = parsePrometheus(metrics.render());
    expect(sumBy(samples, "stellar_port_http_requests_total", ["route", "code"])).toEqual([{ labels: { route: '/q"x', code: "200" }, value: 2 }]);
    expect(sumBy(samples, "stellar_port_upstream_requests_total", ["outcome"])).toEqual([{ labels: { outcome: "timeout" }, value: 1 }]);
    const inf = samples.find((s) => s.labels["le"] === "+Inf");
    expect(inf?.value).toBe(2);
  });

  it("skips garbage without throwing", () => {
    expect(parsePrometheus("garbage {{{\n# HELP x y\nok 1\n")).toEqual([{ name: "ok", labels: {}, value: 1 }]);
  });
});

// Optional fields Person 2 added after v1 (ws2/person-2 src/contracts.ts):
// ParityReport.cases / truncatedCases / truncatedMismatches, ScanFinding.column.
// Typed loosely: this branch's contracts.ts does not carry them yet.
describe("dashboard optional report fields", () => {
  const cases = [
    { endpoint: "/b", request: "/b", outcome: "equivalent" },
    { endpoint: "/c", request: "/c", outcome: "unknown", reason: "outside window" },
    { endpoint: "/a", request: "/a", outcome: "mismatched" },
  ];

  it("accepts reports without the optional fields", () => {
    expect(validateReport(parity)).toEqual({ kind: "parity", errors: [], warnings: [] });
    expect(validateReport(scan)).toEqual({ kind: "scan", errors: [], warnings: [] });
    expect(truncatedCount(parity, "truncatedMismatches")).toBe(0);
    expect(findingLocation({ file: "a.ts", line: 3 })).toBe("a.ts:3");
  });

  it("accepts consistent cases and truncation counts", () => {
    const doc = { ...parity, cases, truncatedCases: 0, truncatedMismatches: 4 };
    expect(validateReport(doc)).toEqual({ kind: "parity", errors: [], warnings: [] });
    expect(truncatedCount(doc, "truncatedMismatches")).toBe(4);
    expect(caseSummary(cases)).toEqual({ mismatched: 1, unknown: 1, equivalent: 1 });
    expect(sortCases(cases).map((c) => c.outcome)).toEqual(["mismatched", "unknown", "equivalent"]);
  });

  it("rejects wrongly typed optional fields", () => {
    const bad = validateReport({ ...parity, cases: [{ endpoint: "/a", request: 1, outcome: "maybe", reason: 2 }], truncatedMismatches: -1 });
    expect(bad.errors).toEqual([
      "truncatedMismatches must be a non-negative integer when present",
      "cases[0].request must be a string",
      "cases[0].outcome must be equivalent, mismatched or unknown",
      "cases[0].reason must be a string when present",
    ]);
    expect(validateReport({ ...parity, cases: {} }).errors).toEqual(["cases must be an array when present"]);
    const badColumn = validateReport({ ...scan, findings: [{ ...scan.findings[0], column: 0 }] });
    expect(badColumn.errors).toEqual(["findings[0].column must be a positive integer when present"]);
  });

  it("warns when untruncated cases disagree with the totals", () => {
    const warnings = validateReport({ ...parity, cases: cases.slice(0, 2) }).warnings;
    expect(warnings).toContain("2 cases listed but totals.compared is 3");
    expect(warnings).toContain("0 mismatched cases listed but totals.mismatched is 1");
    // With truncatedCases > 0 the list is known to be partial: no warning.
    expect(validateReport({ ...parity, cases: cases.slice(0, 2), truncatedCases: 1 }).warnings).toEqual([]);
  });

  it("shows the column and sorts by it", () => {
    expect(findingLocation({ file: "a.ts", line: 3, column: 7 })).toBe("a.ts:3:7");
    const sorted = sortFindings([
      { file: "a.ts", line: 1, column: 9, support: "unknown" },
      { file: "a.ts", line: 1, column: 2, support: "unknown" },
      { file: "a.ts", line: 1, support: "unknown" },
    ]);
    expect(sorted.map((f) => f.column)).toEqual([undefined, 2, 9]);
  });
});
