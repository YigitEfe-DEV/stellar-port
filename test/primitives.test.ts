import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { formatStroops, parseAmount } from "../src/amount.js";
import { parseSep11Asset, sep11Of } from "../src/asset.js";
import { decodeToid, encodeToid, operationToid, parseToid } from "../src/toid.js";

describe("formatStroops", () => {
  it("formats with exactly seven decimals", () => {
    expect(formatStroops(10_000_000n)).toBe("1.0000000");
    expect(formatStroops(0n)).toBe("0.0000000");
    expect(formatStroops(1n)).toBe("0.0000001");
    expect(formatStroops(126_315_638_351n)).toBe("12631.5638351");
    expect(formatStroops(-15n)).toBe("-0.0000015");
  });

  it("keeps i64 max and i128 values exact", () => {
    expect(formatStroops(9_223_372_036_854_775_807n)).toBe("922337203685.4775807");
    expect(formatStroops(170141183460469231731687303715884105727n)).toBe(
      "17014118346046923173168730371588.4105727",
    );
  });

  it("refuses unsafe numbers", () => {
    expect(() => formatStroops(2 ** 60)).toThrow(RangeError);
  });
});

describe("parseAmount", () => {
  it("round-trips Horizon amounts", () => {
    for (const s of ["1.0000000", "0.0000001", "12631.5638351", "922337203685.4775807"]) {
      expect(formatStroops(parseAmount(s))).toBe(s);
    }
    expect(parseAmount("1.5")).toBe(15_000_000n);
    expect(parseAmount("3")).toBe(30_000_000n);
  });

  it("rejects more than seven decimals and garbage", () => {
    expect(() => parseAmount("1.00000001")).toThrow(RangeError);
    expect(() => parseAmount("1e7")).toThrow(RangeError);
    expect(() => parseAmount("")).toThrow(RangeError);
  });
});

describe("TOID", () => {
  it("matches the Horizon paging token of the testnet anchor payment", () => {
    // Fixture 2026-12-01: ledger 6028204, application order 1, operation 1.
    expect(encodeToid({ ledger: 6028204, transactionOrder: 1, operationOrder: 1 })).toBe(25890939033620481n);
    expect(operationToid({ ledger: 6028204, transactionIndex: 1, operationIndex: 0 })).toBe("25890939033620481");
  });

  it("decodes what it encodes, above 2^53", () => {
    const toid = { ledger: 2_000_000_000, transactionOrder: 1_048_575, operationOrder: 4095 };
    const encoded = encodeToid(toid);
    expect(encoded > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(decodeToid(encoded)).toEqual(toid);
    expect(decodeToid(encoded.toString())).toEqual(toid);
  });

  it("rejects out of range parts and non-decimal strings", () => {
    expect(() => encodeToid({ ledger: 1, transactionOrder: 1 << 20, operationOrder: 0 })).toThrow(RangeError);
    expect(() => encodeToid({ ledger: 1, transactionOrder: 0, operationOrder: 4096 })).toThrow(RangeError);
    expect(() => parseToid("1-2-3")).toThrow(RangeError);
    expect(() => parseToid("-1")).toThrow(RangeError);
    expect(() => parseToid("9223372036854775808")).toThrow(RangeError);
  });
});

describe("parseSep11Asset", () => {
  const issuer = Keypair.random().publicKey();

  it("parses native, alphanum4 and alphanum12", () => {
    expect(parseSep11Asset("native")).toEqual({ asset_type: "native" });
    expect(parseSep11Asset("USDC:" + issuer)).toEqual({
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: issuer,
    });
    expect(parseSep11Asset("LONGASSET:" + issuer)?.asset_type).toBe("credit_alphanum12");
    expect(sep11Of(parseSep11Asset("USDC:" + issuer)!)).toBe("USDC:" + issuer);
  });

  it("never defaults an unknown string to native", () => {
    expect(parseSep11Asset("XLM")).toBeUndefined();
    expect(parseSep11Asset("USDC")).toBeUndefined();
    expect(parseSep11Asset("USDC:GBAD")).toBeUndefined();
    expect(parseSep11Asset("THIRTEENCHARS:" + issuer)).toBeUndefined();
  });
});
