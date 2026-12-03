import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { normaliseBaseUrl, withPaymentLinks } from "../src/hal.js";
import { createPortServer, PortClient } from "../src/server.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";

const FIXTURES = join(import.meta.dirname, "fixtures", "testnet", "2026-12-01", "horizon");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name + ".json"), "utf8"));

const A = keypair(1).publicKey();
const B = keypair(2).publicKey();
const BASE = "https://port.example.com/horizon";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(rpc: FakeRpc, publicBaseUrl = BASE + "/"): Promise<string> {
  const server = createPortServer(new PortClient(rpc, { networkPassphrase: Networks.TESTNET }), { publicBaseUrl });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => new Promise((resolve) => server.close(() => resolve()));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function get(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, { headers });
  return { status: response.status, type: response.headers.get("content-type"), body: ((await response.json()) as any) };
}

function rpcWithPayments(n: number): FakeRpc {
  const rpc = new FakeRpc(1_000, 2_000);
  for (let i = 0; i < n; i++) {
    rpc.addPaymentTransaction(1_000 + i * 10, 1, [{ from: A, to: B, stroops: 10_000_000n * BigInt(i + 1) }]);
  }
  return rpc;
}

describe("HTTP payments list", () => {
  it("answers a HAL page with Horizon's link layout and content type", async () => {
    const url = await serve(rpcWithPayments(5));
    const res = await get(url + `/accounts/${A}/payments?limit=2&order=desc`);
    expect(res.status).toBe(200);
    expect(res.type).toBe("application/hal+json; charset=utf-8");
    const [first, second] = res.body._embedded.records;
    const path = `${BASE}/accounts/${A}/payments`;
    expect(res.body._links).toEqual({
      self: { href: `${path}?cursor=&limit=2&order=desc` },
      next: { href: `${path}?cursor=${second.paging_token}&limit=2&order=desc` },
      prev: { href: `${path}?cursor=${first.paging_token}&limit=2&order=asc` },
    });
    expect(first.amount).toBe("5.0000000");
    expect(first._links.self.href).toBe(`${BASE}/operations/${first.id}`);
  });

  it("follows next links to the end of the list", async () => {
    const url = await serve(rpcWithPayments(5));
    const amounts: string[] = [];
    let next = `${url}/payments?limit=2`;
    for (let i = 0; i < 10; i++) {
      const res = await get(next);
      if (res.body._embedded.records.length === 0) break;
      amounts.push(...res.body._embedded.records.map((r: { amount: string }) => r.amount));
      next = res.body._links.next.href.replace(BASE, url);
    }
    expect(amounts).toEqual(["1.0000000", "2.0000000", "3.0000000", "4.0000000", "5.0000000"]);
  });

  it("builds links from the configured base URL, never the Host header", async () => {
    const url = await serve(rpcWithPayments(1));
    const res = await get(url + "/payments", { "x-forwarded-host": "evil.example", host: "evil.example" });
    expect(JSON.stringify(res.body)).not.toContain("evil.example");
    expect(res.body._links.self.href.startsWith(BASE + "/payments?")).toBe(true);
  });

  it.each([
    ["limit=201", "error_limit_too_large"],
    ["cursor=not-a-cursor", "error_bad_cursor"],
    ["order=sideways", "error_bad_order"],
  ])("answers %s with Horizon's exact problem document", async (query, name) => {
    const url = await serve(rpcWithPayments(1));
    const res = await get(url + "/payments?" + query);
    expect(res.type).toBe("application/problem+json; charset=utf-8");
    expect(res.body).toEqual(fixture(name).body);
  });

  it("answers a malformed account id with Horizon's problem document", async () => {
    const url = await serve(rpcWithPayments(1));
    const res = await get(url + "/accounts/GNOTANACCOUNT/payments");
    expect(res.body).toEqual(fixture("error_bad_account_id").body);
  });

  it("refuses filters it cannot honour instead of ignoring them", async () => {
    const url = await serve(rpcWithPayments(1));
    expect((await get(url + "/payments?include_failed=true")).body.extras.invalid_field).toBe("include_failed");
    expect((await get(url + "/payments?join=transactions")).body.extras.invalid_field).toBe("join");
    expect((await get(url + "/payments?include_failed=false")).status).toBe(200);
  });

  it("answers 410 before_history outside the retention window", async () => {
    const url = await serve(rpcWithPayments(1));
    const res = await get(url + "/payments?cursor=1");
    expect(res.status).toBe(410);
    expect(res.body.title).toBe("Data Requested Is Before Recorded History");
  });

  it("switches to server-sent events on Accept: text/event-stream", async () => {
    const url = await serve(rpcWithPayments(1));
    const controller = new AbortController();
    const response = await fetch(url + "/payments?cursor=now", {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    controller.abort();
  });
});

describe("HAL", () => {
  it("reproduces the _links of a real Horizon payment record", () => {
    const record = fixture("account_from_payments").body._embedded.records[0];
    const { _links, ...payment } = record;
    expect(withPaymentLinks("https://horizon-testnet.stellar.org", payment)._links).toEqual(_links);
  });

  it("normalises and validates the public base URL", () => {
    expect(normaliseBaseUrl("https://h.example.com/")).toBe("https://h.example.com");
    expect(normaliseBaseUrl("https://h.example.com/a/b//")).toBe("https://h.example.com/a/b");
    expect(() => normaliseBaseUrl("ftp://h.example.com")).toThrow();
    expect(() => normaliseBaseUrl("https://h.example.com/?x=1")).toThrow();
    expect(() => normaliseBaseUrl("https://user:pw@h.example.com")).toThrow();
    expect(() => normaliseBaseUrl("not a url")).toThrow();
  });

  it("refuses to build a server without a public base URL", () => {
    expect(() => createPortServer(new PortClient(new FakeRpc(1, 2)))).toThrow(/publicBaseUrl/);
  });
});

describe("HTTP account", () => {
  it("answers a Horizon account record with links and Port's completeness report", async () => {
    const { accountEntry, EntryBackend } = await import("./support/ledger.js");
    const entries = new EntryBackend().put(accountEntry(A, { balance: 25_000_000n }));
    const rpc = Object.assign(new FakeRpc(1_000, 2_000), { getLedgerEntries: entries.getLedgerEntries.bind(entries) });
    const url = await serve(rpc);
    const res = await get(`${url}/accounts/${A}`);
    expect(res.status).toBe(200);
    expect(res.type).toBe("application/hal+json; charset=utf-8");
    expect(res.body._links.self.href).toBe(`${BASE}/accounts/${A}`);
    expect(res.body.balances).toEqual([
      { balance: "2.5000000", buying_liabilities: "0.0000000", selling_liabilities: "0.0000000", asset_type: "native" },
    ]);
    expect(res.body.port_completeness).toMatchObject({ balances: "complete", subentries: { total: 0, accounted: 0 } });
    expect(Object.keys(res.body)[0]).toBe("_links");

    const missing = await get(`${url}/accounts/${B}`);
    expect(missing.status).toBe(404);
    expect(missing.type).toBe("application/problem+json; charset=utf-8");
  });
});
