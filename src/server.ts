import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  AuthClawbackEnabledFlag,
  AuthImmutableFlag,
  AuthRequiredFlag,
  AuthRevocableFlag,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { paymentsFromEvents, type HorizonAccount, type HorizonPayment } from "./horizon.js";
import type { RpcBackend, RpcEvent } from "./rpc.js";
import { createPaymentStream, formatPaymentFrame } from "./sse.js";

/** The options of the bridge. */
export interface PortOptions {
  /** The network the bridge talks to. */
  readonly networkPassphrase?: string;
}

/** An error with the status code the bridge answers with. */
export class PortError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PortError";
  }
}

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
        const entry = await this.backend.getAccountEntry(id);
        if (!entry) {
          throw new PortError(404, "Resource Missing");
        }
        return accountFromEntry(id, entry, 0, "");
      },
    };
  }

  /** The transaction endpoints. */
  transactions() {
    return {
      /** The transaction with the given hash. */
      transaction: async (hash: string): Promise<unknown> => {
        const transaction = await this.backend.getTransaction(hash);
        if (!transaction) {
          throw new PortError(404, "Resource Missing");
        }
        return transaction;
      },
    };
  }

  /** The payment endpoints. */
  payments() {
    return {
      /** The payments of the recent ledgers. */
      all: async (): Promise<HorizonPayment[]> => {
        const page = await this.backend.getEvents({ filters: [{ type: "system" }], limit: 200 });
        const events = await this.backend.getEvents({
          filters: [{ type: "system" }],
          startLedger: Math.max(1, page.oldestLedger),
          endLedger: page.latestLedger,
          limit: 200,
        });
        return paymentsFromEvents(events.events as ReadonlyArray<RpcEvent>);
      },
    };
  }
}

/** Build the account object Horizon returns from an account entry. */
export function accountFromEntry(
  id: string,
  entry: xdr.AccountEntry,
  latestLedger: number,
  latestLedgerCloseTimestamp: string,
): HorizonAccount {
  const balances: HorizonAccount["balances"] = [
    {
      asset_type: "native",
      balance: BigInt(entry.balance).toString(),
      buying_liabilities: "0",
      selling_liabilities: "0",
    },
  ];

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

  return {
    id,
    account_id: id,
    sequence: BigInt(entry.seqNum).toString(),
    balances,
    data: {},
    subentry_count: Number(entry.numSubEntries),
    last_modified_ledger: latestLedger,
    last_modified_time: latestLedgerCloseTimestamp,
    num_signatures: signers.length,
    signers,
    flags: {
      auth_required: (entry.flags & AuthRequiredFlag) !== 0,
      auth_revocable: (entry.flags & AuthRevocableFlag) !== 0,
      auth_immutable: (entry.flags & AuthImmutableFlag) !== 0,
      auth_clawback_enabled: (entry.flags & AuthClawbackEnabledFlag) !== 0,
    },
  };
}

/**
 * Build the HTTP server that speaks the Horizon protocol on top of Stellar RPC.
 */
export function createPortServer(client: PortClient, options: PortOptions = {}): Server {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    handle(client, options, request, response).catch((error: unknown) => {
      const status = error instanceof PortError ? error.status : 500;
      writeJson(response, status, {
        type: "https://stellar.org/horizon-errors/" + (status === 404 ? "not_found" : "internal_server_error"),
        title: error instanceof Error ? error.message : "Internal Server Error",
        status,
      });
    });
  });
}

async function handle(
  client: PortClient,
  options: PortOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (path === "/") {
    const page = await client.backend.getEvents({ filters: [], limit: 1 });
    writeJson(response, 200, {
      horizon_version: "port-0.1.0",
      network_passphrase: options.networkPassphrase ?? "",
      current_protocol_version: 30,
      core_latest_ledger: page.latestLedger,
      history_latest_ledger: page.latestLedger,
      history_elder_ledger: page.oldestLedger,
      core_elder_ledger: page.oldestLedger,
    });
    return;
  }

  if (path === "/payments") {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const stream = createPaymentStream(client.backend, { startLedger: 0 });
    for await (const payment of stream) {
      response.write(formatPaymentFrame(payment));
    }
    return;
  }

  const accountMatch = /^\/accounts\/([^/]+)$/.exec(path);
  if (accountMatch) {
    const account = await client.accounts().accountId(decodeURIComponent(accountMatch[1] as string));
    writeJson(response, 200, account);
    return;
  }

  const paymentsMatch = /^\/accounts\/([^/]+)\/payments$/.exec(path);
  if (paymentsMatch) {
    const accountId = decodeURIComponent(paymentsMatch[1] as string);
    const payments = await client.payments().all();
    writeJson(
      response,
      200,
      payments.filter((payment) => payment.from === accountId || payment.to === accountId),
    );
    return;
  }

  const transactionMatch = /^\/transactions\/([^/]+)$/.exec(path);
  if (transactionMatch) {
    const transaction = await client.transactions().transaction(transactionMatch[1] as string);
    writeJson(response, 200, transaction);
    return;
  }

  throw new PortError(404, "Resource Missing");
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
