import { describe, expect, it } from "vitest";
import { migrateSource } from "../../src/codemod/index.js";

const APP = `import { Horizon, TransactionBuilder } from "@stellar/stellar-sdk";
const server: Horizon.Server = new Horizon.Server("https://horizon-testnet.stellar.org");

export async function build(id: string) {
  const account = await server.loadAccount(id);
  return new TransactionBuilder(account, { fee: "100" });
}

export async function history(id: string) {
  return server.payments().forAccount(id).call();
}
`;

describe("codemod, RPC-native target", () => {
  it("rewrites the client, the testnet URL, loadAccount and the import", () => {
    const result = migrateSource(APP, { target: "rpc" });
    expect(result.source).toBe(`import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";
const server: rpc.Server = new rpc.Server("https://soroban-testnet.stellar.org");

export async function build(id: string) {
  const account = await server.getAccount(id);
  return new TransactionBuilder(account, { fee: "100" });
}

export async function history(id: string) {
  return server.payments().forAccount(id).call();
}
`);
    expect(result.changes.map((c) => [c.kind, c.before, c.after])).toEqual([
      ["client", "Horizon.Server", "rpc.Server"],
      ["url", '"https://horizon-testnet.stellar.org"', '"https://soroban-testnet.stellar.org"'],
      ["call", ".loadAccount(", ".getAccount("],
      ["import", 'import { Horizon, TransactionBuilder } from "@stellar/stellar-sdk";', 'import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";'],
      ["manual", ".payments().forAccount(", "getEvents (CAP-67 transfer, account in topic[1]/topic[2])"],
    ]);
    expect(result.changes.find((c) => c.kind === "manual")?.line).toBe(10);
  });

  it("reports a non-testnet URL instead of guessing an RPC endpoint", () => {
    const result = migrateSource('import { Horizon } from "@stellar/stellar-sdk";\nconst s = new Horizon.Server(url);\n', { target: "rpc" });
    expect(result.source).toBe('import { rpc } from "@stellar/stellar-sdk";\nconst s = new rpc.Server(url);\n');
    expect(result.changes).toContainEqual(expect.objectContaining({ kind: "manual", before: "new rpc.Server(url)", line: 2 }));
  });

  it("keeps Horizon imported while other Horizon names are still used", () => {
    const source = 'import { Horizon } from "@stellar/stellar-sdk";\nconst s = new Horizon.Server(u);\ntype R = Horizon.HorizonApi.AccountResponse;\n';
    const result = migrateSource(source, { target: "rpc" });
    expect(result.source.split("\n")[0]).toBe('import { Horizon, rpc } from "@stellar/stellar-sdk";');
    expect(result.source).toContain("Horizon.HorizonApi.AccountResponse");
  });

  it("never rewrites a submission or a stream, only reports them", () => {
    const source = "await server.submitTransaction(tx);\nserver.payments().cursor('now').stream({});\n";
    const result = migrateSource(source, { target: "rpc" });
    expect(result.source).toBe(source);
    expect(result.changes.map((c) => [c.kind, c.before, c.line])).toEqual([
      ["manual", ".submitTransaction(", 1],
      ["manual", ".payments()", 2],
      ["manual", ".stream(", 2],
    ]);
  });

  it("keeps the default target unchanged (Port client)", () => {
    expect(migrateSource(APP).source).toBe(migrateSource(APP, { target: "port" }).source);
    expect(migrateSource(APP).source).toContain("PortClient");
  });

  it("is deterministic and leaves a file without Horizon alone", () => {
    expect(migrateSource(APP, { target: "rpc" })).toEqual(migrateSource(APP, { target: "rpc" }));
    const plain = 'import { Asset } from "@stellar/stellar-sdk";\n';
    expect(migrateSource(plain, { target: "rpc" })).toEqual({ source: plain, changes: [] });
  });
});
