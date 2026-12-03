#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import { rpc } from "@stellar/stellar-sdk";
import { migrateSource } from "./codemod/index.js";
import { horizonKeyProvider } from "./accounts/horizon-provider.js";
import { ledgerMetaIndex } from "./accounts/meta-index.js";
import type { AccountDataProvider } from "./accounts/provider.js";
import { createPortServer, PortClient } from "./server.js";
import { sdkRpcBackend } from "./rpc.js";
import { createLogger, createPrometheusMetrics, parseLogLevel, type Logger } from "./observability/index.js";
import { sseStreamsOf } from "./sse.js";
import { exitOnSignals } from "./shutdown.js";
import { startupNetworkCheck } from "./capabilities.js";
import { registerMigrationCommands } from "./migration/cli.js";

const program = new Command();
program
  .name("stellar-port")
  .description("a Horizon compatible bridge in front of Stellar RPC")
  .version("0.1.0");

program
  .command("serve")
  .description("serve the Horizon compatible API")
  .requiredOption("--rpc <url>", "the URL of the Stellar RPC node")
  .option("--port <number>", "the port to listen on", (value: string) => Number.parseInt(value, 10), 3000)
  .option("--host <host>", "the address to bind to", "127.0.0.1")
  .option("--network <passphrase>", "the network passphrase of the node; Port refuses to start if the node serves another")
  .option("--rpc-timeout <ms>", "timeout of one RPC call, in milliseconds (0: none)", (value: string) => Number.parseInt(value, 10), 10_000)
  .option("--rpc-retries <n>", "extra attempts for a read call that timed out or found the node unavailable", (value: string) => Number.parseInt(value, 10), 2)
  .option("--no-metrics", "do not collect metrics or serve GET /metrics")
  .option("--sse-heartbeat <s>", "seconds between two keepalive comments on an event stream (0: none)", parseNumber, 15)
  .option("--max-streams <n>", "event streams open at once in this process; more answer 503 (0: no limit)", parseNumber, 1000)
  .option("--log-level <level>", "lowest level of the JSON log lines on stderr: debug, info, warn or error", "info")
  .option("--shutdown-timeout <s>", "on SIGTERM/SIGINT, seconds to wait for in-flight requests before closing them", parseNumber, 10)
  .option(
    "--trustline-asset <CODE:ISSUER...>",
    "an asset whose trustline is looked up for every account (RPC cannot list trustlines)",
  )
  .option("--public-url <url>", "the public URL clients reach the bridge at, used in HAL links")
  .option("--incomplete-accounts <mode>", "mark or error, when an account has unexplained subentries", "mark")
  .option(
    "--account-keys-horizon <url>",
    "list account subentry keys from this Horizon (temporary migration source; values still come from RPC)",
  )
  .option("--account-keys-meta-index", "index account subentry keys from ledger metadata in the background")
  .option(
    "--meta-index-start <ledger>",
    "first ledger the metadata index ingests (default: oldest ledger RPC retains)",
    (value: string) => Number.parseInt(value, 10),
  )
  .action(
    (options: {
      rpc: string;
      port: number;
      host: string;
      network?: string;
      trustlineAsset?: string[];
      incompleteAccounts: string;
      publicUrl?: string;
      accountKeysHorizon?: string;
      accountKeysMetaIndex?: boolean;
      metaIndexStart?: number;
      rpcTimeout: number;
      rpcRetries: number;
      metrics: boolean;
      sseHeartbeat: number;
      maxStreams: number;
      shutdownTimeout: number;
      logLevel: string;
    }) => {
      const level = parseLogLevel(options.logLevel, "debug");
      if (level !== options.logLevel.toLowerCase()) throw new Error("--log-level must be debug, info, warn or error");
      const logger = createLogger({ level, base: { service: "stellar-port" } });
      if (options.incompleteAccounts !== "mark" && options.incompleteAccounts !== "error") {
        throw new Error("--incomplete-accounts must be mark or error");
      }
      if (!Number.isInteger(options.rpcTimeout) || options.rpcTimeout < 0) throw new Error("--rpc-timeout must be a whole number of milliseconds");
      if (!Number.isFinite(options.sseHeartbeat) || options.sseHeartbeat < 0) throw new Error("--sse-heartbeat must be a number of seconds >= 0");
      if (!Number.isFinite(options.shutdownTimeout) || options.shutdownTimeout < 0) throw new Error("--shutdown-timeout must be a number of seconds >= 0");
      if (!Number.isInteger(options.maxStreams) || options.maxStreams < 0) throw new Error("--max-streams must be a whole number >= 0");
      if (!Number.isInteger(options.rpcRetries) || options.rpcRetries < 0 || options.rpcRetries > 10) throw new Error("--rpc-retries must be 0..10");
      // The SDK timeout bounds the socket; callUpstream's timeout bounds the wait (same value).
      const backend = sdkRpcBackend(
        new rpc.Server(options.rpc, { allowHttp: options.rpc.startsWith("http://"), timeout: options.rpcTimeout }),
        { timeoutMs: options.rpcTimeout, retries: options.rpcRetries },
      );
      const providers: AccountDataProvider[] = [];
      let index: ReturnType<typeof ledgerMetaIndex> | undefined;
      if (options.accountKeysHorizon) {
        if (!options.network) throw new Error("--account-keys-horizon needs --network");
        providers.push(horizonKeyProvider({ baseUrl: options.accountKeysHorizon, networkPassphrase: options.network }));
      }
      if (options.accountKeysMetaIndex) {
        index = ledgerMetaIndex(backend, {
          ...(options.metaIndexStart !== undefined ? { startLedger: options.metaIndexStart } : {}),
          ...(options.network ? { networkPassphrase: options.network } : {}),
        });
        providers.push(index);
      }
      const client = new PortClient(backend, {
        ...(options.network ? { networkPassphrase: options.network } : {}),
        trustlineAssets: options.trustlineAsset ?? [],
        accountDataProviders: providers,
        incompleteAccounts: options.incompleteAccounts,
        ...(options.metrics
          ? {
              metrics: createPrometheusMetrics({
                gauges: [{ name: "sse_open_streams", help: "Event streams open right now.", read: () => sseStreamsOf(http)?.size ?? 0 }],
              }),
            }
          : {}),
      });
      const http = createPortServer(client, {
        sse: { heartbeatMs: Math.round(options.sseHeartbeat * 1000), maxStreams: options.maxStreams },
        ...(options.network ? { networkPassphrase: options.network } : {}),
        logger,
        publicBaseUrl: options.publicUrl ?? "http://" + options.host + ":" + options.port,
      });
      // Refuse to serve another network than the configured one (roadmap week 02).
      return client.capabilities().then(({ manifest }) => {
        const verdict = startupNetworkCheck(manifest, options.network);
        if (verdict.message) {
          if (verdict.refuse) logger.error("refusing to start: " + verdict.message);
          else logger.warn(verdict.message);
        }
        if (verdict.refuse) {
          process.exitCode = 1;
          return;
        }
        if (index) runIngestLoop(index, logger);
        http.listen(options.port, options.host, () => {
          // Kept on stdout, unchanged, for scripts that wait for it.
          process.stdout.write("the bridge listens on http://" + options.host + ":" + options.port + "\n");
          logger.info("listening", {
            host: options.host,
            port: options.port,
            rpc_host: rpcHost(options.rpc),
            network: options.network ?? null,
            metrics: options.metrics,
            sse_heartbeat_s: options.sseHeartbeat,
            max_streams: options.maxStreams,
            shutdown_timeout_s: options.shutdownTimeout,
          });
        });
        exitOnSignals(http, { timeoutMs: Math.round(options.shutdownTimeout * 1000), logger });
      });
    },
  );

/** The host of the RPC URL only: a path or query may carry a provider API key. */
function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

/** A numeric option; validation happens in the action. */
function parseNumber(value: string): number {
  return value.trim() === "" ? Number.NaN : Number(value);
}

/** Keep the metadata index caught up: ingest until current, then poll every ledger close. */
function runIngestLoop(index: { ingestNext(): Promise<number> }, logger: Logger): void {
  const tick = async () => {
    let applied = 0;
    try {
      applied = await index.ingestNext();
    } catch (error) {
      logger.error("meta index ingest failed", { error: error instanceof Error ? error.message : String(error) });
    }
    setTimeout(tick, applied > 0 ? 0 : 5000).unref();
  };
  void tick();
}

program
  .command("codemod")
  .description("migrate a source file from the Horizon client to the bridge")
  .argument("<files...>", "the files to migrate")
  .option("--write", "write the result back to the file")
  .option("--target <target>", "port: rewrite to the Port client; rpc: rewrite the simplest cases to rpc.Server", "port")
  .action((files: string[], options: { write?: boolean; target: string }) => {
    if (options.target !== "port" && options.target !== "rpc") {
      throw new Error("--target must be port or rpc");
    }
    const target = options.target;
    // `migrateSource(source, { target })` is Person 2's signature on main
    // (CodemodOptions). Typed locally so this branch compiles before the merge.
    const migrate = migrateSource as (source: string, options?: { readonly target?: "port" | "rpc" }) => ReturnType<typeof migrateSource>;
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const result = migrate(source, { target });
      if (options.write) {
        writeFileSync(file, result.source);
      } else {
        process.stdout.write(result.source);
      }
      process.stderr.write(file + ": " + result.changes.length + " changes\n");
    }
  });

registerMigrationCommands(program);

program.parse();
