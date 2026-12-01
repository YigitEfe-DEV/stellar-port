/**
 * The codemod that moves a Horizon client over to the bridge.
 *
 * The transformation is textual on purpose. A project that uses the Horizon
 * client in a handful of places should be able to see exactly what changed, and
 * the result should be easy to review.
 */

/** One change the codemod made. */
export interface CodemodChange {
  /** What the codemod did. */
  readonly kind: "import" | "client" | "namespace";
  readonly before: string;
  readonly after: string;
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
export function migrateSource(source: string): CodemodResult {
  const changes: CodemodChange[] = [];
  let output = source;

  output = output.replace(HORIZON_IMPORT, (match, before: string, after: string) => {
    changes.push({
      kind: "import",
      before: match.trim(),
      after: "import { PortClient } from " + String.fromCharCode(34) + "@stellar-forge/port" + String.fromCharCode(34) + ";",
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
      "@stellar-forge/port" +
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
