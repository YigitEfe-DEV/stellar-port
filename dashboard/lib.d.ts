// Types for lib.js, used by the vitest suite only.
export declare const SCHEMAS: Readonly<{ parity: string; scan: string; readiness: string; capabilities: string }>;
export declare function validateReport(doc: unknown): {
  kind: "parity" | "scan" | "readiness" | "capabilities" | null;
  errors: string[];
  warnings: string[];
};
export declare function isSample(doc: unknown, fileName?: string): boolean;
export declare function sortMismatches<T extends { financial: boolean; category: string; endpoint: string; request: string }>(list: readonly T[]): T[];
export declare function sortFindings<T extends { support: string; file: string; line: number; column?: number }>(list: readonly T[]): T[];
export declare function sortCases<T extends { outcome: string; endpoint: string; request: string }>(list: readonly T[]): T[];
export declare function caseSummary(cases: readonly unknown[]): Record<string, number>;
export declare function findingLocation(finding: { file: string; line: number; column?: number }): string;
export declare function truncatedCount(doc: unknown, field: "truncatedMismatches" | "truncatedCases"): number | null;
export declare function isSseCase(c: unknown): boolean;
export declare function unknownByReason(cases: readonly unknown[]): Array<{ reason: string; count: number; sse: number }>;
export declare function filterCases<T extends { outcome: string }>(cases: readonly T[], outcome: "all" | "equivalent" | "mismatched" | "unknown"): T[];
export declare function sortChecks<T extends { status: string; id: string }>(list: readonly T[]): T[];
export declare function countBy(list: readonly unknown[], key: string, values: readonly string[]): Record<string, number>;
export declare function scanSummary(findings: readonly unknown[]): Record<string, number>;
export declare function checkSummary(checks: readonly unknown[]): Record<string, number>;
export interface Sample { name: string; labels: Record<string, string>; value: number }
export declare function parsePrometheus(text: string): Sample[];
export declare function sumBy(samples: readonly Sample[], name: string, labelNames: readonly string[]): Array<{ labels: Record<string, string>; value: number }>;
