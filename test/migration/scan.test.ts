import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ENDPOINT_SUPPORT, RPC_NATIVE, scanDirectory, scanSource } from "../../src/migration/scan/index.js";
import { canonicalJson } from "../../src/migration/json.js";

const APP = `import { Horizon } from "@stellar/stellar-sdk";
const server = new Horizon.Server("https://horizon-testnet.stellar.org");

export async function main(id: string, tx: unknown) {
  const account = await server.loadAccount(id);
  const page = await server
    .payments()
    .forAccount(id)
    .order("desc")
    .call();
  server.payments().cursor("now").stream({ onmessage: console.log });
  await server.transactions().transaction("abc").call();
  await server.offers().forAccount(id).call();
  await server.submitTransaction(tx as never);
  const raw = await fetch("https://horizon-testnet.stellar.org/accounts/" + id + "/payments?limit=5");
  return { account, page, raw };
}
`;

const root = mkdtempSync(join(tmpdir(), "port-scan-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("dependency scanner", () => {
  it("maps Horizon SDK calls to endpoints, matrix support and RPC-native methods", () => {
    const findings = scanSource("app.ts", APP).map((f) => [f.line, f.usage, f.endpoint, f.support, f.rpcNative !== null]);
    expect(findings).toEqual([
      [2, "Horizon.Server", null, "partial", true],
      [2, "fetch(horizon)", "/", "partial", true],
      [5, ".loadAccount(", "/accounts/{id}", "partial", true],
      [7, ".payments().forAccount(", "/accounts/{id}/payments", "partial", true],
      [11, ".payments()", "/payments", "partial", true],
      [11, ".stream(", null, "partial", true],
      [12, ".transactions().transaction(", "/transactions/{hash}", "planned", true],
      [13, ".offers()", "/offers", "unsupported", true],
      [14, ".submitTransaction(", "POST /transactions", "planned", true],
      [15, "fetch(horizon)", "/accounts/{id}", "partial", true],
    ]);
  });

  it("reports the 1-based column and the endpoint-matrix row of each finding", () => {
    const findings = scanSource("app.ts", APP);
    const load = findings.find((f) => f.usage === ".loadAccount(")!;
    expect([load.line, load.column, load.matrix]).toEqual([5, 31, "P1 GET /accounts/{id}"]);
    const server = findings.find((f) => f.usage === "Horizon.Server")!;
    expect([server.line, server.column, server.matrix]).toEqual([2, 20, null]);
    const url = findings.find((f) => f.usage === "fetch(horizon)" && f.line === 15)!;
    expect([url.column, url.matrix]).toEqual([28, "P1 GET /accounts/{id}"]);
    const page = findings.find((f) => f.usage === ".payments()" && f.line === 11)!;
    expect(page.column).toBe(9);
  });

  it("walks a tree, skips node_modules and dist, and is deterministic", () => {
    mkdirSync(join(root, "src", "lib"), { recursive: true });
    mkdirSync(join(root, "node_modules", "x"), { recursive: true });
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), APP);
    writeFileSync(join(root, "src", "lib", "ledgers.js"), "export const l = (s) => s.ledgers().ledger(1).call();\n");
    writeFileSync(join(root, "src", "notes.md"), "server.payments()");
    writeFileSync(join(root, "node_modules", "x", "index.js"), "server.payments()");
    writeFileSync(join(root, "dist", "app.js"), "server.payments()");
    const clock = () => new Date("2026-12-03T00:00:00.000Z");
    const report = scanDirectory(root, { clock });
    expect(report.schema).toBe("stellar-port/scan@1");
    expect(report.filesScanned).toBe(2);
    expect(new Set(report.findings.map((f) => f.file))).toEqual(new Set(["src/app.ts", "src/lib/ledgers.js"]));
    expect(report.findings.find((f) => f.file === "src/lib/ledgers.js")).toMatchObject({ usage: ".ledgers().ledger(", endpoint: "/ledgers/{sequence}", support: "planned", rpcNative: "getLedgers" });
    expect(canonicalJson(scanDirectory(root, { clock }))).toBe(canonicalJson(report));
  });

  it("has an RPC-native entry for every endpoint of the support table", () => {
    expect(Object.keys(RPC_NATIVE).sort()).toEqual(Object.keys(ENDPOINT_SUPPORT).sort());
  });
});
