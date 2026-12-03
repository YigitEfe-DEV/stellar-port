/**
 * The codemod that moves a Horizon client over to the bridge.
 *
 * The transformation is textual on purpose. A project that uses the Horizon
 * client in a handful of places should be able to see exactly what changed, and
 * the result should be easy to review.
 */

import { scanSource } from "../migration/scan/index.js";

/** One change the codemod made. */
export interface CodemodChange {
  /**
   * What the codemod did. `manual` is not a rewrite: a call site the codemod
   * left unchanged because it needs review (RPC target only).
   */
  readonly kind: "import" | "client" | "namespace" | "call" | "url" | "manual";
  readonly before: string;
  readonly after: string;
  /** 1-based line in the migrated source (`manual` entries). */
  readonly line?: number;
  /** What a reviewer must check. */
  readonly note?: string;
}

/**
 * `port` (default): Horizon client to the bridge client. `rpc`: Horizon client
 * to the SDK's `rpc.Server`, for the simplest cases only.
 */
export interface CodemodOptions {
  readonly target?: "port" | "rpc";
}

/** The result of running the codemod. */
export interface CodemodResult {
  /** The migrated source. */
  readonly source: string;
  /** The changes that were made. */
  readonly changes: readonly CodemodChange[];
}

const HORIZON_IMPORT = /import\s*\{([^}]*)\bHorizon\b([^}]*)\}\s*from\s*["']@stellar\/stellar-sdk["'];?/g;

/**
 * Migrate a source file from the Horizon client to the bridge.
 *
 * The import of the Horizon namespace becomes an import of the bridge client,
 * and every reference to the Horizon client becomes a reference to the bridge
 * client.
 */
export function migrateSource(source: string, options: CodemodOptions = {}): CodemodResult {
  if (options.target === "rpc") return migrateToRpc(source);
  const changes: CodemodChange[] = [];
  let output = source;

  output = output.replace(HORIZON_IMPORT, (match, before: string, after: string) => {
    changes.push({
      kind: "import",
      before: match.trim(),
      after: "import { PortClient } from " + String.fromCharCode(34) + "stellar-port" + String.fromCharCode(34) + ";",
    });
    const rest = (before + after).replace(/\bHorizon\b/, "").replace(/,\s*,/g, ",").trim();
    const names = rest
      .split(",")
      .map((name: string) => name.trim())
      .filter((name: string) => name.length > 0);
    const importNames = ["PortClient", ...names];
    return (
      "import { " +
      importNames.join(", ") +
      " } from " +
      String.fromCharCode(34) +
      "stellar-port" +
      String.fromCharCode(34) +
      ";"
    );
  });

  const beforeClient = output;
  output = output.replace(/\bHorizon\.Server\b/g, "PortClient");
  if (output !== beforeClient) {
    changes.push({ kind: "client", before: "Horizon.Server", after: "PortClient" });
  }

  const beforeNamespace = output;
  output = output.replace(/\bHorizon\.(?!Server)/g, "Port.");
  if (output !== beforeNamespace) {
    changes.push({ kind: "namespace", before: "Horizon.", after: "Port." });
  }

  return { source: output, changes };
}

const QUOTE = String.fromCharCode(34);
const TESTNET_HORIZON = /(["'`])https:\/\/horizon-testnet\.stellar\.org\/?\1/;

/**
 * RPC-native target. Rewrites only what has a same-shape RPC equivalent:
 *
 * - `Horizon.Server` (type and constructor) becomes `rpc.Server`; the import
 *   gains `rpc` and loses `Horizon` when nothing else uses it.
 * - The testnet Horizon URL literal passed to `new rpc.Server(` becomes the
 *   SDF testnet RPC URL. Any other URL is reported: rpc.Server needs an RPC
 *   endpoint (mainnet has no SDF RPC; pick a provider).
 * - `.loadAccount(` becomes `.getAccount(` (it returns an `Account` with id
 *   and sequence only: no balances, signers or flags).
 *
 * Everything else the dependency scanner finds (`.payments()`, `.stream(`,
 * `.submitTransaction(`, ...) is left unchanged and reported as `manual` with
 * the RPC-native replacement, because its semantics differ (polling instead of
 * streams, `sendTransaction` statuses, event shapes).
 */
function migrateToRpc(source: string): CodemodResult {
  const changes: CodemodChange[] = [];
  let output = source;

  const beforeClient = output;
  output = output.replace(/\bHorizon\s*\.\s*Server\b/g, "rpc.Server");
  if (output !== beforeClient) changes.push({ kind: "client", before: "Horizon.Server", after: "rpc.Server" });

  output = output.replace(/new\s+rpc\.Server\s*\(\s*([^,)]*)/g, (match: string, arg: string, offset: number, whole: string) => {
    const literal = TESTNET_HORIZON.exec(arg);
    if (literal) {
      const q = literal[1] as string;
      const replaced = q + "https://soroban-testnet.stellar.org" + q;
      changes.push({ kind: "url", before: literal[0], after: replaced });
      return match.replace(literal[0], replaced);
    }
    changes.push({
      kind: "manual",
      before: "new rpc.Server(" + arg.trim() + ")",
      after: "new rpc.Server(<Stellar RPC URL>)",
      line: lineAt(whole, offset),
      note: "rpc.Server needs a Stellar RPC endpoint, not a Horizon URL",
    });
    return match;
  });

  const beforeCalls = output;
  output = output.replace(/\.loadAccount(\s*)\(/g, ".getAccount$1(");
  if (output !== beforeCalls) {
    changes.push({
      kind: "call",
      before: ".loadAccount(",
      after: ".getAccount(",
      note: "returns an Account (id and sequence) for building transactions; balances, signers and flags need getLedgerEntries",
    });
  }

  output = output.replace(HORIZON_IMPORT, (match: string, before: string, after: string) => {
    const names = (before + "Horizon" + after)
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const withoutImport = output.replace(match, "");
    const horizonStillUsed = /\bHorizon\b/.test(withoutImport);
    const next = names.filter((name) => horizonStillUsed || name !== "Horizon");
    if (!next.includes("rpc")) next.splice(horizonStillUsed ? names.indexOf("Horizon") + 1 : names.indexOf("Horizon"), 0, "rpc");
    const replaced = "import { " + next.join(", ") + " } from " + QUOTE + "@stellar/stellar-sdk" + QUOTE + ";";
    if (replaced !== match.trim()) changes.push({ kind: "import", before: match.trim(), after: replaced });
    return replaced;
  });

  // Scanner findings come sorted by line, so manual entries are deterministic.
  for (const finding of scanSource("source", output)) {
    const url = finding.usage === "fetch(horizon)";
    changes.push({
      kind: "manual",
      before: url ? "Horizon URL" + (finding.endpoint ? " " + finding.endpoint : "") : finding.usage,
      after: finding.rpcNative ?? "no RPC-native replacement",
      line: finding.line,
      note: url ? "direct Horizon HTTP call left unchanged" : "left unchanged: semantics differ from Horizon",
    });
  }
  return { source: output, changes };
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}
