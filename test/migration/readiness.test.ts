import { describe, expect, it } from "vitest";
import type { ParityReport, ScanFinding, ScanReport } from "../../src/contracts.js";
import { assessReadiness } from "../../src/migration/readiness/index.js";

const clock = () => new Date("2026-12-03T00:00:00.000Z");
const finding = (over: Partial<ScanFinding>): ScanFinding => ({
  file: "app.ts",
  line: 1,
  usage: ".payments()",
  endpoint: "/payments",
  support: "partial",
  rpcNative: "getEvents",
  ...over,
});
const scan = (findings: ScanFinding[], filesScanned = 1): ScanReport => ({ schema: "stellar-port/scan@1", generatedAt: "", root: ".", filesScanned, findings });
const parity = (totals: Partial<ParityReport["totals"]>): ParityReport => ({
  schema: "stellar-port/parity@1",
  generatedAt: "",
  network: "testnet",
  reference: "r",
  candidate: "c",
  totals: { compared: 1000, equivalent: 1000, unknown: 0, mismatched: 0, financialMismatches: 0, ...totals },
  mismatches: [],
});
const status = (r: ReturnType<typeof assessReadiness>) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));

describe("exit readiness", () => {
  it("is ready only with full evidence", () => {
    const r = assessReadiness({ scan: scan([finding({})]), parity: parity({}), clock });
    expect(r.verdict).toBe("ready");
    expect(r.generatedAt).toBe("2026-12-03T00:00:00.000Z");
    expect(r.checks.map((c) => c.id)).toEqual([...r.checks.map((c) => c.id)].sort());
  });

  it("is unknown, never ready, without a parity report", () => {
    const r = assessReadiness({ scan: scan([finding({})]), clock });
    expect(r.verdict).toBe("unknown");
    expect(status(r)).toMatchObject({ parity_threshold: "unknown", financial_mismatches: "unknown", parity_unknown_share: "unknown" });
  });

  it("is unknown when nothing was scanned or nothing was comparable", () => {
    expect(assessReadiness({ scan: scan([], 0), parity: parity({}), clock }).verdict).toBe("unknown");
    expect(status(assessReadiness({ scan: scan([]), parity: parity({ compared: 5, equivalent: 0, unknown: 5 }), clock }))).toMatchObject({
      parity_threshold: "unknown",
      parity_unknown_share: "unknown",
    });
  });

  it("blocks on unsupported or planned endpoints and missing RPC-native replacements", () => {
    const r = assessReadiness({
      scan: scan([finding({ usage: ".effects()", endpoint: "/effects", support: "unsupported", rpcNative: null }), finding({ support: "planned" })]),
      parity: parity({}),
      clock,
    });
    expect(r.verdict).toBe("blocked");
    expect(status(r)).toMatchObject({ endpoint_support: "fail", rpc_native_coverage: "fail" });
  });

  it("applies the 99.9% threshold exactly", () => {
    expect(status(assessReadiness({ scan: scan([]), parity: parity({ equivalent: 999, mismatched: 1 }), clock })).parity_threshold).toBe("pass");
    expect(status(assessReadiness({ scan: scan([]), parity: parity({ equivalent: 998, mismatched: 2 }), clock })).parity_threshold).toBe("fail");
  });

  it("blocks on any financial mismatch", () => {
    const r = assessReadiness({ scan: scan([]), parity: parity({ equivalent: 1000, financialMismatches: 1 }), clock });
    expect(r.verdict).toBe("blocked");
    expect(status(r).financial_mismatches).toBe("fail");
  });

  it("leaves submission sites unknown until reviewed", () => {
    const r = assessReadiness({
      scan: scan([finding({ usage: ".submitTransaction(", endpoint: "POST /transactions", support: "partial", rpcNative: "sendTransaction" })]),
      parity: parity({}),
      clock,
    });
    expect(status(r).submission_path).toBe("unknown");
    expect(r.verdict).toBe("unknown");
  });

  it("treats too many unknown parity cases as missing evidence", () => {
    const r = assessReadiness({ scan: scan([]), parity: parity({ compared: 100, equivalent: 90, unknown: 10 }), clock });
    expect(status(r)).toMatchObject({ parity_threshold: "pass", parity_unknown_share: "unknown" });
    expect(r.verdict).toBe("unknown");
  });
});
