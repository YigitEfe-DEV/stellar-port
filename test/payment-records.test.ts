import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Contract, Networks, xdr } from "@stellar/stellar-sdk";
import { withPaymentLinks } from "../src/hal.js";
import { paymentFilters, resolvePaymentRecords } from "../src/payment-records.js";
import type { RpcEvent, RpcTransaction } from "../src/rpc.js";
import { matchesFilters } from "./support/fixture-rpc.js";

/**
 * W06: every payment-like operation Horizon lists in `/payments`, rebuilt
 * from RPC data of the same ledger. Fixtures: test/fixtures/testnet/2026-12-03
 * (scripts/capture-fixtures.mjs step 4): for one ledger per operation type,
 * Horizon `/ledgers/{L}/payments`, RPC getEvents of the ledger, getTransaction
 * of every transaction with an asset event, and Horizon
 * `/accounts/{A}/payments` from the start of the ledger for its participants.
 */

const DIR = join(import.meta.dirname, "fixtures", "testnet", "2026-12-03");
const load = (path: string) => JSON.parse(readFileSync(join(DIR, path), "utf8"));
const HORIZON = "https://horizon-testnet.stellar.org";
const manifest = load("manifest.json");

const ledgers = readdirSync(join(DIR, "horizon"))
  .map((f) => /^payments_ledger_(\d+)\.json$/.exec(f)?.[1])
  .filter((x): x is string => x !== undefined)
  .map(Number)
  .sort((a, b) => a - b);

function parse(raw: Record<string, unknown>): RpcEvent {
  return {
    ...(raw as unknown as RpcEvent),
    contractId: raw.contractId ? new Contract(raw.contractId as string) : undefined,
    topic: ((raw.topic as string[]) ?? []).map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(raw.value as string, "base64"),
  };
}

function ledgerFixture(ledger: number) {
  const events = (load(`rpc/getEvents_ledger_${ledger}.json`).body.result.events as Array<Record<string, unknown>>).map(parse);
  const txs = new Map<string, RpcTransaction>();
  for (const call of load(`rpc/getTransaction_ledger_${ledger}.json`).calls) {
    txs.set(call.request.params.hash, call.body.result);
  }
  const calls = { getTransaction: 0 };
  const backend = {
    getTransaction: async (hash: string): Promise<RpcTransaction> => {
      calls.getTransaction++;
      return txs.get(hash) ?? { status: "NOT_FOUND" };
    },
  };
  const horizon = load(`horizon/payments_ledger_${ledger}.json`).body._embedded.records as Array<Record<string, unknown>>;
  return { events, backend, horizon, calls };
}

const inLedger = (ledger: number) => (r: { id: string }) => BigInt(r.id) >> 32n === BigInt(ledger);

describe("payment-like operations (testnet 2026-12-03)", () => {
  it("covers every payment-like type Horizon lists", () => {
    const types = new Set(ledgers.flatMap((l) => ledgerFixture(l).horizon.map((r) => r.type)));
    expect([...types].sort()).toEqual([
      "account_merge",
      "create_account",
      "invoke_host_function",
      "path_payment_strict_receive",
      "path_payment_strict_send",
      "payment",
    ]);
    expect(Object.keys(manifest.paymentTypes)).toContain("payment_from_issuer");
  });

  it.each(ledgers)("reproduces Horizon /ledgers/%i/payments record by record, links included", async (ledger) => {
    const { events, backend, horizon } = ledgerFixture(ledger);
    const feed = events.filter((e) => matchesFilters(e, paymentFilters()));
    const { records, skipped, unsupported } = await resolvePaymentRecords(backend, feed, { networkPassphrase: Networks.TESTNET });
    expect(unsupported).toEqual([]);
    expect(skipped.transaction_unavailable).toBe(0);
    expect(records.map((r) => withPaymentLinks(HORIZON, r))).toEqual(horizon);
  });

  it("builds a payment sent by its issuer (a CAP-67 mint) as Horizon does", async () => {
    const { id, ledger } = manifest.paymentTypes.payment_from_issuer;
    const { events, backend, horizon } = ledgerFixture(ledger);
    const { records } = await resolvePaymentRecords(backend, events.filter((e) => matchesFilters(e, paymentFilters())), {
      networkPassphrase: Networks.TESTNET,
    });
    const expected = horizon.find((r) => r.id === id)!;
    expect(expected.from).toBe(expected.asset_issuer);
    expect(records.find((r) => r.id === id)).toEqual(withoutLinks(expected));
  });

  it("never turns a fee event or an unrelated contract event into a record", async () => {
    const { events, backend } = ledgerFixture(ledgers[0]!);
    const { records, skipped } = await resolvePaymentRecords(backend, events, { networkPassphrase: Networks.TESTNET });
    expect(skipped.fee).toBeGreaterThan(0);
    expect(skipped.fee + skipped.not_asset_event).toBeGreaterThan(0);
    // The same records as the filtered feed: extra events add nothing.
    const filtered = await resolvePaymentRecords(backend, events.filter((e) => matchesFilters(e, paymentFilters())), {
      networkPassphrase: Networks.TESTNET,
    });
    expect(records).toEqual(filtered.records);
  });

  it("fails instead of skipping when a transaction cannot be read", async () => {
    const { events } = ledgerFixture(ledgers[0]!);
    const backend = { getTransaction: async (): Promise<RpcTransaction> => ({ status: "NOT_FOUND" }) };
    const { records, skipped } = await resolvePaymentRecords(backend, events.filter((e) => matchesFilters(e, paymentFilters())), {
      networkPassphrase: Networks.TESTNET,
    });
    expect(records).toEqual([]);
    expect(skipped.transaction_unavailable).toBeGreaterThan(0);
  });

  /**
   * Account feeds: Horizon `/accounts/{A}/payments` restricted to the ledger.
   * Known gap (docs/inventory.md D19): no asset event names A when A is only
   * the issuer of a minted/burned asset, or only the source of an
   * invoke_host_function whose SAC events move other addresses' funds.
   */
  it.each(ledgers)("reproduces Horizon /accounts/{id}/payments for the participants of ledger %i", async (ledger) => {
    const { events, backend } = ledgerFixture(ledger);
    const calls = load(`horizon/account_payments_ledger_${ledger}.json`).calls as Array<{ request: { path: string }; body: { _embedded: { records: Array<Record<string, unknown> & { id: string }> } } }>;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const account = /^\/accounts\/([^/]+)\/payments/.exec(call.request.path)![1]!;
      const horizon = call.body._embedded.records.filter(inLedger(ledger)).map(withoutLinks);
      const { records } = await resolvePaymentRecords(backend, events.filter((e) => matchesFilters(e, paymentFilters(account))), {
        networkPassphrase: Networks.TESTNET,
        participants: [account],
      });
      const issuerOnly = horizon.filter((r) => !records.some((p) => p.id === r.id));
      for (const missing of issuerOnly) {
        expect(notNamedInEvents(missing, account), `${account} ${missing.id}`).toBe(true);
      }
      expect(records).toEqual(horizon.filter((r) => !issuerOnly.includes(r)));
    }
  });
});

function withoutLinks<T extends Record<string, unknown>>({ _links, ...record }: T): Omit<T, "_links"> {
  return record;
}

/** Horizon lists the operation for A, but no CAP-67 event names A (D19). */
function notNamedInEvents(record: Record<string, unknown>, account: string): boolean {
  if (record.type === "payment") {
    return record.asset_issuer === account && (record.from === account || record.to === account);
  }
  if (record.type === "invoke_host_function") {
    const changes = record.asset_balance_changes as Array<{ from?: string; to?: string }>;
    return record.source_account === account && !changes.some((c) => c.from === account || c.to === account);
  }
  return false;
}
