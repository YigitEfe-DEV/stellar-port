import { Account, Address, Asset, Contract, Keypair, nativeToScVal, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { EventFilter, RpcBackend, RpcEvent, RpcTransaction } from "../../src/rpc.js";
import { encodeToid } from "../../src/toid.js";

/**
 * An in-memory Stellar RPC with the paging rules observed on testnet
 * (RPC 30.0.1, 2026-12-02):
 *
 * - a cursor is exclusive and cannot be combined with startLedger/endLedger;
 * - endLedger is exclusive; startLedger outside the retention window is -32600;
 * - one call scans at most `window` ledgers; when it runs out of ledgers before
 *   `limit` events it returns `<last toid of range>-4294967295`, possibly with
 *   zero events (a sparse page, not the end);
 * - `order` is ignored, events are always ascending.
 */

/** The native asset's Stellar Asset Contract on testnet. */
const NATIVE_SAC = Asset.native().contractId(Networks.TESTNET);

export const keypair = (n: number) => Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) % 256));

export interface FakePayment {
  ledger: number;
  /** 1-based application order. */
  tx: number;
  from: string;
  to: string;
  stroops: bigint;
}

interface StoredEvent extends RpcEvent {
  toid: bigint;
  index: number;
}

export class FakeRpc implements RpcBackend {
  readonly events: StoredEvent[] = [];
  readonly transactions = new Map<string, RpcTransaction>();
  readonly calls: Array<{ method: string; params?: unknown }> = [];
  window = 10_000;

  constructor(
    readonly oldestLedger: number,
    readonly latestLedger: number,
  ) {}

  /** Add a transaction whose operations are all classic payments, each with its CAP-67 transfer. */
  addPaymentTransaction(ledger: number, tx: number, payments: Array<Omit<FakePayment, "ledger" | "tx">>): string {
    const source = payments[0]!.from;
    const builder = new TransactionBuilder(new Account(source, "1"), { fee: "100", networkPassphrase: Networks.TESTNET });
    for (const p of payments) {
      builder.addOperation(
        Operation.payment({
          destination: p.to,
          asset: Asset.native(),
          amount: formatAmount(p.stroops),
          ...(p.from !== source ? { source: p.from } : {}),
        }),
      );
    }
    const built = builder.setTimeout(0).build();
    // `hash()` returns bytes, not a Buffer: without the conversion the
    // "hash" would be a comma separated list of numbers.
    const hash = Buffer.from(built.hash()).toString("hex");
    this.transactions.set(hash, {
      status: "SUCCESS",
      txHash: hash,
      ledger,
      applicationOrder: tx,
      envelopeXdr: built.toEnvelope().toXDR("base64"),
    });
    payments.forEach((p, op) => this.addEvent(ledger, tx, op, hash, p.from, p.to, p.stroops));
    return hash;
  }

  /** Add transactions without payment events, so a ledger has realistic neighbours. */
  addOtherTransactions(ledger: number, orders: readonly number[]): void {
    for (const order of orders) {
      const hash = (ledger.toString(16) + "-" + order).padStart(64, "e");
      this.transactions.set(hash, { status: "SUCCESS", txHash: hash, ledger, applicationOrder: order });
    }
  }

  /**
   * Add a transaction that merges an account into another. Horizon lists the
   * merge in `/payments` (its `IsPayment()` rule holds for `account_merge`),
   * and the merged balance moves as a CAP-67 transfer of the native asset.
   */
  addMergeTransaction(ledger: number, tx: number, source: string, destination: string, stroops: bigint): string {
    const builder = new TransactionBuilder(new Account(source, "1"), { fee: "100", networkPassphrase: Networks.TESTNET });
    builder.addOperation(Operation.accountMerge({ destination }));
    const built = builder.setTimeout(0).build();
    const hash = Buffer.from(built.hash()).toString("hex");
    this.transactions.set(hash, {
      status: "SUCCESS",
      txHash: hash,
      ledger,
      applicationOrder: tx,
      envelopeXdr: built.toEnvelope().toXDR("base64"),
    });
    this.addEvent(ledger, tx, 0, hash, source, destination, stroops);
    return hash;
  }

  /**
   * Add a SEP-41 `transfer` of a custom token contract (not a Stellar Asset
   * Contract: no SEP-11 asset topic). Horizon never lists it as a payment.
   */
  addContractTransfer(ledger: number, tx: number, from: string, to: string, stroops: bigint): void {
    this.addEvent(ledger, tx, 0, "cd".repeat(32), from, to, stroops, { contractId: from, sep41: true });
  }

  private addEvent(
    ledger: number,
    tx: number,
    op: number,
    hash: string,
    from: string,
    to: string,
    stroops: bigint,
    token: { contractId: string; sep41: boolean } = { contractId: NATIVE_SAC, sep41: false },
  ) {
    const toid = encodeToid({ ledger, transactionOrder: tx, operationOrder: op });
    const index = this.events.filter((e) => e.toid === toid).length;
    this.events.push({
      id: toid.toString().padStart(19, "0") + "-" + String(index).padStart(10, "0"),
      type: "contract",
      ledger,
      ledgerClosedAt: new Date(Date.UTC(2026, 0, 1) + ledger * 5000).toISOString().replace(".000Z", "Z"),
      transactionIndex: tx,
      operationIndex: op,
      txHash: hash,
      // CAP-67 events of classic operations come from the asset's SAC.
      contractId: new Contract(token.contractId),
      topic: [
        xdr.ScVal.scvSymbol("transfer"),
        Address.fromString(from).toScVal(),
        Address.fromString(to).toScVal(),
        ...(token.sep41 ? [] : [xdr.ScVal.scvString("native")]),
      ],
      value: nativeToScVal(stroops, { type: "i128" }),
      toid,
      index,
    });
    this.events.sort((a, b) => (a.toid === b.toid ? a.index - b.index : a.toid < b.toid ? -1 : 1));
  }

  /** The passphrase getNetwork reports. */
  passphrase: string = Networks.TESTNET;

  async getHealth() {
    this.calls.push({ method: "getHealth" });
    return { latestLedger: this.latestLedger, oldestLedger: this.oldestLedger };
  }

  async getNetwork() {
    this.calls.push({ method: "getNetwork" });
    return { passphrase: this.passphrase, protocolVersion: 30 };
  }

  async getVersionInfo() {
    this.calls.push({ method: "getVersionInfo" });
    return { version: "30.0.1-fake", protocolVersion: 30, captiveCoreVersion: "stellar-core 30.0.0 (fake)" };
  }

  async getLatestLedger() {
    this.calls.push({ method: "getLatestLedger" });
    return { sequence: this.latestLedger, protocolVersion: 30 };
  }

  async getEvents(request: Parameters<RpcBackend["getEvents"]>[0]) {
    this.calls.push({ method: "getEvents", params: request });
    const { cursor, startLedger, endLedger } = request;
    if (cursor !== undefined && (startLedger !== undefined || endLedger !== undefined)) {
      throw new Error("-32602 ledger ranges and cursor cannot both be set");
    }
    let afterToid: bigint;
    let afterIndex: number;
    let fromLedger: number;
    if (cursor !== undefined) {
      const [t, i] = cursor.split("-") as [string, string];
      afterToid = BigInt(t);
      afterIndex = Number(i);
      fromLedger = Number(afterToid >> 32n);
    } else {
      if (startLedger === undefined || startLedger < this.oldestLedger || startLedger > this.latestLedger) {
        throw new Error("-32600 startLedger must be within the ledger range");
      }
      afterToid = encodeToid({ ledger: startLedger, transactionOrder: 0, operationOrder: 0 });
      afterIndex = -1;
      fromLedger = startLedger;
    }
    const toLedger = Math.min(endLedger ?? Infinity, fromLedger + this.window, this.latestLedger + 1);
    const limit = request.limit ?? 100;
    const out: StoredEvent[] = [];
    for (const e of this.events) {
      const after = e.toid > afterToid || (e.toid === afterToid && e.index > afterIndex);
      if (!after || e.ledger >= toLedger || !matches(e, request.filters)) continue;
      out.push(e);
      if (out.length === limit) {
        return { events: out, cursor: e.id, latestLedger: this.latestLedger, oldestLedger: this.oldestLedger };
      }
    }
    const end = encodeToid({ ledger: toLedger - 1, transactionOrder: (1 << 20) - 1, operationOrder: 4095 });
    return {
      events: out,
      cursor: end.toString().padStart(19, "0") + "-4294967295",
      latestLedger: this.latestLedger,
      oldestLedger: this.oldestLedger,
    };
  }

  async getTransaction(hash: string): Promise<RpcTransaction> {
    this.calls.push({ method: "getTransaction", params: hash });
    return this.transactions.get(hash) ?? { status: "NOT_FOUND" };
  }

  /** Exclusive TOID cursor or startLedger, never both; at most 200 per call. */
  async getTransactions(request: { startLedger?: number; cursor?: string; limit: number }) {
    this.calls.push({ method: "getTransactions", params: request });
    if (request.cursor !== undefined && request.startLedger !== undefined) {
      throw new Error("-32600 startLedger and cursor cannot both be set");
    }
    if (request.limit > 200) {
      throw new Error("-32600 limit must not exceed 200");
    }
    const after =
      request.cursor !== undefined
        ? BigInt(request.cursor)
        : encodeToid({ ledger: request.startLedger ?? this.oldestLedger, transactionOrder: 0, operationOrder: 0 });
    const all = [...this.transactions.values()]
      .map((t) => ({ ...t, toid: encodeToid({ ledger: t.ledger!, transactionOrder: t.applicationOrder!, operationOrder: 0 }) }))
      .filter((t) => t.toid > after)
      .sort((a, b) => (a.toid < b.toid ? -1 : 1))
      .slice(0, request.limit);
    const last = all.at(-1);
    return {
      transactions: all.map(({ toid: _toid, ...t }) => t as RpcTransaction & { txHash: string; ledger: number; applicationOrder: number }),
      cursor: last ? (last.toid + 1n).toString() : (request.cursor ?? ""),
    };
  }

  async getLedgerEntries() {
    return { entries: [], latestLedger: this.latestLedger };
  }

  async getAccountEntry() {
    return null;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}

function matches(event: RpcEvent, filters: ReadonlyArray<EventFilter>): boolean {
  if (filters.length === 0) return true;
  const topic = (event.topic ?? []).map((t) => t.toXDR("base64"));
  return filters.some((f) => {
    if (f.type !== undefined && f.type !== event.type) return false;
    if (!f.topics) return true;
    return f.topics.some((pattern) => {
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === "**") return true;
        if (i >= topic.length) return false;
        if (pattern[i] !== "*" && pattern[i] !== topic[i]) return false;
      }
      return pattern.length === topic.length;
    });
  });
}

function formatAmount(stroops: bigint): string {
  return (stroops / 10_000_000n).toString() + "." + (stroops % 10_000_000n).toString().padStart(7, "0");
}
