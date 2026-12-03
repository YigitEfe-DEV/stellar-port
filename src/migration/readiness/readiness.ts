import type { ParityReport, ReadinessReport, ScanReport } from "../../contracts.js";
import { systemClock, type Clock } from "../json.js";

/**
 * Exit Readiness: can the application drop Port and talk to Stellar RPC
 * directly? Built from a ScanReport and, optionally, a ParityReport.
 *
 * Verdict: `blocked` if any check fails, else `unknown` if any check lacks
 * evidence, else `ready`. Missing evidence is never a pass.
 */

/**
 * Minimum share of comparable cases (compared minus unknown) that must be
 * equivalent, as a fraction numerator/denominator: 999/1000 = 99.9 %.
 * Integers only, so the check is exact.
 */
export const MIN_PARITY = { numerator: 999n, denominator: 1000n } as const;

/** Maximum share of parity cases that may be unknown: 1/20 = 5 %. More means the evidence is too thin. */
export const MAX_UNKNOWN = { numerator: 1n, denominator: 20n } as const;

/** Financial mismatches tolerated in the parity report. Money is never approximately right. */
export const MAX_FINANCIAL_MISMATCHES = 0;

export interface ReadinessInput {
  readonly scan: ScanReport;
  readonly parity?: ParityReport;
  readonly clock?: Clock;
}

type Check = ReadinessReport["checks"][number];

export function assessReadiness(input: ReadinessInput): ReadinessReport {
  const { scan, parity } = input;
  const checks: Check[] = [
    scanCoverage(scan),
    endpointSupport(scan),
    rpcNativeCoverage(scan),
    submissionPath(scan),
    parityThreshold(parity),
    financialMismatches(parity),
    unknownShare(parity),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const verdict = checks.some((c) => c.status === "fail") ? "blocked" : checks.some((c) => c.status === "unknown") ? "unknown" : "ready";
  return {
    schema: "stellar-port/readiness@1",
    generatedAt: (input.clock ?? systemClock)().toISOString(),
    verdict,
    checks,
  };
}

function scanCoverage(scan: ScanReport): Check {
  if (scan.filesScanned === 0) return { id: "scan_coverage", status: "unknown", detail: "no source files were scanned" };
  return { id: "scan_coverage", status: "pass", detail: scan.filesScanned + " files scanned, " + scan.findings.length + " Horizon usages" };
}

/** Unsupported or planned endpoints fail; unknown support is unknown; partial passes (parity checks it). */
function endpointSupport(scan: ScanReport): Check {
  const by = (s: string) => scan.findings.filter((f) => f.support === s);
  const blocking = [...by("unsupported"), ...by("planned")];
  if (blocking.length > 0) {
    return { id: "endpoint_support", status: "fail", detail: blocking.length + " usages of unsupported or planned endpoints: " + sites(blocking) };
  }
  const unknown = by("unknown");
  if (unknown.length > 0) return { id: "endpoint_support", status: "unknown", detail: unknown.length + " usages with unknown support: " + sites(unknown) };
  return { id: "endpoint_support", status: "pass", detail: by("partial").length + " partial and " + by("supported").length + " supported usages" };
}

function rpcNativeCoverage(scan: ScanReport): Check {
  const missing = scan.findings.filter((f) => f.rpcNative === null);
  if (missing.length > 0) return { id: "rpc_native_coverage", status: "fail", detail: missing.length + " usages without an RPC-native replacement: " + sites(missing) };
  return { id: "rpc_native_coverage", status: "pass", detail: "every usage has an RPC-native replacement" };
}

/**
 * Submissions must go to RPC sendTransaction directly, never through Shadow
 * Mode or Port. The scanner sees the call sites but not where they are routed,
 * so any submission site is `unknown` until reviewed.
 */
function submissionPath(scan: ScanReport): Check {
  const submits = scan.findings.filter((f) => f.endpoint === "POST /transactions");
  if (submits.length === 0) return { id: "submission_path", status: "pass", detail: "no transaction submission call sites" };
  return {
    id: "submission_path",
    status: "unknown",
    detail: submits.length + " submission sites; verify each calls RPC sendTransaction directly (Shadow Mode never mirrors them): " + sites(submits),
  };
}

function parityThreshold(parity: ParityReport | undefined): Check {
  if (!parity) return { id: "parity_threshold", status: "unknown", detail: "no parity report" };
  const comparable = BigInt(parity.totals.compared - parity.totals.unknown);
  if (comparable <= 0n) return { id: "parity_threshold", status: "unknown", detail: "no comparable cases" };
  const equivalent = BigInt(parity.totals.equivalent);
  const ok = equivalent * MIN_PARITY.denominator >= comparable * MIN_PARITY.numerator;
  return {
    id: "parity_threshold",
    status: ok ? "pass" : "fail",
    detail: equivalent + "/" + comparable + " comparable cases equivalent (minimum 99.9%)",
  };
}

function financialMismatches(parity: ParityReport | undefined): Check {
  if (!parity) return { id: "financial_mismatches", status: "unknown", detail: "no parity report" };
  const n = parity.totals.financialMismatches;
  return {
    id: "financial_mismatches",
    status: n <= MAX_FINANCIAL_MISMATCHES ? "pass" : "fail",
    detail: n + " financial mismatches",
  };
}

function unknownShare(parity: ParityReport | undefined): Check {
  if (!parity) return { id: "parity_unknown_share", status: "unknown", detail: "no parity report" };
  const compared = BigInt(parity.totals.compared);
  const unknown = BigInt(parity.totals.unknown);
  if (compared === 0n) return { id: "parity_unknown_share", status: "unknown", detail: "no cases compared" };
  const ok = unknown * MAX_UNKNOWN.denominator <= compared * MAX_UNKNOWN.numerator;
  return {
    id: "parity_unknown_share",
    status: ok ? "pass" : "unknown",
    detail: unknown + "/" + compared + " cases unknown (maximum 5%)",
  };
}

function sites(findings: ScanReport["findings"]): string {
  const list = findings.slice(0, 10).map((f) => f.file + ":" + f.line + " " + f.usage);
  return list.join(", ") + (findings.length > 10 ? ", ..." : "");
}
