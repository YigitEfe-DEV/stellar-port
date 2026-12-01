import type { HorizonPayment } from "./horizon.js";
import type { PageQuery } from "./query.js";

/**
 * HAL links in Horizon's exact layout.
 *
 * Every href starts from the configured public base URL. The `Host` header of
 * the request is never used: a client could otherwise make the bridge hand out
 * links to a host of its choice.
 */

export interface Link {
  readonly href: string;
  readonly templated?: true;
}

export interface Page<T> {
  readonly _links: { readonly self: Link; readonly next: Link; readonly prev: Link };
  readonly _embedded: { readonly records: readonly T[] };
}

/** Validate and normalise a public base URL: http(s), no query, no fragment, no trailing slash. */
export function normaliseBaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("publicBaseUrl is not a URL: " + url);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("publicBaseUrl must be http or https: " + url);
  }
  if (parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
    throw new Error("publicBaseUrl must not carry credentials, a query or a fragment: " + url);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function pageHref(base: string, path: string, cursor: string, limit: number, order: string): string {
  return `${base}${path}?cursor=${encodeURIComponent(cursor)}&limit=${limit}&order=${order}`;
}

/**
 * The self/next/prev links of a page. `next` continues after the last record
 * in the same order; `prev` goes back before the first record in the opposite
 * order. With no records both reuse `emptyCursor`, as Horizon does.
 */
export function page<T extends { paging_token: string }>(
  base: string,
  path: string,
  query: PageQuery,
  records: readonly T[],
  cursors: { readonly self: string; readonly next: string; readonly prev: string },
): Page<T> {
  const reverse = query.order === "asc" ? "desc" : "asc";
  return {
    _links: {
      self: { href: pageHref(base, path, cursors.self, query.limit, query.order) },
      next: { href: pageHref(base, path, cursors.next, query.limit, query.order) },
      prev: { href: pageHref(base, path, cursors.prev, query.limit, reverse) },
    },
    _embedded: { records },
  };
}

/** A payment record with its Horizon `_links`, links first as Horizon orders them. */
export function withPaymentLinks(base: string, payment: HorizonPayment): HorizonPayment & { _links: Record<string, Link> } {
  const op = `${base}/operations/${payment.id}`;
  return {
    _links: {
      self: { href: op },
      transaction: { href: `${base}/transactions/${payment.transaction_hash}` },
      effects: { href: `${op}/effects` },
      succeeds: { href: `${base}/effects?order=desc&cursor=${payment.id}` },
      precedes: { href: `${base}/effects?order=asc&cursor=${payment.id}` },
    },
    ...payment,
  };
}

/** The `_links` of an account record. */
export function accountLinks(base: string, id: string): Record<string, Link> {
  const account = `${base}/accounts/${id}`;
  const list = (name: string): Link => ({ href: `${account}/${name}{?cursor,limit,order}`, templated: true });
  return {
    self: { href: account },
    transactions: list("transactions"),
    operations: list("operations"),
    payments: list("payments"),
    effects: list("effects"),
    offers: list("offers"),
    trades: list("trades"),
    data: { href: `${account}/data/{key}`, templated: true },
  };
}
