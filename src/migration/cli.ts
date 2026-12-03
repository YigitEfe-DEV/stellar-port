import { readFileSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import type { ParityReport, ScanReport } from "../contracts.js";
import { canonicalJson, systemClock, type Clock } from "./json.js";
import { buildParityReport, compareCase, exchangeOf, runSseParity } from "./parity/index.js";
import { assessReadiness } from "./readiness/index.js";
import { scanDirectory } from "./scan/index.js";
import { createShadowProxy } from "./shadow/index.js";

/** Where the commands write; injectable for tests. */
export interface MigrationIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly setExitCode: (code: number) => void;
}

const processIo: MigrationIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

/**
 * Registers the migration commands (parity, parity-sse, shadow, scan, readiness).
 * Owned by the migration workstream; the runtime CLI only calls this.
 *
 * Every command writes canonical JSON (sorted keys). `--generated-at` pins the
 * report time for reproducible output.
 */
export function registerMigrationCommands(program: Command, io: MigrationIo = processIo): void {
  const clockOf = (generatedAt?: string): Clock => {
    if (generatedAt === undefined) return systemClock;
    const fixed = new Date(generatedAt);
    if (Number.isNaN(fixed.getTime())) throw new Error("--generated-at must be an ISO-8601 time");
    return () => fixed;
  };
  const emit = (value: unknown, out?: string) => {
    const text = canonicalJson(value);
    if (out) writeFileSync(out, text);
    else io.stdout(text);
  };

  program
    .command("parity")
    .description("compare a reference (Horizon) response with a candidate (Port) response")
    .argument("<expected>", "reference JSON: a capture {request,status,body} or a bare body (status 200)")
    .argument("<actual>", "candidate JSON, same formats")
    .option("--request <path>", "request path, when the files are bare bodies")
    .option("--network <name>", "network name for the report", "testnet")
    .option("--out <file>", "write the report to a file instead of stdout")
    .option("--generated-at <iso>", "fixed report time")
    .action((expectedPath: string, actualPath: string, options: { request?: string; network: string; out?: string; generatedAt?: string }) => {
      const expected = exchangeOf(readJson(expectedPath));
      const actual = exchangeOf(readJson(actualPath));
      const request = options.request ?? expected.request ?? actual.request ?? "/";
      const result = compareCase({ request, expected: expected.exchange, actual: actual.exchange });
      const report = buildParityReport([result], {
        network: options.network,
        reference: expectedPath,
        candidate: actualPath,
        clock: clockOf(options.generatedAt),
      });
      emit(report, options.out);
      // 0 equivalent, 1 mismatched, 2 unknown (not comparable is not success).
      io.setExitCode(result.outcome === "equivalent" ? 0 : result.outcome === "mismatched" ? 1 : 2);
    });

  const integer = (name: string) => (value: string) => {
    if (!/^\d+$/.test(value)) throw new Error(name + " must be a non-negative integer");
    return Number.parseInt(value, 10);
  };

  program
    .command("parity-sse")
    .description("read the same SSE stream from a reference (Horizon) and a candidate (Port) and compare ids, order, gaps, duplicates and bodies; GET only")
    .requiredOption("--reference <url>", "reference base URL (Horizon)")
    .requiredOption("--candidate <url>", "candidate base URL (Port)")
    .requiredOption("--path <path>", "stream path, e.g. /payments or /accounts/<id>/payments")
    .option("--cursor <cursor>", "start cursor (paging token) for both streams")
    .option("--max-events <n>", "stop each stream after n events", integer("--max-events"), 50)
    .option("--timeout <ms>", "stop each stream after ms milliseconds", integer("--timeout"), 30_000)
    .option("--max-reconnects <n>", "reconnects (with Last-Event-ID) after an early close", integer("--max-reconnects"), 3)
    .option("--network <name>", "network name for the report", "testnet")
    .option("--out <file>", "write the report to a file instead of stdout")
    .option("--generated-at <iso>", "fixed report time")
    .action(
      async (options: {
        reference: string;
        candidate: string;
        path: string;
        cursor?: string;
        maxEvents: number;
        timeout: number;
        maxReconnects: number;
        network: string;
        out?: string;
        generatedAt?: string;
      }) => {
        if (!options.path.startsWith("/")) {
          io.stderr("--path must start with /\n");
          io.setExitCode(2);
          return;
        }
        const run = await runSseParity(
          {
            reference: options.reference,
            candidate: options.candidate,
            path: options.path,
            ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
            maxEvents: options.maxEvents,
            timeoutMs: options.timeout,
            maxReconnects: options.maxReconnects,
          },
          { network: options.network, clock: clockOf(options.generatedAt) },
        );
        emit(run.report, options.out);
        const side = (c: typeof run.reference) => ({ status: c.status ?? null, events: c.records.length, connections: c.connections, endedBy: c.endedBy, errors: c.errors });
        io.stderr(canonicalJson({ reference: side(run.reference), candidate: side(run.candidate) }));
        const t = run.report.totals;
        // 0 all equivalent, 1 any mismatch, 2 otherwise (unknown is not success).
        io.setExitCode(t.mismatched > 0 ? 1 : t.unknown > 0 || t.compared === 0 ? 2 : 0);
      },
    );

  program
    .command("shadow")
    .description("proxy to the primary (Horizon) and mirror GET/HEAD to Port for parity; never mirrors submissions")
    .requiredOption("--primary <url>", "the primary upstream that answers clients (Horizon)")
    .requiredOption("--port-url <url>", "the Port instance to compare against")
    .requiredOption("--listen <port>", "the port to listen on", (value: string) => Number.parseInt(value, 10))
    .option("--host <host>", "the address to bind to", "127.0.0.1")
    .option("--network <name>", "network name for the report", "testnet")
    .option("--report <file>", "write the parity report here on SIGINT/SIGTERM")
    .option("--queue-limit <n>", "comparisons waiting or running at most", (value: string) => Number.parseInt(value, 10))
    .option("--timeout <ms>", "Port request timeout", (value: string) => Number.parseInt(value, 10))
    .action(
      (options: { primary: string; portUrl: string; listen: number; host: string; network: string; report?: string; queueLimit?: number; timeout?: number }) => {
        const shadow = createShadowProxy({
          primary: options.primary,
          candidate: options.portUrl,
          ...(options.queueLimit !== undefined ? { queueLimit: options.queueLimit } : {}),
          ...(options.timeout !== undefined ? { candidateTimeoutMs: options.timeout } : {}),
          log: (line) => io.stderr(line + "\n"),
        });
        const stop = () => {
          shadow.server.close();
          void shadow.drain().then(() => {
            const report = shadow.report({ network: options.network });
            if (options.report) writeFileSync(options.report, canonicalJson(report));
            io.stderr(canonicalJson({ stats: shadow.stats, totals: report.totals }));
            process.exit(0);
          });
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        shadow.server.listen(options.listen, options.host, () => {
          io.stderr("shadow listens on http://" + options.host + ":" + options.listen + "\n");
        });
      },
    );

  program
    .command("scan")
    .description("find Horizon SDK usage in a source tree and map it to Port and RPC-native support")
    .argument("<dir>", "the source directory")
    .option("--out <file>", "write the report to a file instead of stdout")
    .option("--generated-at <iso>", "fixed report time")
    .action((dir: string, options: { out?: string; generatedAt?: string }) => {
      emit(scanDirectory(dir, { clock: clockOf(options.generatedAt) }), options.out);
    });

  program
    .command("readiness")
    .description("assess whether the application can drop Port and use Stellar RPC directly")
    .requiredOption("--scan <file>", "a ScanReport from the scan command")
    .option("--parity <file>", "a ParityReport (golden corpus or shadow run)")
    .option("--out <file>", "write the report to a file instead of stdout")
    .option("--generated-at <iso>", "fixed report time")
    .action((options: { scan: string; parity?: string; out?: string; generatedAt?: string }) => {
      const scan = expectSchema<ScanReport>(readJson(options.scan), "stellar-port/scan@1", options.scan);
      const parity = options.parity ? expectSchema<ParityReport>(readJson(options.parity), "stellar-port/parity@1", options.parity) : undefined;
      const report = assessReadiness({ scan, ...(parity ? { parity } : {}), clock: clockOf(options.generatedAt) });
      emit(report, options.out);
      // 0 ready, 1 blocked, 2 unknown.
      io.setExitCode(report.verdict === "ready" ? 0 : report.verdict === "blocked" ? 1 : 2);
    });
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function expectSchema<T>(value: unknown, schema: string, path: string): T {
  if (value === null || typeof value !== "object" || (value as { schema?: unknown }).schema !== schema) {
    throw new Error(path + ": expected a " + schema + " document");
  }
  return value as T;
}
