import { badRequest } from "./errors.js";
import { parseToid } from "./toid.js";

/**
 * The paging parameters of a Horizon list endpoint, validated with Horizon's
 * rules and reasons (captured on testnet 2026-12-02).
 */
export interface PageQuery {
  /** `""` when absent, `"now"`, or a decimal TOID. Never converted to a number. */
  readonly cursor: string;
  readonly limit: number;
  readonly order: "asc" | "desc";
}

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 200;

export function parsePageQuery(params: URLSearchParams): PageQuery {
  return {
    cursor: parseCursor(params.get("cursor") ?? ""),
    limit: parseLimit(params.get("limit") ?? ""),
    order: parseOrder(params.get("order") ?? ""),
  };
}

function parseCursor(cursor: string): string {
  if (cursor === "" || cursor === "now") {
    return cursor;
  }
  if (/^-\d+$/.test(cursor)) {
    throw badRequest("cursor", `the cursor ${cursor} is a negative number: `);
  }
  try {
    parseToid(cursor);
  } catch {
    throw badRequest("cursor", "cursor: invalid value");
  }
  return cursor;
}

function parseLimit(limit: string): number {
  if (limit === "") {
    return DEFAULT_LIMIT;
  }
  if (!/^-?\d{1,10}$/.test(limit)) {
    throw badRequest("limit", "unparseable value");
  }
  const value = Number.parseInt(limit, 10);
  if (value <= 0) {
    throw badRequest("limit", "invalid limit: non-positive value provided");
  }
  if (value > MAX_LIMIT) {
    throw badRequest("limit", `invalid limit: value provided that is over limit max of ${MAX_LIMIT}`);
  }
  return value;
}

function parseOrder(order: string): "asc" | "desc" {
  if (order === "") {
    return "asc";
  }
  if (order !== "asc" && order !== "desc") {
    throw badRequest("order", "order: invalid value");
  }
  return order;
}

/**
 * The payment-list filters Port cannot honour. They are rejected instead of
 * ignored, so a client never mistakes a partial list for the one it asked for.
 */
export function rejectUnsupportedPaymentParams(params: URLSearchParams): void {
  const includeFailed = params.get("include_failed") ?? "";
  if (includeFailed === "true") {
    throw badRequest(
      "include_failed",
      "include_failed=true is not supported by Port: failed transactions emit no transfer events",
    );
  }
  if (includeFailed !== "" && includeFailed !== "false") {
    throw badRequest("include_failed", "unparseable value");
  }
  if ((params.get("join") ?? "") !== "") {
    throw badRequest("join", "join is not supported by Port");
  }
}

/** `include_failed` and `join` of `GET /transactions`: a boolean, and no join. */
export function parseTransactionListParams(params: URLSearchParams): { includeFailed: boolean } {
  const includeFailed = params.get("include_failed") ?? "";
  if (includeFailed !== "" && includeFailed !== "true" && includeFailed !== "false") {
    throw badRequest("include_failed", "unparseable value");
  }
  if ((params.get("join") ?? "") !== "") {
    throw badRequest("join", "join is not supported by Port");
  }
  return { includeFailed: includeFailed === "true" };
}
