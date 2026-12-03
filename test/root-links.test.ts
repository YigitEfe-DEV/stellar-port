import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closeTimeOf, rootLinks } from "../src/root.js";

/** Horizon's root resource against Port's, from two captured testnet roots. */
const load = (date: string, path: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "testnet", date, path), "utf8")).body;
const HORIZON = "https://horizon-testnet.stellar.org";

describe("GET / _links", () => {
  it.each([
    ["2026-12-01", "horizon/root.json"],
    ["2026-12-03", "horizon/root_latest.json"],
  ])("reproduces every Horizon root link of %s in order, except friendbot", (date, path) => {
    const { friendbot, ...horizon } = load(date, path)._links;
    // Friendbot is a separate service Horizon links only when configured.
    expect(friendbot).toEqual({ href: "https://friendbot.stellar.org/{?addr}", templated: true });
    const { port_capabilities, ...port } = rootLinks(HORIZON);
    expect(port).toEqual(horizon);
    expect(Object.keys(port)).toEqual(Object.keys(horizon));
    expect(port_capabilities).toEqual({ href: `${HORIZON}/port/capabilities` });
  });

  it("builds every href from the public base URL", () => {
    for (const link of Object.values(rootLinks("https://port.example.com/base"))) {
      expect(link.href.startsWith("https://port.example.com/base/")).toBe(true);
    }
  });

  // history_latest_ledger_closed_at: Port derives it from the RPC close time
  // of its latest ledger (getHealth.latestLedgerCloseTime, Unix seconds).
  // Same ledger on both sides: Horizon's root and RPC getLedgers right after.
  it("formats an RPC close time as Horizon's history_latest_ledger_closed_at", () => {
    const root = load("2026-12-03", "horizon/root_latest.json");
    const ledger = load("2026-12-03", "rpc/getLedgers_root_latest.json").result.ledgers[0];
    expect(ledger.sequence).toBe(root.history_latest_ledger);
    expect(closeTimeOf(ledger.ledgerCloseTime)).toBe(root.history_latest_ledger_closed_at);
  });
});
