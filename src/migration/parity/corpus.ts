import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCapture, type Capture } from "./capture.js";
import { compareCase, type CaseResult, type CompareOptions, type HttpExchange } from "./compare.js";

/**
 * Golden corpus: real Horizon responses captured by
 * scripts/capture-fixtures.mjs, replayed against a candidate.
 */

export interface CorpusEntry {
  /** File name without `.json`, e.g. `payment_anchor_page`. */
  readonly name: string;
  readonly capture: Capture;
}

/** Load every Horizon capture of a fixture directory (`<dir>/horizon/*.json`), sorted by name. Read only. */
export function loadHorizonCorpus(dir: string): CorpusEntry[] {
  const folder = join(dir, "horizon");
  return readdirSync(folder)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const value: unknown = JSON.parse(readFileSync(join(folder, f), "utf8"));
      if (!isCapture(value)) throw new Error("not a capture: " + join(folder, f));
      return { name: f.slice(0, -".json".length), capture: value };
    });
}

export interface CorpusRunOptions extends CompareOptions {
  /**
   * Entries that cannot be compared faithfully, with the reason (e.g. the RPC
   * fixture does not cover the ledgers the page spans). They count as unknown.
   */
  readonly unknown?: Readonly<Record<string, string>>;
  /** Extra ignore patterns per entry name, for documented non-semantic differences. */
  readonly ignoreByEntry?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Replay each GET capture against the candidate and compare. Only GET captures
 * are replayed; anything else is unknown (the corpus never sends a write).
 */
export async function runCorpus(
  entries: readonly CorpusEntry[],
  fetchCandidate: (path: string) => Promise<HttpExchange>,
  options: CorpusRunOptions = {},
): Promise<Array<CaseResult & { name: string }>> {
  const out: Array<CaseResult & { name: string }> = [];
  for (const { name, capture } of entries) {
    const request = capture.request.path;
    const reason =
      capture.request.method.toUpperCase() !== "GET" ? "not a GET capture; never replayed" : options.unknown?.[name];
    const actual = reason === undefined ? await fetchCandidate(request) : undefined;
    const ignore = [...(options.ignore ?? []), ...(options.ignoreByEntry?.[name] ?? [])];
    const result = compareCase(
      {
        request,
        expected: { status: capture.status, body: capture.body },
        ...(actual ? { actual } : {}),
        ...(reason !== undefined ? { unknownReason: reason } : {}),
      },
      { ...options, ignore },
    );
    out.push({ name, ...result });
  }
  return out;
}
