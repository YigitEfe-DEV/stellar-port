import type { ParityCaseSummary, ParityMismatch, ParityReport } from "../../contracts.js";
import { systemClock, type Clock } from "../json.js";
import type { CaseResult } from "./compare.js";

export interface ReportMeta {
  /** e.g. `testnet`. */
  readonly network: string;
  /** Where the expected side came from: a fixture set or a Horizon URL. */
  readonly reference: string;
  /** What was checked: a Port URL or `in-process`. */
  readonly candidate: string;
  /** Clock for `generatedAt`; inject a fixed one for golden output. */
  readonly clock?: Clock;
}

/** Default cap on mismatches kept in memory by an accumulator (totals stay exact). */
export const DEFAULT_MAX_MISMATCHES = 10_000;
/** Default cap on case summaries kept in memory by an accumulator. */
export const DEFAULT_MAX_CASES = 10_000;

/**
 * Collects case results into a ParityReport. Totals are exact; only the first
 * `maxMismatches` mismatch details (after sorting) are kept, so a long Shadow
 * Mode run has bounded memory.
 */
export class ParityAccumulator {
  private compared = 0;
  private equivalent = 0;
  private unknown = 0;
  private mismatched = 0;
  private financial = 0;
  private dropped = 0;
  private droppedCaseCount = 0;
  private readonly kept: ParityMismatch[] = [];
  private readonly keptCases: ParityCaseSummary[] = [];
  /** Why cases were unknown, with counts. Not part of the v1 report schema. */
  readonly unknownReasons = new Map<string, number>();

  constructor(
    private readonly maxMismatches = DEFAULT_MAX_MISMATCHES,
    private readonly maxCases = DEFAULT_MAX_CASES,
  ) {}

  add(result: CaseResult): void {
    this.compared++;
    if (this.keptCases.length < this.maxCases) {
      this.keptCases.push({
        endpoint: result.endpoint,
        request: result.request,
        outcome: result.outcome,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
    } else this.droppedCaseCount++;
    if (result.outcome === "equivalent") this.equivalent++;
    else if (result.outcome === "unknown") {
      this.unknown++;
      const reason = result.reason ?? "unknown";
      this.unknownReasons.set(reason, (this.unknownReasons.get(reason) ?? 0) + 1);
    } else this.mismatched++;
    for (const mismatch of result.mismatches) {
      if (mismatch.financial) this.financial++;
      if (this.kept.length < this.maxMismatches) this.kept.push(mismatch);
      else this.dropped++;
    }
  }

  /** Mismatch details not kept because of the cap. */
  get droppedMismatches(): number {
    return this.dropped;
  }

  /** Case summaries not kept because of the cap. */
  get droppedCases(): number {
    return this.droppedCaseCount;
  }

  report(meta: ReportMeta): ParityReport {
    return {
      schema: "stellar-port/parity@1",
      generatedAt: (meta.clock ?? systemClock)().toISOString(),
      network: meta.network,
      reference: meta.reference,
      candidate: meta.candidate,
      totals: {
        compared: this.compared,
        equivalent: this.equivalent,
        unknown: this.unknown,
        mismatched: this.mismatched,
        financialMismatches: this.financial,
      },
      mismatches: [...this.kept].sort(byMismatch),
      cases: [...this.keptCases].sort(byCase),
      truncatedCases: this.droppedCaseCount,
      truncatedMismatches: this.dropped,
    };
  }
}

/** Build a report from a finished list of case results. */
export function buildParityReport(results: readonly CaseResult[], meta: ReportMeta): ParityReport {
  const acc = new ParityAccumulator(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  for (const r of results) acc.add(r);
  return acc.report(meta);
}

/**
 * Share of comparable cases (compared minus unknown) that are equivalent, as
 * an exact fraction. `undefined` when nothing was comparable.
 */
export function parityFraction(report: ParityReport): { equivalent: number; comparable: number } | undefined {
  const comparable = report.totals.compared - report.totals.unknown;
  return comparable > 0 ? { equivalent: report.totals.equivalent, comparable } : undefined;
}

function byMismatch(a: ParityMismatch, b: ParityMismatch): number {
  return cmp(a.endpoint, b.endpoint) || cmp(a.request, b.request) || cmp(a.pointer, b.pointer) || cmp(a.category, b.category);
}

function byCase(a: ParityCaseSummary, b: ParityCaseSummary): number {
  return cmp(a.endpoint, b.endpoint) || cmp(a.request, b.request) || cmp(a.outcome, b.outcome) || cmp(a.reason ?? "", b.reason ?? "");
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
