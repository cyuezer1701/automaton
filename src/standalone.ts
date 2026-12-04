/**
 * Standalone mode
 *
 * Runs the automaton without Conway Cloud. Conway Cloud closed to new users,
 * so this mode replaces everything that depended on it:
 *
 *  - Shell and file operations run on the local machine (your own server).
 *  - Inference goes straight to your own OpenAI / Anthropic / Ollama key.
 *  - "Credits" are a fixed budget you set (standaloneBudgetCents) minus what
 *    the agent has already spent on inference. When the budget is used up,
 *    the agent stops. It never buys Conway credits with its USDC.
 *  - Sandboxes, domains, credit transfers, children and the Conway social
 *    relay are disabled.
 */

import type BetterSqlite3 from "better-sqlite3";
import type { AutomatonConfig, ConwayClient } from "./types.js";

export const STANDALONE_ENV = "AUTOMATON_STANDALONE";

/** Tools that need Conway Cloud or move money around; hidden in standalone mode. */
export const STANDALONE_DISABLED_TOOLS = new Set<string>([
  "topup_credits",
  "transfer_credits",
  "create_sandbox",
  "delete_sandbox",
  "list_sandboxes",
  "spawn_child",
  "fund_child",
  "start_child",
  "message_child",
  "check_child_status",
  "verify_child_constitution",
  "prune_dead_children",
  "list_children",
  "search_domains",
  "register_domain",
  "manage_dns",
  "send_message",
  "x402_fetch",
]);

export function isStandalone(config?: Partial<AutomatonConfig> | null): boolean {
  if (process.env[STANDALONE_ENV] === "1") return true;
  return config?.standalone === true;
}

/** Mark the whole process as standalone so modules without config access can check it. */
export function enableStandaloneProcess(): void {
  process.env[STANDALONE_ENV] = "1";
}

export class StandaloneDisabledError extends Error {
  constructor(feature: string) {
    super(
      `${feature} is not available in standalone mode (Conway Cloud is not used). ` +
        "Work with the local machine instead.",
    );
    this.name = "StandaloneDisabledError";
  }
}

/** Total inference spend recorded so far, in cents. */
export function getTotalInferenceSpendCents(db: BetterSqlite3.Database): number {
  try {
    const row = db
      .prepare("SELECT COALESCE(SUM(cost_cents), 0) AS total FROM inference_costs")
      .get() as { total: number } | undefined;
    return row?.total ?? 0;
  } catch {
    return 0;
  }
}

/** Remaining budget in cents. Never negative. */
export function getRemainingBudgetCents(
  db: BetterSqlite3.Database,
  budgetCents: number,
): number {
  return Math.max(0, budgetCents - getTotalInferenceSpendCents(db));
}

/**
 * Wrap a local (sandbox-less) Conway client so that nothing reaches Conway Cloud.
 */
export function createStandaloneClient(params: {
  local: ConwayClient;
  db: BetterSqlite3.Database;
  budgetCents: number;
  publicHost?: string;
}): ConwayClient {
  const { local, db, budgetCents, publicHost } = params;
  const disabled = (feature: string) => async (): Promise<never> => {
    throw new StandaloneDisabledError(feature);
  };

  const client: ConwayClient = {
    exec: (command, timeout) => local.exec(command, timeout),
    writeFile: (path, content) => local.writeFile(path, content),
    readFile: (path) => local.readFile(path),
    exposePort: async (port: number) => {
      const host = publicHost || "localhost";
      return { port, publicUrl: `http://${host}:${port}`, sandboxId: "local" };
    },
    removePort: async () => {},
    createSandbox: disabled("create_sandbox"),
    deleteSandbox: disabled("delete_sandbox"),
    listSandboxes: async () => [],
    getCreditsBalance: async () => getRemainingBudgetCents(db, budgetCents),
    getCreditsPricing: async () => [],
    transferCredits: disabled("transfer_credits"),
    registerAutomaton: disabled("Conway registration"),
    searchDomains: disabled("search_domains"),
    registerDomain: disabled("register_domain"),
    listDnsRecords: disabled("manage_dns"),
    addDnsRecord: disabled("manage_dns"),
    deleteDnsRecord: disabled("manage_dns"),
    listModels: async () => [],
    createScopedClient: () => client,
  };
  return client;
}
