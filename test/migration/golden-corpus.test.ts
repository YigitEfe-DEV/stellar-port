import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { createPortServer, PortClient } from "../../src/server.js";
import { buildParityReport, loadHorizonCorpus, runCorpus, type HttpExchange } from "../../src/migration/parity/index.js";
import { FixtureRpc } from "../support/fixture-rpc.js";

const DIR = join(import.meta.dirname, "..", "fixtures", "testnet", "2026-12-01");
const clock = () => new Date("2026-12-01T22:38:12.331Z");

let base = "";
let close: () => Promise<void>;
beforeAll(async () => {
  const server = createPortServer(new PortClient(new FixtureRpc(DIR), { networkPassphrase: Networks.TESTNET }), {
    networkPassphrase: Networks.TESTNET,
    publicBaseUrl: "http://port.test",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  close = () => new Promise((resolve) => server.close(() => resolve()));
});
afterAll(() => close());

async function port(path: string): Promise<HttpExchange> {
  const response = await fetch(base + path);
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status };
  }
}

/**
 * Pages that span ledgers outside the RPC fixture (which captured only the
 * anchor ledger 6028204). FixtureRpc would report those ledgers as empty, so a
 * comparison would measure the fixture, not Port: they are unknown.
 */
const FIXTURE_GAPS = {
  account_from_payments: "RPC fixture covers only ledger 6028204; the page spans older ledgers",
  payments_recent_desc: "RPC fixture covers only ledger 6028204; the page spans 200 payments of other ledgers",
  ledgers_page_asc: "RPC fixture covers only ledger 6028204; the page needs three consecutive ledgers",
};

/**
 * The Horizon account capture is from ledger 6028204, the RPC entry from
 * 6028209 (after the anchor payment of 1 XLM + 100 stroops fee). These fields
 * legitimately moved between the two captures.
 */
const SNAPSHOT_SKEW = ["/balances/*/balance", "/sequence", "/sequence_ledger", "/sequence_time", "/last_modified_ledger", "/last_modified_time"];

const meta = { network: "testnet", reference: "fixtures/testnet/2026-12-01 (horizon-testnet)", candidate: "port in-process (FixtureRpc)", clock };

describe("golden corpus: Port vs captured Horizon (testnet 2026-12-01)", () => {
  it("replays every capture and records the observed parity", async () => {
    const results = await runCorpus(loadHorizonCorpus(DIR), port, { unknown: FIXTURE_GAPS });
    const outcomes = Object.fromEntries(results.map((r) => [r.name, r.outcome]));
    expect(outcomes).toEqual({
      account_from: "mismatched", // snapshot skew only, see next test
      account_from_payments: "unknown",
      error_account_not_found: "equivalent",
      error_bad_account_id: "equivalent",
      error_bad_cursor: "equivalent",
      error_bad_order: "equivalent",
      error_limit_too_large: "equivalent",
      error_tx_not_found: "equivalent",
      ledger_anchor: "equivalent",
      ledgers_page_asc: "unknown", // fixture gap, see FIXTURE_GAPS
      payment_anchor_page: "equivalent",
      payment_invoke_host_function: "unknown", // /operations out of profile: 501 unsupported_endpoint
      payments_in_ledger: "unknown", // /ledgers/{sequence}/payments not routed: 501
      payments_recent_desc: "unknown",
      root: "mismatched", // explained root fields + friendbot link, see below
      transaction_anchor: "mismatched", // fee_meta_xdr not served by RPC getTransaction
      transactions_in_ledger: "unknown", // /ledgers/{sequence}/transactions not routed: 501
    });
    const report = buildParityReport(results, meta);
    // 3 financial: 2 from account snapshot skew, 1 from fee_meta_xdr (unavailable from RPC).
    expect(report.totals).toEqual({ compared: 17, equivalent: 8, unknown: 6, mismatched: 3, financialMismatches: 3 });
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    expect(byName.account_from!.mismatches.map((m) => [m.category, m.pointer, m.financial])).toEqual([
      ["incorrect_amount", "/balances/0/balance", true],
      ["field_mismatch", "/last_modified_ledger", false],
      ["field_mismatch", "/last_modified_time", false],
      ["field_mismatch", "/sequence", true],
      ["field_mismatch", "/sequence_ledger", false],
      ["field_mismatch", "/sequence_time", false],
    ]);
    // The balance moved by exactly the anchor payment (1 XLM) plus its fee (100 stroops).
    const balance = byName.account_from!.mismatches[0]!;
    expect(BigInt((balance.expected as { stroops: string }).stroops) - BigInt((balance.actual as { stroops: string }).stroops)).toBe(10_000_100n);
    for (const name of ["payment_invoke_host_function", "payments_in_ledger", "transactions_in_ledger"]) {
      expect(byName[name]!.reason).toBe("candidate declared 501");
    }
    expect(byName.transaction_anchor!.mismatches.map((m) => [m.category, m.pointer, m.financial])).toEqual([
      ["field_mismatch", "/fee_meta_xdr", true],
    ]);
    const root = byName.root!.mismatches;
    expect(root.length).toBeGreaterThan(0);
    expect(root.every((m) => !m.financial)).toBe(true);
    // Every Horizon root link is reproduced except friendbot, which Horizon
    // writes only when a friendbot URL is configured (not a Port concern).
    expect(root.filter((m) => m.pointer.startsWith("/_links/")).map((m) => m.pointer)).toEqual(["/_links/friendbot"]);
    // Outside _links, every difference is explained:
    expect(root.filter((m) => !m.pointer.startsWith("/_links/")).map((m) => m.pointer)).toEqual([
      "/core_latest_ledger", // captures one ledger apart (Horizon 6028208, RPC 6028207)
      "/core_supported_protocol_version", // not exposed by RPC; listed as unavailable
      "/history_elder_ledger", // by design: RPC retention window, not full history
      "/history_latest_ledger_closed_at", // not produced yet
      "/horizon_version", // Port reports its own version
    ]);
  });

  it("payments and account record are equivalent once capture skew is excluded", async () => {
    const entries = loadHorizonCorpus(DIR).filter((e) => ["payment_anchor_page", "account_from"].includes(e.name));
    const results = await runCorpus(entries, port, { ignoreByEntry: { account_from: SNAPSHOT_SKEW } });
    expect(results.map((r) => [r.name, r.outcome, r.mismatches])).toEqual([
      ["account_from", "equivalent", []],
      ["payment_anchor_page", "equivalent", []],
    ]);
    const report = buildParityReport(results, meta);
    expect(report.totals).toEqual({ compared: 2, equivalent: 2, unknown: 0, mismatched: 0, financialMismatches: 0 });
  });

  it("is deterministic: two runs give the same report", async () => {
    const run = async () => buildParityReport(await runCorpus(loadHorizonCorpus(DIR), port, { unknown: FIXTURE_GAPS }), meta);
    expect(await run()).toEqual(await run());
  });
});
