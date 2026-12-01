/**
 * Total Order IDs, the 64-bit identifiers Horizon uses as `id` and
 * `paging_token` for ledgers, transactions and operations.
 *
 *   ledger sequence : 32 bits
 *   tx app. order   : 20 bits (1-based, 0 for the ledger itself)
 *   operation index : 12 bits (1-based, 0 for the transaction itself)
 *
 * TOIDs exceed 2^53, so they are `bigint` or decimal strings, never numbers.
 */

const TX_BITS = 20n;
const OP_BITS = 12n;
const TX_MASK = (1n << TX_BITS) - 1n;
const OP_MASK = (1n << OP_BITS) - 1n;

export interface Toid {
  readonly ledger: number;
  readonly transactionOrder: number;
  readonly operationOrder: number;
}

export function encodeToid({ ledger, transactionOrder, operationOrder }: Toid): bigint {
  if (!Number.isInteger(ledger) || ledger < 0 || ledger > 0x7fffffff) {
    throw new RangeError("ledger out of range: " + ledger);
  }
  if (!Number.isInteger(transactionOrder) || transactionOrder < 0 || BigInt(transactionOrder) > TX_MASK) {
    throw new RangeError("transaction order out of range: " + transactionOrder);
  }
  if (!Number.isInteger(operationOrder) || operationOrder < 0 || BigInt(operationOrder) > OP_MASK) {
    throw new RangeError("operation order out of range: " + operationOrder);
  }
  return (BigInt(ledger) << (TX_BITS + OP_BITS)) | (BigInt(transactionOrder) << OP_BITS) | BigInt(operationOrder);
}

export function decodeToid(toid: bigint | string): Toid {
  const value = typeof toid === "bigint" ? toid : parseToid(toid);
  return {
    ledger: Number(value >> (TX_BITS + OP_BITS)),
    transactionOrder: Number((value >> OP_BITS) & TX_MASK),
    operationOrder: Number(value & OP_MASK),
  };
}

/** Parse a decimal TOID string. Throws on anything else. */
export function parseToid(text: string): bigint {
  if (!/^\d{1,20}$/.test(text)) {
    throw new RangeError("not a TOID: " + text);
  }
  const value = BigInt(text);
  if (value >= 1n << 63n) {
    throw new RangeError("TOID out of range: " + text);
  }
  return value;
}

/**
 * The Horizon operation TOID of the operation an RPC event belongs to.
 *
 * RPC reports `transactionIndex` as the 1-based application order and
 * `operationIndex` as 0-based; Horizon numbers operations from 1. Verified on
 * testnet 2026-12-01 (fixture payment_anchor_page vs getEvents_anchor_ledger).
 */
export function operationToid(event: { ledger: number; transactionIndex: number; operationIndex: number }): string {
  return encodeToid({
    ledger: event.ledger,
    transactionOrder: event.transactionIndex,
    operationOrder: event.operationIndex + 1,
  }).toString();
}
