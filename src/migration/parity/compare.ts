import type { MismatchCategory, ParityMismatch } from "../../contracts.js";
import { isAmountField, isFinancialField, stroopsOf } from "./fields.js";

/**
 * The Parity Engine: a deterministic differential comparator of two
 * Horizon-shaped HTTP responses, the reference (`expected`, usually real
 * Horizon) and the candidate (`actual`, usually Port).
 *
 * Normalization rules (see docs/migration.md):
 *
 * 1. `_links.*.href`: scheme and host are removed and query parameters are
 *    sorted, so only path + query are compared. Port builds links from its
 *    own `publicBaseUrl`; a different host is not a parity failure.
 * 2. Keys starting with an extension prefix (default `port_`) that exist only
 *    on the candidate are ignored (e.g. `port_completeness`). Any other key
 *    present on one side only is a `field_mismatch`.
 * 3. Arrays of records that all carry a string `id` (or `paging_token`) are
 *    matched by that key: absent ones are `missing_record`, surplus ones
 *    `extra_record`, a different order `pagination_mismatch`. Every other
 *    array is ordering-sensitive and compared index by index.
 * 4. `_links.self/next/prev` of a page (a body with `_embedded`) that differ
 *    are `pagination_mismatch`.
 * 5. Amount fields (`amount`, `balance`, ...) are compared as exact
 *    7-decimal strings; a difference is `incorrect_amount`. A JSON number in
 *    an amount field is always a mismatch.
 * 6. Error responses (status >= 400) compare `type`, `title`, `status` and
 *    `extras.invalid_field`; `detail` and `extras.reason` are free text and
 *    are not compared.
 * 7. Object key order is not compared.
 *
 * A case is `unknown`, never equivalent, when it cannot be compared: one side
 * is missing, a body is not JSON, the reference failed (5xx), or the candidate
 * explicitly declares it cannot answer (501, `unsupported_endpoint`,
 * `not_implemented`, `before_history`).
 */

/** One HTTP response. `body` is the parsed JSON body, undefined when there is none or it is not JSON. */
export interface HttpExchange {
  readonly status: number;
  readonly body?: unknown;
}

/** One request answered by both sides. */
export interface ParityCase {
  /** Concrete request path with query, e.g. `/payments?limit=1`. */
  readonly request: string;
  /** Path template; derived from `request` when absent. */
  readonly endpoint?: string;
  readonly expected?: HttpExchange;
  readonly actual?: HttpExchange;
  /** Compare the status only (HEAD requests). */
  readonly statusOnly?: boolean;
  /** Set by the caller when the case is known not to be comparable. */
  readonly unknownReason?: string;
}

export type CaseOutcome = "equivalent" | "mismatched" | "unknown";

export interface CaseResult {
  readonly endpoint: string;
  readonly request: string;
  readonly outcome: CaseOutcome;
  /** Sorted by pointer, then category. */
  readonly mismatches: readonly ParityMismatch[];
  /** Why the case is `unknown`. */
  readonly reason?: string;
}

export interface CompareOptions {
  /**
   * JSON pointer patterns that are not compared. `*` matches one segment,
   * e.g. `/_embedded/records/* /created_at` (without the space). Use only for
   * documented, non-semantic differences such as capture time skew.
   */
  readonly ignore?: readonly string[];
  /** Key prefixes of candidate-only extension fields. Default `["port_"]`. */
  readonly extensionPrefixes?: readonly string[];
}

/** Marker for a value that is absent on one side (JSON has no `undefined`). */
export const ABSENT = "(absent)";

/** Problem `type` suffixes that mean the candidate declares the case not comparable. */
const NOT_COMPARABLE_TYPES = ["/unsupported_endpoint", "/not_implemented", "/before_history"];

/** Derive the path template of a request path, e.g. `/accounts/G...` to `/accounts/{account_id}`. */
export function endpointOf(request: string): string {
  const path = request.split("?")[0] as string;
  const segments = path.split("/").map((segment, i, all) => {
    const parent = all[i - 1];
    if (/^G[A-Z2-7]{55}$/.test(segment)) return "{account_id}";
    if (/^[0-9a-f]{64}$/.test(segment)) return "{hash}";
    if (/^\d+$/.test(segment)) return parent === "ledgers" ? "{sequence}" : "{id}";
    return segment;
  });
  const out = segments.join("/");
  return out === "" ? "/" : out;
}

/** Compare one case. Pure and deterministic. */
export function compareCase(input: ParityCase, options: CompareOptions = {}): CaseResult {
  const endpoint = input.endpoint ?? endpointOf(input.request);
  const unknown = (reason: string): CaseResult => ({ endpoint, request: input.request, outcome: "unknown", mismatches: [], reason });

  if (input.unknownReason !== undefined) return unknown(input.unknownReason);
  const { expected, actual } = input;
  if (!expected) return unknown("no reference response");
  if (!actual) return unknown("no candidate response");
  if (expected.status >= 500) return unknown("reference answered " + expected.status);
  const declared = notComparable(actual);
  if (declared && expected.status !== actual.status) return unknown("candidate declared " + declared);

  const ctx = new Walk(endpoint, input.request, options);
  if (expected.status !== actual.status) {
    ctx.add("status_mismatch", "", expected.status, actual.status, false);
  } else if (!input.statusOnly) {
    if (expected.body === undefined || actual.body === undefined) {
      return unknown("response body is not JSON");
    }
    if (expected.status >= 400) {
      ctx.compareProblem(expected.body, actual.body);
    } else {
      ctx.compare(expected.body, actual.body, [], expected.body);
    }
  }
  const mismatches = ctx.sorted();
  return { endpoint, request: input.request, outcome: mismatches.length === 0 ? "equivalent" : "mismatched", mismatches };
}

function notComparable(actual: HttpExchange): string | undefined {
  if (actual.status === 501) return "501";
  const type = isObject(actual.body) ? actual.body.type : undefined;
  if (typeof type === "string") {
    const suffix = NOT_COMPARABLE_TYPES.find((s) => type.endsWith(s));
    if (suffix) return suffix.slice(1);
  }
  return undefined;
}

class Walk {
  private readonly out: ParityMismatch[] = [];
  private readonly ignore: ReadonlyArray<readonly string[]>;
  private readonly prefixes: readonly string[];

  constructor(
    private readonly endpoint: string,
    private readonly request: string,
    options: CompareOptions,
  ) {
    this.ignore = (options.ignore ?? []).map((p) => p.split("/").slice(1));
    this.prefixes = options.extensionPrefixes ?? ["port_"];
  }

  add(category: MismatchCategory, pointer: string, expected: unknown, actual: unknown, financial: boolean): void {
    // HAL links are navigation, never money: `_links/fee_stats` is not a fee.
    if (isLinkPointer(pointer)) financial = false;
    this.out.push({ category, endpoint: this.endpoint, request: this.request, pointer, expected, actual, financial });
  }

  sorted(): ParityMismatch[] {
    return [...this.out].sort((a, b) => cmp(a.pointer, b.pointer) || cmp(a.category, b.category));
  }

  compareProblem(expected: unknown, actual: unknown): void {
    const e = isObject(expected) ? expected : {};
    const a = isObject(actual) ? actual : {};
    for (const key of ["status", "title", "type"]) {
      if (!same(e[key], a[key])) this.add("error_mismatch", "/" + key, show(e[key]), show(a[key]), false);
    }
    const ef = isObject(e.extras) ? e.extras.invalid_field : undefined;
    const af = isObject(a.extras) ? a.extras.invalid_field : undefined;
    if (!same(ef, af)) this.add("error_mismatch", "/extras/invalid_field", show(ef), show(af), false);
  }

  compare(expected: unknown, actual: unknown, path: readonly string[], root: unknown): void {
    if (this.ignored(path)) return;
    const pointer = toPointer(path);
    const key = lastKey(path);

    if (path.length > 0 && path[path.length - 1] === "href" && path.includes("_links")) {
      const e = typeof expected === "string" ? normaliseHref(expected) : expected;
      const a = typeof actual === "string" ? normaliseHref(actual) : actual;
      if (!same(e, a)) {
        const pageLink = path.length === 3 && ["self", "next", "prev"].includes(path[1] as string) && isObject(root) && "_embedded" in root;
        this.add(pageLink ? "pagination_mismatch" : "field_mismatch", pointer, show(e), show(a), false);
      }
      return;
    }

    if (isAmountField(key) && !isObject(expected) && !Array.isArray(expected)) {
      // Equal only as identical strings (or both null). The exact stroop
      // values are reported so a reviewer sees the size of the error.
      const equal = expected === actual && (typeof expected === "string" || expected === null);
      if (!equal) this.add("incorrect_amount", pointer, amountView(expected), amountView(actual), true);
      return;
    }

    if (isObject(expected) && isObject(actual)) {
      const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
      for (const k of keys) {
        const inE = Object.prototype.hasOwnProperty.call(expected, k);
        const inA = Object.prototype.hasOwnProperty.call(actual, k);
        if (!inE && this.prefixes.some((p) => k.startsWith(p))) continue;
        if (inE && inA) {
          this.compare(expected[k], actual[k], [...path, k], root);
        } else if (!this.ignored([...path, k])) {
          const ev = inE ? expected[k] : ABSENT;
          const av = inA ? actual[k] : ABSENT;
          this.add("field_mismatch", toPointer([...path, k]), ev, av, isFinancialField(k, ev, av));
        }
      }
      return;
    }

    if (Array.isArray(expected) && Array.isArray(actual)) {
      const keyOf = recordKey(expected, actual);
      if (keyOf) this.compareRecords(expected, actual, path, keyOf, root);
      else this.compareArrays(expected, actual, path, root);
      return;
    }

    if (!same(expected, actual)) {
      this.add("field_mismatch", pointer, show(expected), show(actual), isFinancialField(key, expected, actual));
    }
  }

  private compareArrays(expected: readonly unknown[], actual: readonly unknown[], path: readonly string[], root: unknown): void {
    const n = Math.max(expected.length, actual.length);
    for (let i = 0; i < n; i++) {
      const child = [...path, String(i)];
      if (i < expected.length && i < actual.length) {
        this.compare(expected[i], actual[i], child, root);
      } else if (!this.ignored(child)) {
        const ev = i < expected.length ? expected[i] : ABSENT;
        const av = i < actual.length ? actual[i] : ABSENT;
        this.add("field_mismatch", toPointer(child), ev, av, isFinancialField(lastKey(path), ev, av));
      }
    }
  }

  private compareRecords(
    expected: readonly unknown[],
    actual: readonly unknown[],
    path: readonly string[],
    keyOf: (record: unknown) => string,
    root: unknown,
  ): void {
    const actualIndex = new Map<string, number>();
    actual.forEach((record, i) => {
      const id = keyOf(record);
      if (actualIndex.has(id)) {
        this.add("extra_record", toPointer([...path, String(i)]), ABSENT, id, true);
      } else {
        actualIndex.set(id, i);
      }
    });
    const expectedIds = new Set(expected.map(keyOf));
    const commonInExpectedOrder: string[] = [];
    expected.forEach((record, i) => {
      const id = keyOf(record);
      const j = actualIndex.get(id);
      if (j === undefined) {
        this.add("missing_record", toPointer([...path, String(i)]), id, ABSENT, true);
        return;
      }
      commonInExpectedOrder.push(id);
      this.compare(record, actual[j], [...path, String(i)], root);
    });
    actual.forEach((record, i) => {
      const id = keyOf(record);
      if (!expectedIds.has(id) && actualIndex.get(id) === i) {
        this.add("extra_record", toPointer([...path, String(i)]), ABSENT, id, true);
      }
    });
    const commonInActualOrder = actual.map(keyOf).filter((id, i) => expectedIds.has(id) && actualIndex.get(id) === i);
    if (commonInExpectedOrder.join("\n") !== commonInActualOrder.join("\n")) {
      this.add("pagination_mismatch", toPointer(path), commonInExpectedOrder, commonInActualOrder, false);
    }
  }

  private ignored(path: readonly string[]): boolean {
    return this.ignore.some((pattern) => pattern.length === path.length && pattern.every((p, i) => p === "*" || p === path[i]));
  }
}

/** A key function when every element of both arrays is a record with a string `id` (or `paging_token`). */
function recordKey(expected: readonly unknown[], actual: readonly unknown[]): ((record: unknown) => string) | undefined {
  const all = [...expected, ...actual];
  if (all.length === 0) return undefined;
  for (const field of ["id", "paging_token"]) {
    if (all.every((r) => isObject(r) && typeof r[field] === "string")) {
      return (r) => (r as Record<string, string>)[field] as string;
    }
  }
  return undefined;
}

/** Strip scheme and host, sort query parameters. Templated hrefs keep their `{?...}` suffix. */
export function normaliseHref(href: string): string {
  const withoutOrigin = href.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "");
  const path = withoutOrigin === "" ? "/" : withoutOrigin;
  const q = path.indexOf("?");
  if (q < 0 || path.includes("{")) return path;
  const params = path
    .slice(q + 1)
    .split("&")
    .filter((p) => p !== "")
    .map((p, i) => ({ p, i, k: p.split("=")[0] as string }))
    .sort((a, b) => cmp(a.k, b.k) || a.i - b.i)
    .map((x) => x.p);
  return path.slice(0, q) + (params.length > 0 ? "?" + params.join("&") : "");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function same(a: unknown, b: unknown): boolean {
  return deepEqual(a, b);
}

/** An amount as reported in a mismatch: the raw value, plus exact stroops when it parses. */
function amountView(value: unknown): unknown {
  const stroops = stroopsOf(value);
  return stroops === undefined ? show(value) : { value, stroops: stroops.toString() };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual(a[k], b[k]));
  }
  return false;
}

function show(value: unknown): unknown {
  return value === undefined ? ABSENT : value;
}

function lastKey(path: readonly string[]): string | undefined {
  for (let i = path.length - 1; i >= 0; i--) {
    const segment = path[i] as string;
    if (!/^\d+$/.test(segment)) return segment;
  }
  return undefined;
}

function toPointer(path: readonly string[]): string {
  return path.map((s) => "/" + s.replace(/~/g, "~0").replace(/\//g, "~1")).join("");
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True for a JSON pointer inside a HAL `_links` object, at any depth. */
function isLinkPointer(pointer: string): boolean {
  return pointer.split("/").includes("_links");
}
