// Types for serve-dashboard.mjs, used by the vitest suite only.
import type { Server } from "node:http";
export declare function isInside(parent: string, child: string): boolean;
export declare function resolveStatic(root: string, pathname: string): Promise<string | null>;
export declare function createDashboardServer(options: {
  root: string;
  dataDir?: string;
  portUrl?: string;
  fetchImpl?: typeof fetch;
}): Server;
