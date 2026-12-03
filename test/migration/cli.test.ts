import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Command } from "commander";
import { registerMigrationCommands } from "../../src/migration/cli.js";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "testnet", "2026-12-01", "horizon", "payment_anchor_page.json");
const tmp = mkdtempSync(join(tmpdir(), "port-cli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const AT = "2026-12-03T00:00:00.000Z";

function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  const program = new Command().exitOverride();
  registerMigrationCommands(program, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), setExitCode: (c) => (code = c) });
  program.parse(args, { from: "user" });
  return { out: out.join(""), err: err.join(""), code };
}

describe("migration CLI", () => {
  it("registers parity, parity-sse, shadow, scan and readiness", () => {
    const program = new Command();
    registerMigrationCommands(program);
    expect(program.commands.map((c) => c.name()).sort()).toEqual(["parity", "parity-sse", "readiness", "scan", "shadow"]);
    const shadow = program.commands.find((c) => c.name() === "shadow")!;
    expect(shadow.options.map((o) => o.long)).toEqual(expect.arrayContaining(["--primary", "--port-url", "--listen"]));
  });

  it("parity: equivalent capture exits 0 with a canonical report", () => {
    const r = run("parity", FIXTURE, FIXTURE, "--generated-at", AT);
    const report = JSON.parse(r.out);
    expect(r.code).toBe(0);
    expect(report).toMatchObject({ schema: "stellar-port/parity@1", generatedAt: AT, totals: { compared: 1, equivalent: 1 } });
    expect(r.out).toBe(run("parity", FIXTURE, FIXTURE, "--generated-at", AT).out);
  });

  it("parity: a wrong amount exits 1 with a financial mismatch", () => {
    const capture = JSON.parse(readFileSync(FIXTURE, "utf8"));
    capture.body._embedded.records[0].amount = "10.0000000";
    const wrong = join(tmp, "wrong.json");
    writeFileSync(wrong, JSON.stringify(capture));
    const r = run("parity", FIXTURE, wrong, "--generated-at", AT);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).totals.financialMismatches).toBe(1);
  });

  it("scan then readiness: a planned endpoint blocks, no parity is unknown", () => {
    const src = join(tmp, "app");
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src);
    writeFileSync(join(src, "a.ts"), "server.payments().call();\n");
    const scanFile = join(tmp, "scan.json");
    run("scan", src, "--out", scanFile, "--generated-at", AT);
    const unknown = run("readiness", "--scan", scanFile, "--generated-at", AT);
    expect(JSON.parse(unknown.out).verdict).toBe("unknown");
    expect(unknown.code).toBe(2);

    writeFileSync(join(src, "b.ts"), "server.ledgers().call();\n");
    run("scan", src, "--out", scanFile, "--generated-at", AT);
    const parityFile = join(tmp, "parity.json");
    run("parity", FIXTURE, FIXTURE, "--out", parityFile, "--generated-at", AT);
    const blocked = run("readiness", "--scan", scanFile, "--parity", parityFile, "--generated-at", AT);
    expect(JSON.parse(blocked.out).verdict).toBe("blocked");
    expect(blocked.code).toBe(1);
  });

  it("readiness rejects a file with the wrong schema", () => {
    expect(() => run("readiness", "--scan", FIXTURE)).toThrow(/stellar-port\/scan@1/);
  });
});
