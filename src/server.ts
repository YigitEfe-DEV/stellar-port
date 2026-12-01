import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  Asset,
  AuthClawbackEnabledFlag,
  AuthImmutableFlag,
  AuthRequiredFlag,
  AuthRevocableFlag,
  Keypair,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { formatStroops } from "./amount.js";
import { parseSep11Asset } from "./asset.js";
import { badRequest, notFound, PortError, problemOf } from "./errors.js";
import { accountLinks, normaliseBaseUrl, page, withPaymentLinks } from "./hal.js";
import type { HorizonAccount, HorizonBalance } from "./horizon.js";
import { fetchPaymentPage, rpcCursorAfter, type PaymentPage } from "./paging.js";
import { parsePageQuery, rejectUnsupportedPaymentParams, type PageQuery } from "./query.js";
import type { LedgerEntryResult, RpcBackend } from "./rpc.js";
import { createPaymentStream, formatPaymentFrame } from "./sse.js";
import { parseToid } from "./toid.js";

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
}

const INVALID_ACCOUNT_ID = "Account ID must start with `G` and contain 56 alphanum characters";

/** A client with the shape of the Horizon client, backed by Stellar RPC. */
export class PortClient {
  readonly backend: RpcBackend;
  readonly options: PortOptions;

  constructor(backend: RpcBackend, options: PortOptions = {}) {
    this.backend = backend;
    this.options = options;
  }

  /** The account endpoints. */
  accounts() {
    return {
      /** The account with the given id. */
      accountId: async (id: string): Promise<HorizonAccount> => {
        if (!StrKey.isValidEd25519PublicKey(id)) {
          throw badRequest("account_id", INVALID_ACCOUNT_ID);
        }
        const assets = trustlineAssets(this.options.trustlineAssets ?? []);
        const accountId = Keypair.fromPublicKey(id).xdrPublicKey();
        const accountKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
        const trustlineKeys = assets.map((asset) =>
          xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: asset.toTrustLineXDRObject() })),
        );
        // One request, so every entry comes from the same ledger (ADR-002 §3).
        const result = await this.backend.getLedgerEntries(accountKey, ...trustlineKeys);
        const byKey = new Map(result.entries.map((e) => [e.key.toXDR("base64"), e]));

        const account = byKey.get(accountKey.toXDR("base64"));
        if (!account || account.val.type !== "account") {
          throw notFound();
        }
        const trustlines: Array<{ asset: Asset; entry: LedgerEntryResult }> = [];
        assets.forEach((asset, i) => {
          const entry = byKey.get((trustlineKeys[i] as xdr.LedgerKey).toXDR("base64"));
          if (entry && entry.val.type === "trustline") {
            trustlines.push({ asset, entry });
          }
        });

        const horizon = accountFromEntry(id, account.val.account, trustlines, {
          asOfLedger: result.latestLedger,
          lastModifiedLedger: account.lastModifiedLedgerSeq ?? 0,
        });
        if (horizon.port_completeness.balances === "incomplete" && this.options.incompleteAccounts === "error") {
          throw new PortError(501, "Incomplete Account Data");
        }
        return horizon;
      },
    };
  }

  /** The transaction endpoints. */
  transactions() {
    return {
      /** The transaction with the given hash. */
      transaction: async (hash: string): Promise<unknown> => {
        const transaction = await this.backend.getTransaction(hash);
        if (!transaction || transaction.status === "NOT_FOUND") {
          throw notFound();
        }
        return transaction;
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

/** Trustline flags (stellar-core `TrustLineFlags`). */
const TRUSTLINE_AUTHORIZED = 1;
const TRUSTLINE_AUTHORIZED_TO_MAINTAIN_LIABILITIES = 2;
const TRUSTLINE_CLAWBACK_ENABLED = 4;

/** Parse the configured trustline assets; a bad entry is a configuration error. */
function trustlineAssets(list: readonly string[]): Asset[] {
  return list.map((text) => {
    const parsed = parseSep11Asset(text);
    if (!parsed || parsed.asset_type === "native") {
      throw new Error("trustlineAssets: not an issued SEP-11 asset: " + text);
    }
    return new Asset(parsed.asset_code as string, parsed.asset_issuer as string);
  });
}

function liabilitiesOf(ext: { type: string; v1?: { liabilities: { buying: bigint; selling: bigint } } }) {
  const l = ext.type === "v1" && ext.v1 ? ext.v1.liabilities : { buying: 0n, selling: 0n };
  return { buying_liabilities: formatStroops(BigInt(l.buying)), selling_liabilities: formatStroops(BigInt(l.selling)) };
}

/**
 * Build the account object Horizon returns from an account entry and the
 * trustlines that were found for it.
 *
 * RPC cannot enumerate trustlines. The balance list is reported `complete`
 * only when the subentry count is fully explained by the signers and the
 * trustlines that were found; otherwise it is `incomplete` (ADR-002 §4).
 */
export function accountFromEntry(
  id: string,
  entry: xdr.AccountEntry,
  trustlines: ReadonlyArray<{ asset: Asset; entry: LedgerEntryResult }>,
  snapshot: { asOfLedger: number; lastModifiedLedger: number },
): HorizonAccount {
  const balances: HorizonBalance[] = [];
  let trustlineSubentries = 0;
  for (const { asset, entry: result } of trustlines) {
    if (result.val.type !== "trustline") continue;
    const tl = result.val.trustLine;
    trustlineSubentries += 1;
    balances.push({
      balance: formatStroops(BigInt(tl.balance)),
      limit: formatStroops(BigInt(tl.limit)),
      ...liabilitiesOf(tl.ext as never),
      last_modified_ledger: result.lastModifiedLedgerSeq ?? 0,
      is_authorized: (tl.flags & TRUSTLINE_AUTHORIZED) !== 0,
      is_authorized_to_maintain_liabilities: (tl.flags & TRUSTLINE_AUTHORIZED_TO_MAINTAIN_LIABILITIES) !== 0,
      is_clawback_enabled: (tl.flags & TRUSTLINE_CLAWBACK_ENABLED) !== 0,
      asset_type: asset.getAssetType(),
      asset_code: asset.getCode(),
      asset_issuer: asset.getIssuer(),
    });
  }
  // Horizon lists the native balance last.
  balances.push({
    balance: formatStroops(BigInt(entry.balance)),
    ...liabilitiesOf(entry.ext as never),
    asset_type: "native",
  });

  const signers: Array<{ key: string; weight: number; type: string }> = [];
  for (const signer of entry.signers) {
    const key = signer.key;
    const isEd25519 = key.type === "signerKeyTypeEd25519";
    signers.push({
      key: isEd25519 ? StrKey.encodeEd25519PublicKey(key.ed25519.toBytes()) : key.toXdr("base64"),
      weight: signer.weight,
      type: isEd25519 ? "ed25519_public_key" : "signer_key",
    });
  }

  const subentries = Number(entry.numSubEntries);
  const complete = subentries === entry.signers.length + trustlineSubentries;

  return {
    id,
    account_id: id,
    sequence: BigInt(entry.seqNum).toString(),
    balances,
    data: {},
    subentry_count: subentries,
    last_modified_ledger: snapshot.lastModifiedLedger,
    last_modified_time: "",
    num_signatures: signers.length,
    signers,
    flags: {
      auth_required: (entry.flags & AuthRequiredFlag) !== 0,
      auth_revocable: (entry.flags & AuthRevocableFlag) !== 0,
      auth_immutable: (entry.flags & AuthImmutableFlag) !== 0,
      auth_clawback_enabled: (entry.flags & AuthClawbackEnabledFlag) !== 0,
    },
    port_completeness: {
      balances: complete ? "complete" : "incomplete",
      as_of_ledger: snapshot.asOfLedger,
    },
  };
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
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    handle(client, options, base, request, response).catch((error: unknown) => {
      const problem = problemOf(error);
      if (response.headersSent) {
        response.end();
        return;
      }
      writeJson(response, problem.status, problem, PROBLEM_JSON);
    });
  });
}

const HAL_JSON = "application/hal+json; charset=utf-8";
const PROBLEM_JSON = "application/problem+json; charset=utf-8";

async function handle(
  client: PortClient,
  options: PortOptions,
  base: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://placeholder.invalid");
  const path = url.pathname;

  if (path === "/") {
    const health = await client.backend.getHealth();
    writeJson(response, 200, {
      horizon_version: "port-0.1.0",
      network_passphrase: options.networkPassphrase ?? "",
      current_protocol_version: 30,
      core_latest_ledger: health.latestLedger,
      history_latest_ledger: health.latestLedger,
      history_elder_ledger: health.oldestLedger,
      core_elder_ledger: health.oldestLedger,
    });
    return;
  }

  const accountPayments = /^\/accounts\/([^/]+)\/payments$/.exec(path);
  if (path === "/payments" || accountPayments) {
    const account = accountPayments ? decodeURIComponent(accountPayments[1] as string) : undefined;
    const query = parsePageQuery(url.searchParams);
    rejectUnsupportedPaymentParams(url.searchParams);
    if (wantsEventStream(request)) {
      await streamPayments(client, options, request, response, query, account);
      return;
    }
    const result = await client.payments().page(query, account);
    const records = result.records.map((payment) => withPaymentLinks(base, payment));
    writeJson(response, 200, page(base, path, query, records, result.cursors));
    return;
  }

  const accountMatch = /^\/accounts\/([^/]+)$/.exec(path);
  if (accountMatch) {
    const id = decodeURIComponent(accountMatch[1] as string);
    const account = await client.accounts().accountId(id);
    writeJson(response, 200, { _links: accountLinks(base, id), ...account });
    return;
  }

  const transactionMatch = /^\/transactions\/([^/]+)$/.exec(path);
  if (transactionMatch) {
    const transaction = await client.transactions().transaction(transactionMatch[1] as string);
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
  request: IncomingMessage,
  response: ServerResponse,
  query: PageQuery,
  account: string | undefined,
): Promise<void> {
  if (account !== undefined && !StrKey.isValidEd25519PublicKey(account)) {
    throw badRequest("account_id", INVALID_ACCOUNT_ID);
  }
  const health = await client.backend.getHealth();
  const start =
    query.cursor === "" || query.cursor === "now"
      ? { startLedger: health.latestLedger }
      : { cursor: rpcCursorAfter(parseToid(query.cursor)) };
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  // Send the headers now: with no payment yet the client would otherwise wait
  // for the first frame to learn the stream is open.
  response.flushHeaders();
  const stream = createPaymentStream(client.backend, {
    ...start,
    ...(account !== undefined ? { accounts: [account] } : {}),
    ...(options.networkPassphrase ? { networkPassphrase: options.networkPassphrase } : {}),
  });
  // The response, not the request, reports a client that went away.
  response.on("close", () => stream.close());
  for await (const payment of stream) {
    response.write(formatPaymentFrame(payment));
  }
  response.end();
}

function writeJson(response: ServerResponse, status: number, body: unknown, contentType = HAL_JSON): void {
  response.writeHead(status, { "content-type": contentType });
  response.end(JSON.stringify(body));
}
