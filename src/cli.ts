#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import { rpc } from "@stellar/stellar-sdk";
import { migrateSource } from "./codemod/index.js";
import { createPortServer, PortClient } from "./server.js";
import { sdkRpcBackend } from "./rpc.js";

const program = new Command();
program
  .name("sf-port")
  .description("a Horizon compatible bridge in front of Stellar RPC")
  .version("0.1.0");

program
  .command("serve")
  .description("serve the Horizon compatible API")
  .requiredOption("--rpc <url>", "the URL of the Stellar RPC node")
  .option("--port <number>", "the port to listen on", (value: string) => Number.parseInt(value, 10), 3000)
  .option("--host <host>", "the address to bind to", "127.0.0.1")
  .option("--network <passphrase>", "the network passphrase of the node")
  .action((options: { rpc: string; port: number; host: string; network?: string }) => {
    const server = new rpc.Server(options.rpc);
    const client = new PortClient(sdkRpcBackend(server), {
      ...(options.network ? { networkPassphrase: options.network } : {}),
    });
    const http = createPortServer(client, {
      ...(options.network ? { networkPassphrase: options.network } : {}),
    });
    http.listen(options.port, options.host, () => {
      process.stdout.write("the bridge listens on http://" + options.host + ":" + options.port + "\n");
    });
  });

program
  .command("codemod")
  .description("migrate a source file from the Horizon client to the bridge")
  .argument("<files...>", "the files to migrate")
  .option("--write", "write the result back to the file")
  .action((files: string[], options: { write?: boolean }) => {
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const result = migrateSource(source);
      if (options.write) {
        writeFileSync(file, result.source);
      } else {
        process.stdout.write(result.source);
      }
      process.stderr.write(file + ": " + result.changes.length + " changes\n");
    }
  });

program.parse();
