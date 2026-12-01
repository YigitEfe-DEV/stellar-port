import { describe, expect, it } from "vitest";
import { formatPaymentFrame, formatSseFrame } from "../src/sse.js";

describe("formatSseFrame", () => {
  it("writes the event name and the payload", () => {
    const frame = formatSseFrame("payment", { amount: "1" });
    expect(frame).toBe("event: payment\ndata: {\"amount\":\"1\"}\n\n");
  });

  it("writes the id when there is one", () => {
    const frame = formatSseFrame("payment", "x", "42");
    expect(frame).toBe("id: 42\nevent: payment\ndata: x\n\n");
  });

  it("splits a payload over several lines", () => {
    const frame = formatSseFrame("payment", "a\nb");
    expect(frame).toBe("event: payment\ndata: a\ndata: b\n\n");
  });
});

describe("formatPaymentFrame", () => {
  it("uses the paging token as the id", () => {
    const frame = formatPaymentFrame({
      id: "1-2-3",
      paging_token: "1-2-3",
      type: "payment",
      type_i: 1,
      transaction_hash: "abc",
      from: "GA",
      to: "GB",
      amount: "1.0000000",
      transaction_successful: true,
      source_account: "GA",
      asset_type: "native",
      created_at: "2026-01-01T00:00:00Z",
    });
    expect(frame.startsWith("id: 1-2-3\nevent: payment\n")).toBe(true);
  });
});
