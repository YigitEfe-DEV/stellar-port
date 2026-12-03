import { describe, expect, it } from "vitest";
import {
  ABSENT,
  buildParityReport,
  compareCase,
  endpointOf,
  normaliseHref,
  ParityAccumulator,
  parityFraction,
  stroopsOf,
} from "../../src/migration/parity/index.js";
import { canonicalJson } from "../../src/migration/json.js";

const G1 = "GATG2FX6OYEK5R7ESRBGTD4OJNVO5DD5I7I7SR65UQPW3SAVLR3M37V2";
const G2 = "GDBDBHXHRIWFAFT7LTNYY6TCDNH26ECJSLN2GQ44J2IDEAH7GVADD57I";
const clock = () => new Date("2026-12-02T00:00:00.000Z");

const payment = (id: string, amount = "1.0000000") => ({
  _links: { self: { href: "https://horizon-testnet.stellar.org/operations/" + id } },
  id,
  paging_token: id,
  type: "payment",
  asset_type: "native",
  from: G1,
  to: G2,
  amount,
});

const page = (host: string, records: unknown[], next = "2") => ({
  _links: {
    self: { href: host + "/payments?cursor=&limit=10&order=asc" },
    next: { href: host + "/payments?cursor=" + next + "&limit=10&order=asc" },
    prev: { href: host + "/payments?cursor=1&limit=10&order=asc" },
  },
  _embedded: { records },
});

const H = "https://horizon-testnet.stellar.org";
const P = "http://127.0.0.1:8000";

describe("parity engine", () => {
  it("treats identical bodies on different hosts as equivalent", () => {
    const r = compareCase({
      request: "/payments",
      expected: { status: 200, body: page(H, [payment("1"), payment("2")]) },
      actual: { status: 200, body: page(P, [payment("1"), payment("2")]) },
    });
    expect(r).toEqual({ endpoint: "/payments", request: "/payments", outcome: "equivalent", mismatches: [] });
  });

  it("reports a wrong amount as a financial incorrect_amount with exact stroops", () => {
    const r = compareCase({
      request: "/payments",
      expected: { status: 200, body: page(H, [payment("1", "1.0000000")]) },
      actual: { status: 200, body: page(P, [payment("1", "10000000.0000000")]) },
    });
    expect(r.outcome).toBe("mismatched");
    expect(r.mismatches).toEqual([
      {
        category: "incorrect_amount",
        endpoint: "/payments",
        request: "/payments",
        pointer: "/_embedded/records/0/amount",
        expected: { value: "1.0000000", stroops: "10000000" },
        actual: { value: "10000000.0000000", stroops: "100000000000000" },
        financial: true,
      },
    ]);
  });

  it("never accepts a JSON number as an amount", () => {
    const r = compareCase({
      request: "/payments",
      expected: { status: 200, body: { amount: "1.0000000" } },
      actual: { status: 200, body: { amount: 1 } },
    });
    expect(r.mismatches.map((m) => [m.category, m.financial])).toEqual([["incorrect_amount", true]]);
  });

  it("parses amounts exactly beyond 2^53", () => {
    expect(stroopsOf("922337203685.4775807")).toBe(9223372036854775807n);
    expect(stroopsOf("-0.0000001")).toBe(-1n);
    expect(stroopsOf("1.0")).toBeUndefined();
    expect(stroopsOf(1)).toBeUndefined();
  });

  it("matches records by id: missing, extra and reordered records", () => {
    const r = compareCase({
      request: "/payments",
      expected: { status: 200, body: page(H, [payment("1"), payment("2"), payment("3")]) },
      actual: { status: 200, body: page(P, [payment("3"), payment("1"), payment("4")]) },
    });
    expect(r.mismatches.map((m) => [m.category, m.pointer, m.expected, m.actual, m.financial])).toEqual([
      ["missing_record", "/_embedded/records/1", "2", ABSENT, true],
      ["pagination_mismatch", "/_embedded/records", ["1", "3"], ["3", "1"], false],
      ["extra_record", "/_embedded/records/2", ABSENT, "4", true],
    ].sort((a, b) => ((a[1] as string) < (b[1] as string) ? -1 : (a[1] as string) > (b[1] as string) ? 1 : 0)));
  });

  it("flags a different next link of a page as pagination_mismatch", () => {
    const r = compareCase({
      request: "/payments",
      expected: { status: 200, body: page(H, [payment("1")], "2") },
      actual: { status: 200, body: page(P, [payment("1")], "3") },
    });
    expect(r.mismatches).toHaveLength(1);
    expect(r.mismatches[0]).toMatchObject({ category: "pagination_mismatch", pointer: "/_links/next/href", financial: false });
  });

  it("ignores candidate-only port_ extensions but not other extra fields", () => {
    const r = compareCase({
      request: "/accounts/" + G1,
      expected: { status: 200, body: { id: G1 } },
      actual: { status: 200, body: { id: G1, port_completeness: { balances: "complete" }, surprise: 1 } },
    });
    expect(r.endpoint).toBe("/accounts/{account_id}");
    expect(r.mismatches).toEqual([
      expect.objectContaining({ category: "field_mismatch", pointer: "/surprise", expected: ABSENT, actual: 1, financial: false }),
    ]);
  });

  it("flags missing accounts, assets and hashes as financial", () => {
    const r = compareCase({
      request: "/x",
      expected: { status: 200, body: { asset_code: "USDC", transaction_hash: "ab", id: G1, memo: "m", balances: [{ balance: "1.0000000" }] } },
      actual: { status: 200, body: { asset_code: "USDT", transaction_hash: "cd", id: G2, memo: "n", balances: [] } },
    });
    expect(Object.fromEntries(r.mismatches.map((m) => [m.pointer, m.financial]))).toEqual({
      "/asset_code": true,
      "/balances/0": true,
      "/id": true,
      "/memo": false,
      "/transaction_hash": true,
    });
  });

  it("never flags a HAL link as financial, even with a fee_ or account name", () => {
    const r = compareCase({
      request: "/",
      expected: { status: 200, body: { _links: { fee_stats: { href: H + "/fee_stats" }, account: { href: H + "/accounts/" + G1 } }, fee_charged: "100" } },
      actual: { status: 200, body: { _links: {}, fee_charged: "200" } },
    });
    expect(Object.fromEntries(r.mismatches.map((m) => [m.pointer, m.financial]))).toEqual({
      "/_links/account": false,
      "/_links/fee_stats": false,
      "/fee_charged": true,
    });
  });

  it("compares error type, title, status and invalid_field but not free text", () => {
    const horizon = { type: "https://stellar.org/horizon-errors/bad_request", title: "Bad Request", status: 400, detail: "a", extras: { invalid_field: "cursor", reason: "x" } };
    const same = compareCase({
      request: "/payments?cursor=x",
      expected: { status: 400, body: horizon },
      actual: { status: 400, body: { ...horizon, detail: "b", extras: { invalid_field: "cursor", reason: "y" } } },
    });
    expect(same.outcome).toBe("equivalent");
    const other = compareCase({
      request: "/payments?cursor=x",
      expected: { status: 400, body: horizon },
      actual: { status: 400, body: { ...horizon, extras: { invalid_field: "limit" } } },
    });
    expect(other.mismatches).toEqual([expect.objectContaining({ category: "error_mismatch", pointer: "/extras/invalid_field" })]);
  });

  it("reports a different status once, without diffing bodies", () => {
    const r = compareCase({ request: "/payments", expected: { status: 200, body: {} }, actual: { status: 404, body: { type: "x/not_found" } } });
    expect(r.mismatches).toEqual([expect.objectContaining({ category: "status_mismatch", pointer: "", expected: 200, actual: 404 })]);
  });

  it("counts not-comparable cases as unknown, never equivalent", () => {
    const declared = (type: string, status: number) =>
      compareCase({ request: "/offers", expected: { status: 200, body: {} }, actual: { status, body: { type: "https://stellar.org/horizon-errors/" + type } } });
    expect(declared("unsupported_endpoint", 404).outcome).toBe("unknown");
    expect(declared("before_history", 410).outcome).toBe("unknown");
    expect(declared("not_implemented", 501).outcome).toBe("unknown");
    expect(compareCase({ request: "/", expected: { status: 200, body: {} } }).outcome).toBe("unknown");
    expect(compareCase({ request: "/", actual: { status: 200, body: {} } }).outcome).toBe("unknown");
    expect(compareCase({ request: "/", expected: { status: 503, body: {} }, actual: { status: 200, body: {} } }).outcome).toBe("unknown");
    expect(compareCase({ request: "/", expected: { status: 200 }, actual: { status: 200 } }).outcome).toBe("unknown");
    expect(compareCase({ request: "/", expected: { status: 200 }, actual: { status: 200 }, statusOnly: true }).outcome).toBe("equivalent");
    expect(compareCase({ request: "/", unknownReason: "fixture gap" })).toMatchObject({ outcome: "unknown", reason: "fixture gap" });
  });

  it("honours ignore patterns with one-segment wildcards", () => {
    const r = compareCase(
      {
        request: "/payments",
        expected: { status: 200, body: page(H, [{ ...payment("1"), created_at: "a" }]) },
        actual: { status: 200, body: page(P, [{ ...payment("1"), created_at: "b" }]) },
      },
      { ignore: ["/_embedded/records/*/created_at"] },
    );
    expect(r.outcome).toBe("equivalent");
  });

  it("normalises hrefs to path and sorted query", () => {
    expect(normaliseHref("https://h.example/payments?order=asc&cursor=1&limit=2")).toBe("/payments?cursor=1&limit=2&order=asc");
    expect(normaliseHref("https://h.example/accounts/{account_id}")).toBe("/accounts/{account_id}");
    expect(normaliseHref("https://h.example/accounts{?signer,cursor}")).toBe("/accounts{?signer,cursor}");
    expect(normaliseHref("https://h.example")).toBe("/");
  });

  it("derives endpoint templates", () => {
    expect(endpointOf("/accounts/" + G1 + "/payments?limit=1")).toBe("/accounts/{account_id}/payments");
    expect(endpointOf("/transactions/" + "a".repeat(64))).toBe("/transactions/{hash}");
    expect(endpointOf("/ledgers/6028204")).toBe("/ledgers/{sequence}");
    expect(endpointOf("/")).toBe("/");
  });

  it("builds a deterministic report with an injected clock", () => {
    const cases = [
      compareCase({ request: "/b", expected: { status: 200, body: { amount: "1.0000000" } }, actual: { status: 200, body: { amount: "2.0000000" } } }),
      compareCase({ request: "/a", expected: { status: 200, body: { x: 1 } }, actual: { status: 200, body: { x: 1 } } }),
      compareCase({ request: "/c", unknownReason: "no fixture" }),
    ];
    const one = buildParityReport(cases, { network: "testnet", reference: "fixtures", candidate: "port", clock });
    const two = buildParityReport([...cases].reverse(), { network: "testnet", reference: "fixtures", candidate: "port", clock });
    expect(canonicalJson(one)).toBe(canonicalJson(two));
    expect(one.generatedAt).toBe("2026-12-02T00:00:00.000Z");
    expect(one.totals).toEqual({ compared: 3, equivalent: 1, unknown: 1, mismatched: 1, financialMismatches: 1 });
    expect(parityFraction(one)).toEqual({ equivalent: 1, comparable: 2 });
  });

  it("keeps totals exact when mismatch details are capped", () => {
    const acc = new ParityAccumulator(1);
    for (let i = 0; i < 3; i++) {
      acc.add(compareCase({ request: "/" + i, expected: { status: 200, body: { a: 1 } }, actual: { status: 200, body: { a: 2 } } }));
    }
    const report = acc.report({ network: "testnet", reference: "r", candidate: "c", clock });
    expect(report.totals.mismatched).toBe(3);
    expect(report.mismatches).toHaveLength(1);
    expect(acc.droppedMismatches).toBe(2);
  });

  it("lists every case with its outcome and unknown reason, sorted", () => {
    const cases = [
      compareCase({ request: "/b", expected: { status: 200, body: { a: 1 } }, actual: { status: 200, body: { a: 2 } } }),
      compareCase({ request: "/a", expected: { status: 200, body: { a: 1 } }, actual: { status: 200, body: { a: 1 } } }),
      compareCase({ request: "/c", unknownReason: "no fixture" }),
    ];
    const report = buildParityReport(cases, { network: "testnet", reference: "r", candidate: "c", clock });
    expect(report.cases).toEqual([
      { endpoint: "/a", request: "/a", outcome: "equivalent" },
      { endpoint: "/b", request: "/b", outcome: "mismatched" },
      { endpoint: "/c", request: "/c", outcome: "unknown", reason: "no fixture" },
    ]);
    expect(report.truncatedMismatches).toBe(0);
    expect(report.truncatedCases).toBe(0);
  });

  it("reports how many mismatch details and cases the caps dropped", () => {
    const acc = new ParityAccumulator(1, 2);
    for (let i = 0; i < 3; i++) {
      acc.add(compareCase({ request: "/" + i, expected: { status: 200, body: { a: 1 } }, actual: { status: 200, body: { a: 2 } } }));
    }
    const report = acc.report({ network: "testnet", reference: "r", candidate: "c", clock });
    expect(report.truncatedMismatches).toBe(2);
    expect(report.cases).toHaveLength(2);
    expect(report.truncatedCases).toBe(1);
    expect(report.totals.compared).toBe(3);
  });
});
