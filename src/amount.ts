/**
 * Exact conversion between stroops and the 7-decimal strings Horizon uses.
 *
 * Money never passes through a JavaScript number (ADR-002): stroops are
 * `bigint`, Horizon amounts are strings with exactly seven decimals.
 */

const SCALE = 10_000_000n;
const DECIMALS = 7;

/** Format a stroop amount the way Horizon does, e.g. 10000000n → "1.0000000". */
export function formatStroops(stroops: bigint | number | string): string {
  const value = typeof stroops === "bigint" ? stroops : toBigInt(stroops);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / SCALE;
  const fraction = (abs % SCALE).toString().padStart(DECIMALS, "0");
  return (negative ? "-" : "") + whole.toString() + "." + fraction;
}

/** Parse a Horizon amount string back into stroops. Rejects more than seven decimals. */
export function parseAmount(amount: string): bigint {
  const match = /^(-)?(\d+)(?:\.(\d{1,7}))?$/.exec(amount);
  if (!match) {
    throw new RangeError("not a Stellar amount: " + amount);
  }
  const [, sign, whole, fraction = ""] = match;
  const value = BigInt(whole as string) * SCALE + BigInt(fraction.padEnd(DECIMALS, "0"));
  return sign ? -value : value;
}

function toBigInt(value: number | string): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("unsafe integer stroop amount: " + value);
  }
  return BigInt(value);
}
