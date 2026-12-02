import type { Command } from "commander";

/**
 * Registers the migration commands (shadow, parity, scan, readiness).
 * Owned by the migration workstream; the runtime CLI only calls this.
 */
export function registerMigrationCommands(program: Command): void {
  void program;
}
