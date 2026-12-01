import { describe, expect, it } from "vitest";
import { parsePageQuery } from "../src/query.js";

const parse = (query: string) => parsePageQuery(new URLSearchParams(query));
const reason = (query: string) => {
  try {
    parse(query);
  } catch (error) {
    return (error as { problem: { extras: Record<string, string> } }).problem.extras;
  }
  throw new Error("no error for " + query);
};

describe("parsePageQuery", () => {
  it("applies Horizon defaults", () => {
    expect(parse("")).toEqual({ cursor: "", limit: 10, order: "asc" });
    expect(parse("limit=&order=&cursor=")).toEqual({ cursor: "", limit: 10, order: "asc" });
  });

  it("keeps the cursor as a string, even above 2^53", () => {
    expect(parse("cursor=25890939033620481&limit=200&order=desc")).toEqual({
      cursor: "25890939033620481",
      limit: 200,
      order: "desc",
    });
    expect(parse("cursor=now").cursor).toBe("now");
  });

  // Reasons captured from horizon-testnet on 2026-12-02.
  it.each([
    ["limit=0", { invalid_field: "limit", reason: "invalid limit: non-positive value provided" }],
    ["limit=-1", { invalid_field: "limit", reason: "invalid limit: non-positive value provided" }],
    ["limit=abc", { invalid_field: "limit", reason: "unparseable value" }],
    ["limit=201", { invalid_field: "limit", reason: "invalid limit: value provided that is over limit max of 200" }],
    ["order=ASC", { invalid_field: "order", reason: "order: invalid value" }],
    ["cursor=-1", { invalid_field: "cursor", reason: "the cursor -1 is a negative number: " }],
    ["cursor=12.5", { invalid_field: "cursor", reason: "cursor: invalid value" }],
    ["cursor=99999999999999999999", { invalid_field: "cursor", reason: "cursor: invalid value" }],
  ])("rejects %s like Horizon", (query, extras) => {
    expect(reason(query)).toEqual(extras);
  });
});
