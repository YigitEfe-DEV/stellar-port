import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StrKey } from "@stellar/stellar-sdk";
import { checkProviderNetwork, staticKeyProvider, type AccountDataProvider } from "./accounts/provider.js";
import { INVALID_ACCOUNT_ID, loadAccount, type PortAccount } from "./accounts/service.js";
import { probeCapabilities, type CapabilityProbe } from "./capabilities.js";
import type { PortMetrics } from "./contracts.js";
import { badRequest, beforeHistory, notFound, PortError, problemOf, unsupportedEndpoint } from "./errors.js";
import { instrumentBackend, METRICS_CONTENT_TYPE, observeRequest } from "./metrics.js";
import { accountLinks, normaliseBaseUrl, page, withPaymentLinks } from "./hal.js";
import { fetchPaymentPage, rpcCursorAfter, type PaymentPage } from "./paging.js";
import { fetchLedger, fetchLedgerPage, parseLedgerSequence } from "./ledgers.js";
import { rootResource } from "./root.js";
import { fetchTransactionPage, transactionRecord, type HorizonTransactionRecord } from "./transactions.js";
import { parsePageQuery, parseTransactionListParams, rejectUnsupportedPaymentParams, type PageQuery } from "./query.js";
import type { RpcBackend } from "./rpc.js";
import { attachSseStreams, createPaymentStream, formatPaymentFrame, formatProblemFrame, SSE_HEADERS, SseStreams, type SseLimits } from "./sse.js";
import type { Logger } from "./observability/logger.js";
import { decodeToid, parseToid } from "./toid.js";

/**
 * Horizon routes outside the Payments / Wallet profile
 * (docs/endpoint-matrix.md "Out of profile"). They answer a documented 501
 * `unsupported_endpoint`, never 404 or an empty page. Matched on the path
 * template so the problem names the route, not the raw path.
 */
const OUT_OF_PROFILE: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/offers(\/[^/]+(\/trades)?)?$/, "/offers"],
  [/^\/trades$/, "/trades"],
  [/^\/effects$/, "/effects"],
  [/^\/operations(\/[^/]+(\/effects)?)?$/, "/operations"],
  [/^\/liquidity_pools(\/[^/]+(\/(effects|operations|trades|transactions))?)?$/, "/liquidity_pools"],
  [/^\/claimable_balances(\/[^/]+(\/(operations|transactions))?)?$/, "/claimable_balances"],
  [/^\/assets$/, "/assets"],
  [/^\/order_book$/, "/order_book"],
  [/^\/trade_aggregations$/, "/trade_aggregations"],
  [/^\/paths(\/strict-receive|\/strict-send)?$/, "/paths"],
  [/^\/fee_stats$/, "/fee_stats"],
  [/^\/accounts$/, "/accounts"],
  [/^\/accounts\/[^/]+\/(operations|effects|trades|offers|transactions)$/, "/accounts/{id}/$1"],
  [/^\/accounts\/[^/]+\/data\/[^/]+$/, "/accounts/{id}/data/{key}"],
  [/^\/ledgers\/[^/]+\/(operations|effects|payments|transactions)$/, "/ledgers/{sequence}/$1"],
  [/^\/transactions\/[^/]+\/(operations|effects|payments)$/, "/transactions/{hash}/$1"],
];

/**
 * The route template of a path, for metrics labels: bounded cardinality, no
 * account ids, hashes or ledger numbers.
 */
export function routeOf(path: string): string {
  if (path === "/" || path === "/metrics" || path === "/port/capabilities" || path === "/payments" || path === "/transactions" || path === "/ledgers") {
    return path;
  }
  if (/^\/accounts\/[^/]+\/payments$/.test(path)) return "/accounts/{id}/payments";
  if (/^\/accounts\/[^/]+$/.test(path)) return "/accounts/{id}";
  if (/^\/transactions\/[^/]+$/.test(path)) return "/transactions/{hash}";
  if (/^\/ledgers\/[^/]+$/.test(path)) return "/ledgers/{sequence}";
  return outOfProfileRoute(path) ?? "unmatched";
}

/** The out-of-profile route template a path belongs to, if any. */
export function outOfProfileRoute(path: string): string | undefined {
  for (const [pattern, template] of OUT_OF_PROFILE) {
    const match = pattern.exec(path);
    if (match) return template.replace("$1", match[1] ?? "");
  }
  return undefined;
}

/** The options of the bridge. */
export interface PortOptions {
  /** The network the bridge talks to. */
  readonly networkPassphrase?: string;
  /**
   * SEP-11 assets (`CODE:ISSUER`) whose trustlines are looked up for every
   * account. Stellar RPC cannot list the trustlines of an account, it can only
   * fetch the ones it is asked for by key.
   */
  readonly trustlineAssets?: readonly string[];
  /**
   * Sources of account subentry keys (trustlines, data, offers, pool shares),
   * combined with `trustlineAssets`. See accounts/provider.ts.
   */
  readonly accountDataProviders?: readonly AccountDataProvider[];
  /**
   * What to do when an account has subentries Port cannot account for, so its
   * balance list may be missing trustlines. `mark` (default) answers with
   * `port_completeness.balances = "incomplete"`; `error` answers 501.
   */
  readonly incompleteAccounts?: "mark" | "error";
  /**
   * The public URL clients reach the bridge at, e.g. `https://port.example.com`.
   * Every HAL link is built from it; the request `Host` header is never used.
   * Required by createPortServer.
   */
  readonly publicBaseUrl?: string;
  /**
   * Metrics hooks (src/contracts.ts). When set, every request is reported by
   * route template, every RPC call by method, and `GET /metrics` serves
   * `render()`. When absent, `/metrics` is 404.
   */
  readonly metrics?: PortMetrics;
  /** Event stream heartbeat and connection limit (sse.ts). */
  readonly sse?: SseLimits;
  /** Where request errors (5xx, failed streams) are logged. None: not logged. */
  readonly logger?: Logger;
}

/** A client with the shape of the Horizon client, backed by Stellar RPC. */
export class PortClient {
  readonly backend: RpcBackend;
  readonly options: PortOptions;
  readonly providers: readonly AccountDataProvider[];

  constructor(backend: RpcBackend, options: PortOptions = {}) {
    this.backend = options.metrics ? instrumentBackend(backend, options.metrics) : backend;
    this.options = options;
    this.providers = [
      ...(options.trustlineAssets && options.trustlineAssets.length > 0 ? [staticKeyProvider(options.trustlineAssets)] : []),
      ...(options.accountDataProviders ?? []),
    ];
    for (const provider of this.providers) {
      checkProviderNetwork(provider, options.networkPassphrase);
    }
  }

  /** Probe the RPC node (network, version, retention). Never throws. */
  capabilities(): Promise<CapabilityProbe> {
    return probeCapabilities(this.backend, {
      ...(this.options.networkPassphrase !== undefined ? { networkPassphrase: this.options.networkPassphrase } : {}),
    });
  }

  /** The account endpoints. */
  accounts() {
    return {
      /** The account with the given id. */
      accountId: (id: string): Promise<PortAccount> =>
        loadAccount(this.backend, id, {
          providers: this.providers,
          ...(this.options.incompleteAccounts ? { incompleteAccounts: this.options.incompleteAccounts } : {}),
        }),
    };
  }

  /** The transaction endpoints. */
  transactions() {
    return {
      /**
       * The Horizon record of the transaction with the given hash (D15).
       * NOT_FOUND cannot tell "never existed" from "outside the RPC window",
       * so the 404 names the window it searched.
       */
      transaction: async (hash: string, base: string): Promise<HorizonTransactionRecord> => {
        if (!/^[0-9a-fA-F]{64}$/.test(hash)) {
          throw notFound();
        }
        const transaction = await this.backend.getTransaction(hash.toLowerCase());
        if (transaction.status === "NOT_FOUND") {
          throw notFound({
            reason: "not found in the RPC retention window; older transactions cannot be told apart from unknown ones",
            ...(transaction.oldestLedger !== undefined ? { oldest_ledger: String(transaction.oldestLedger) } : {}),
            ...(transaction.latestLedger !== undefined ? { latest_ledger: String(transaction.latestLedger) } : {}),
          });
        }
        return transactionRecord(transaction, base, this.options.networkPassphrase);
      },
    };
  }

  /** The payment endpoints. */
  payments() {
    return {
      /**
       * One page of payments, optionally of one account, in Horizon paging
       * semantics: `cursor` is an exclusive operation TOID, `order` asc/desc.
       */
      page: async (query: PageQuery, account?: string): Promise<PaymentPage> => {
        if (account !== undefined && !StrKey.isValidEd25519PublicKey(account)) {
          throw badRequest("account_id", INVALID_ACCOUNT_ID);
        }
        return fetchPaymentPage(this.backend, query, account, {
          ...(this.options.networkPassphrase ? { networkPassphrase: this.options.networkPassphrase } : {}),
        });
      },
    };
  }
}

/**
 * Build the HTTP server that speaks the Horizon protocol on top of Stellar RPC.
 */
export function createPortServer(client: PortClient, options: PortOptions = {}): Server {
  const configured = options.publicBaseUrl ?? client.options.publicBaseUrl;
  if (!configured) {
    throw new Error("createPortServer: publicBaseUrl is required to build HAL links");
  }
  const base = normaliseBaseUrl(configured);
  const metrics = options.metrics ?? client.options.metrics;
  const logger = options.logger ?? client.options.logger;
  const streams = new SseStreams(options.sse ?? client.options.sse);
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    // Graceful shutdown (shutdown.ts): let keep-alive clients go once answered.
    if (streams.draining) response.setHeader("connection", "close");
    if (metrics) {
      const started = performance.now();
      const route = routeOf(new URL(request.url ?? "/", "http://placeholder.invalid").pathname);
      // `close` fires for finished responses and for clients that went away (SSE).
      response.once("close", () => observeRequest(metrics, route, response.statusCode, performance.now() - started));
    }
    handle(client, { ...options, ...(metrics ? { metrics } : {}), ...(logger ? { logger } : {}) }, streams, base, request, response).catch((error: unknown) => {
      const problem = problemOf(error);
      if (problem.status >= 500 && logger) {
        const route = routeOf(new URL(request.url ?? "/", "http://placeholder.invalid").pathname);
        logger.error("request failed", { method: request.method, route, status: problem.status, type: problem.type, error: errorMessage(error) });
      }
      if (response.headersSent) {
        response.end();
        return;
      }
      writeJson(response, problem.status, problem, PROBLEM_JSON);
    });
  });
  attachSseStreams(server, streams);
  return server;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.name + ": " + error.message : String(error);
}

const HAL_JSON = "application/hal+json; charset=utf-8";
const PROBLEM_JSON = "application/problem+json; charset=utf-8";

async function handle(
  client: PortClient,
  options: PortOptions,
  streams: SseStreams,
  base: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://placeholder.invalid");
  const path = url.pathname;

  // Port is read only (CLAUDE.md, ADR-001): no route accepts a write.
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw unsupportedEndpoint(request.method + " " + path, "Port is read only");
  }
  const outOfProfile = outOfProfileRoute(path);
  if (outOfProfile !== undefined) {
    throw unsupportedEndpoint(outOfProfile);
  }

  if (path === "/") {
    const configured = options.networkPassphrase ?? client.options.networkPassphrase;
    writeJson(response, 200, await rootResource(client.backend, base, configured));
    return;
  }

  if (path === "/metrics") {
    if (!options.metrics) {
      throw notFound();
    }
    let text: string;
    try {
      text = options.metrics.render();
    } catch {
      throw new PortError(500, "Internal Server Error", { detail: "The metrics could not be rendered." });
    }
    response.writeHead(200, { "content-type": METRICS_CONTENT_TYPE });
    response.end(text);
    return;
  }

  if (path === "/port/capabilities") {
    const { manifest } = await client.capabilities();
    writeJson(response, 200, manifest, "application/json; charset=utf-8");
    return;
  }

  const accountPayments = /^\/accounts\/([^/]+)\/payments$/.exec(path);
  if (path === "/payments" || accountPayments) {
    const account = accountPayments ? decodeURIComponent(accountPayments[1] as string) : undefined;
    const query = parsePageQuery(url.searchParams);
    rejectUnsupportedPaymentParams(url.searchParams);
    if (wantsEventStream(request)) {
      await streamPayments(client, options, streams, base, response, query, account);
      return;
    }
    const result = await client.payments().page(query, account);
    const records = result.records.map((payment) => withPaymentLinks(base, payment));
    // A page cut by a budget is not the end of the list: say so (ADR-002).
    const truncated = result.truncated ? { port_paging: { truncated: true, reason: result.truncatedBy ?? "call_budget" } } : {};
    writeJson(response, 200, { ...page(base, path, query, records, result.cursors), ...truncated });
    return;
  }

  const accountMatch = /^\/accounts\/([^/]+)$/.exec(path);
  if (accountMatch) {
    const id = decodeURIComponent(accountMatch[1] as string);
    const account = await client.accounts().accountId(id);
    writeJson(response, 200, { _links: accountLinks(base, id), ...account });
    return;
  }

  if (path === "/transactions") {
    const query = parsePageQuery(url.searchParams);
    const { includeFailed } = parseTransactionListParams(url.searchParams);
    if (wantsEventStream(request)) {
      throw unsupportedEndpoint("/transactions (stream)", "transaction streaming is outside the Port compatibility profile");
    }
    const result = await fetchTransactionPage(client.backend, query, base, {
      includeFailed,
      ...(client.options.networkPassphrase ? { networkPassphrase: client.options.networkPassphrase } : {}),
    });
    writeJson(response, 200, page(base, path, query, result.records, result.cursors));
    return;
  }

  if (path === "/ledgers") {
    const query = parsePageQuery(url.searchParams);
    if (wantsEventStream(request)) {
      throw unsupportedEndpoint("/ledgers (stream)", "ledger streaming is outside the Port compatibility profile");
    }
    const result = await fetchLedgerPage(client.backend, query, base);
    writeJson(response, 200, page(base, path, query, result.records, result.cursors));
    return;
  }

  const ledgerMatch = /^\/ledgers\/([^/]+)$/.exec(path);
  if (ledgerMatch) {
    const sequence = parseLedgerSequence(decodeURIComponent(ledgerMatch[1] as string));
    if (sequence === undefined) {
      throw notFound();
    }
    writeJson(response, 200, await fetchLedger(client.backend, sequence, base));
    return;
  }

  const transactionMatch = /^\/transactions\/([^/]+)$/.exec(path);
  if (transactionMatch) {
    const transaction = await client.transactions().transaction(decodeURIComponent(transactionMatch[1] as string), base);
    writeJson(response, 200, transaction);
    return;
  }

  throw notFound();
}

function wantsEventStream(request: IncomingMessage): boolean {
  return (request.headers.accept ?? "").includes("text/event-stream");
}

/**
 * The SSE mode of a payment list. Starts after `cursor` (a TOID), or at the
 * latest ledger for `now` or no cursor. Reconnect and backfill semantics are
 * week 09; this only makes the starting point correct.
 */
async function streamPayments(
  client: PortClient,
  options: PortOptions,
  streams: SseStreams,
  base: string,
  response: ServerResponse,
  query: PageQuery,
  account: string | undefined,
): Promise<void> {
  if (account !== undefined && !StrKey.isValidEd25519PublicKey(account)) {
    throw badRequest("account_id", INVALID_ACCOUNT_ID);
  }
  // Count the stream before any upstream call; 503 when over --max-streams.
  streams.admit(response);
  const health = await client.backend.getHealth();
  let start: { startLedger: number } | { cursor: string };
  if (query.cursor === "" || query.cursor === "now") {
    start = { startLedger: health.latestLedger };
  } else {
    const after = parseToid(query.cursor);
    // A cursor below the RPC window is an explicit 410 before the stream opens (D17).
    if (decodeToid(after).ledger < health.oldestLedger) {
      throw beforeHistory(health.oldestLedger);
    }
    start = { cursor: rpcCursorAfter(after) };
  }
  response.writeHead(200, SSE_HEADERS);
  // Send the headers now: with no payment yet the client would otherwise wait
  // for the first frame to learn the stream is open.
  response.flushHeaders();
  streams.startHeartbeat(response);
  const passphrase = options.networkPassphrase ?? client.options.networkPassphrase;
  const stream = createPaymentStream(client.backend, {
    ...start,
    ...(account !== undefined ? { accounts: [account] } : {}),
    ...(passphrase !== undefined ? { networkPassphrase: passphrase } : {}),
  });
  // The response, not the request, reports a client that went away.
  response.on("close", () => stream.close());
  try {
    for await (const record of stream) {
      // Ended by a graceful shutdown or by the client: stop writing.
      if (response.writableEnded) break;
      response.write(formatPaymentFrame(record, base));
    }
  } catch (error) {
    // D17: the stream ends with the problem instead of retrying forever
    // silently. A client reconnects with the id of the last frame it got.
    const problem = problemOf(error);
    options.logger?.warn("payment stream failed", { status: problem.status, type: problem.type, error: errorMessage(error) });
    if (!response.writableEnded) response.write(formatProblemFrame(problem));
  }
  response.end();
}

function writeJson(response: ServerResponse, status: number, body: unknown, contentType = HAL_JSON): void {
  response.writeHead(status, { "content-type": contentType });
  response.end(JSON.stringify(body));
}
