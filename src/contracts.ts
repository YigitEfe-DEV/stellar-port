/**
 * Shared contracts between the three workstreams.
 *
 * - Runtime (Person 1) produces `CapabilityManifest` and calls `PortMetrics`.
 * - Migration tooling (Person 2) produces `ParityReport`, `ScanReport` and
 *   `ReadinessReport`. Its verifier must not import the runtime's
 *   transformation modules (horizon.ts, payments.ts, accounts/record.ts, ...).
 * - Operations (Person 3) implements `PortMetrics` and renders the reports.
 *
 * Every report is plain JSON with a `schema` tag so the dashboard can check
 * what it reads. Amounts inside reports are strings, never JSON numbers.
 */

/** What the upstream RPC node can actually do. Unknown is not supported. */
export interface CapabilityManifest {
  readonly schema: "stellar-port/capabilities@1";
  readonly network: { readonly passphrase: string | null; readonly matchesConfig: boolean | "unknown" };
  readonly rpc: { readonly version: string | null; readonly protocolVersion: number | null };
  /** RPC methods probed, with the observed result. */
  readonly methods: Readonly<Record<string, "available" | "unavailable" | "unknown">>;
  readonly ledgers: { readonly oldest: number | null; readonly latest: number | null };
  /** CAP-67 unified asset events observed on this node. */
  readonly classicEvents: "verified" | "unsupported" | "unknown";
  /** ISO-8601 time of the probe. */
  readonly probedAt: string;
}

/** Hooks the runtime calls. Implementations must never throw. */
export interface PortMetrics {
  observeRequest(route: string, status: number, durationMs: number): void;
  observeUpstream(method: string, outcome: "ok" | "error" | "timeout", durationMs: number): void;
  /** Prometheus text exposition format. */
  render(): string;
}

export type MismatchCategory =
  | "field_mismatch"
  | "missing_record"
  | "extra_record"
  | "pagination_mismatch"
  | "incorrect_amount"
  | "status_mismatch"
  | "error_mismatch";

export interface ParityMismatch {
  readonly category: MismatchCategory;
  /** Endpoint path template, e.g. `/accounts/{id}/payments`. */
  readonly endpoint: string;
  /** Concrete request path with query. */
  readonly request: string;
  /** JSON pointer into the response body, e.g. `/_embedded/records/3/amount`. */
  readonly pointer: string;
  readonly expected: unknown;
  readonly actual: unknown;
  /** True for amounts, balances, assets, accounts, hashes. */
  readonly financial: boolean;
}

export interface ParityReport {
  readonly schema: "stellar-port/parity@1";
  readonly generatedAt: string;
  readonly network: string;
  /** Where the expected side came from: a fixture set or a live Horizon URL. */
  readonly reference: string;
  readonly candidate: string;
  readonly totals: {
    readonly compared: number;
    readonly equivalent: number;
    /** Compared but not comparable (unsupported endpoint, outside window). Not counted as success. */
    readonly unknown: number;
    readonly mismatched: number;
    readonly financialMismatches: number;
  };
  readonly mismatches: readonly ParityMismatch[];
  /**
   * One entry per compared case, sorted by endpoint, request, outcome,
   * reason. Optional (added after v1; older reports lack it). Bounded like
   * `mismatches`; `truncatedCases` counts the entries not kept.
   */
  readonly cases?: readonly ParityCaseSummary[];
  /** Case entries not kept because of the in-memory cap. Absent means 0. */
  readonly truncatedCases?: number;
  /**
   * Mismatch details not kept because of the in-memory cap (totals stay
   * exact). Absent means 0 or an older producer.
   */
  readonly truncatedMismatches?: number;
}

/** The outcome of one compared case. `reason` is set for `unknown` cases. */
export interface ParityCaseSummary {
  /** Endpoint path template, e.g. `/accounts/{account_id}/payments`. */
  readonly endpoint: string;
  /** Concrete request path with query. */
  readonly request: string;
  readonly outcome: "equivalent" | "mismatched" | "unknown";
  readonly reason?: string;
}

export interface ScanFinding {
  readonly file: string;
  readonly line: number;
  /** e.g. `Horizon.Server`, `.payments()`, `.stream(`, `fetch(horizon)`. */
  readonly usage: string;
  /** Horizon endpoint the call maps to, when known. */
  readonly endpoint: string | null;
  readonly support: "supported" | "partial" | "unsupported" | "planned" | "unknown";
  /** Suggested RPC-native replacement, when one exists. */
  readonly rpcNative: string | null;
  /** 1-based column of the match on `line`. Optional (added after v1). */
  readonly column?: number;
  /**
   * The docs/endpoint-matrix.md row the support status comes from, e.g.
   * `P0 GET /payments`; null when the usage maps to no single endpoint.
   * Optional (added after v1).
   */
  readonly matrix?: string | null;
}

export interface ScanReport {
  readonly schema: "stellar-port/scan@1";
  readonly generatedAt: string;
  readonly root: string;
  readonly filesScanned: number;
  readonly findings: readonly ScanFinding[];
}

export interface ReadinessReport {
  readonly schema: "stellar-port/readiness@1";
  readonly generatedAt: string;
  /** Exit readiness: can the application drop Port and talk to RPC directly? */
  readonly verdict: "ready" | "blocked" | "unknown";
  readonly checks: ReadonlyArray<{
    readonly id: string;
    readonly status: "pass" | "fail" | "unknown";
    readonly detail: string;
  }>;
}
