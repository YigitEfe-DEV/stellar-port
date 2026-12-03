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
      ledger_anchor: "mismatched", // /ledgers/{sequence} not implemented (404)
      ledgers_page_asc: "mismatched", // /ledgers not implemented (404)
      payment_anchor_page: "equivalent",
      payment_invoke_host_function: "mismatched", // /operations out of profile, 404 instead of unsupported_endpoint
      payments_in_ledger: "mismatched", // /ledgers/{sequence}/payments not implemented (404)
      payments_recent_desc: "unknown",
      root: "mismatched", // D12: root fields and _links incomplete
      transaction_anchor: "mismatched", // D15: raw RPC transaction, not a Horizon record
      transactions_in_ledger: "mismatched", // not implemented (404)
    });
    const report = buildParityReport(results, meta);
    // 10 financial: 2 from account snapshot skew, 8 from the raw RPC transaction (D15).
    expect(report.totals).toEqual({ compared: 17, equivalent: 7, unknown: 2, mismatched: 8, financialMismatches: 10 });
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
    for (const name of ["ledger_anchor", "ledgers_page_asc", "payment_invoke_host_function", "payments_in_ledger", "transactions_in_ledger"]) {
      expect(byName[name]!.mismatches.map((m) => m.category)).toEqual(["status_mismatch"]);
    }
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
