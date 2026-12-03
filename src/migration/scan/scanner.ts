import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ScanFinding, ScanReport } from "../../contracts.js";
import { systemClock, type Clock } from "../json.js";
import { ENDPOINT_SUPPORT, endpointOfPath, HORIZON_URL, RPC_NATIVE, RULES } from "./rules.js";

/**
 * Dependency scanner: finds Horizon SDK usage and literal Horizon URLs in a
 * JS/TS source tree and maps each to the endpoint and its Port support status
 * (docs/endpoint-matrix.md) with an RPC-native replacement.
 *
 * Textual on purpose, like the codemod: it reports candidates for review and
 * can over-report (e.g. a `.payments()` on an unrelated object) or miss
 * dynamically built calls. Comments are scanned too.
 */

export const SOURCE_EXTENSIONS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];
export const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build", "coverage", ".git", ".next", "out"]);

export interface ScanOptions {
  readonly clock?: Clock;
}

/** Scan one source text. `file` is the path reported in findings. */
export function scanSource(file: string, source: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const claimed: Array<[number, number]> = [];
  const { lineOf, columnOf } = lineIndex(source);
  const inClaimed = (start: number) => claimed.some(([s, e]) => start >= s && start < e);

  for (const rule of RULES) {
    for (const match of source.matchAll(rule.pattern)) {
      const start = match.index ?? 0;
      if (inClaimed(start)) continue;
      claimed.push([start, start + match[0].length]);
      const endpoint = rule.endpoint;
      findings.push({
        file,
        line: lineOf(start),
        column: columnOf(start),
        usage: rule.usage,
        endpoint,
        support: endpoint ? ENDPOINT_SUPPORT[endpoint]?.support ?? "unknown" : rule.support ?? "unknown",
        rpcNative: endpoint ? RPC_NATIVE[endpoint] ?? null : rule.rpcNative ?? null,
        matrix: endpoint ? ENDPOINT_SUPPORT[endpoint]?.matrix ?? null : null,
      });
    }
  }
  for (const match of source.matchAll(HORIZON_URL)) {
    const endpoint = endpointOfPath(match[1] ?? "/");
    findings.push({
      file,
      line: lineOf(match.index ?? 0),
      column: columnOf(match.index ?? 0),
      usage: "fetch(horizon)",
      endpoint,
      support: endpoint ? ENDPOINT_SUPPORT[endpoint]?.support ?? "unknown" : "unknown",
      rpcNative: endpoint ? RPC_NATIVE[endpoint] ?? null : null,
      matrix: endpoint ? ENDPOINT_SUPPORT[endpoint]?.matrix ?? null : null,
    });
  }
  return findings.sort(byFinding);
}

/** Walk `root` (skipping node_modules, dist, ...) and scan every JS/TS file. Read only. */
export function scanDirectory(root: string, options: ScanOptions = {}): ScanReport {
  const files = listSources(root);
  const findings = files.flatMap((path) => scanSource(relative(root, path).split(sep).join("/"), readFileSync(path, "utf8")));
  return {
    schema: "stellar-port/scan@1",
    generatedAt: (options.clock ?? systemClock)().toISOString(),
    root,
    filesScanned: files.length,
    findings: findings.sort(byFinding),
  };
}

function listSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(join(dir, entry.name));
      } else if (entry.isFile() && SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith(".d.ts")) {
        out.push(join(dir, entry.name));
      }
    }
  };
  walk(root);
  return out;
}

/** 1-based line and column (UTF-16 code units) of a source offset. */
function lineIndex(source: string): { lineOf: (offset: number) => number; columnOf: (offset: number) => number } {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  const lineOf = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  return { lineOf, columnOf: (offset) => offset - (starts[lineOf(offset) - 1] as number) + 1 };
}

function byFinding(a: ScanFinding, b: ScanFinding): number {
  return cmp(a.file, b.file) || a.line - b.line || cmp(a.usage, b.usage) || cmp(a.endpoint ?? "", b.endpoint ?? "") || (a.column ?? 0) - (b.column ?? 0);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
