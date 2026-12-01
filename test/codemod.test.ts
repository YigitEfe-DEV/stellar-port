import { describe, expect, it } from "vitest";
import { migrateSource } from "../src/codemod/index.js";

describe("migrateSource", () => {
  it("rewrites the import", () => {
    const result = migrateSource('import { Horizon } from "@stellar/stellar-sdk";');
    expect(result.source).toContain("PortClient");
    expect(result.source).toContain("@stellar-forge/port");
    expect(result.source).not.toContain("Horizon");
  });

  it("rewrites the client type", () => {
    const result = migrateSource("const server: Horizon.Server = new Horizon.Server(url);");
    expect(result.source).toContain("PortClient");
    expect(result.source).not.toContain("Horizon.Server");
  });

  it("keeps the other names of the import", () => {
    const result = migrateSource('import { Horizon, Asset } from "@stellar/stellar-sdk";');
    expect(result.source).toContain("Asset");
    expect(result.source).toContain("PortClient");
  });

  it("reports the changes", () => {
    const result = migrateSource('import { Horizon } from "@stellar/stellar-sdk";\nnew Horizon.Server(url);');
    expect(result.changes.length).toBeGreaterThan(0);
    expect(result.changes.map((change) => change.kind)).toContain("import");
  });

  it("leaves a file that does not use Horizon alone", () => {
    const source = 'import { Asset } from "@stellar/stellar-sdk";\nconst x = 1;\n';
    const result = migrateSource(source);
    expect(result.source).toBe(source);
    expect(result.changes).toHaveLength(0);
  });
});
