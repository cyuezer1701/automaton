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

/** Start of the current calendar month (UTC) in SQLite datetime format. */
export function currentMonthStart(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01 00:00:00`;
}

/** Inference spend recorded so far (optionally since a SQLite datetime), in cents. */
export function getTotalInferenceSpendCents(db: BetterSqlite3.Database, since?: string): number {
  try {
    const row = (since
      ? db
          .prepare("SELECT COALESCE(SUM(cost_cents), 0) AS total FROM inference_costs WHERE created_at >= ?")
          .get(since)
      : db.prepare("SELECT COALESCE(SUM(cost_cents), 0) AS total FROM inference_costs").get()) as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  } catch {
    return 0;
  }
}

/** Remaining budget in cents (this month's when monthly). Never negative. */
export function getRemainingBudgetCents(
  db: BetterSqlite3.Database,
  budgetCents: number,
  monthly = false,
): number {
  const spent = getTotalInferenceSpendCents(db, monthly ? currentMonthStart() : undefined);
  return Math.max(0, budgetCents - spent);
}

/**
 * Wrap a local (sandbox-less) Conway client so that nothing reaches Conway Cloud.
 */
export function createStandaloneClient(params: {
  local: ConwayClient;
  db: BetterSqlite3.Database;
  budgetCents: number;
  monthly?: boolean;
  publicHost?: string;
}): ConwayClient {
  const { local, db, budgetCents, monthly = false, publicHost } = params;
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
    getCreditsBalance: async () => getRemainingBudgetCents(db, budgetCents, monthly),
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

/** Minimal view of the model registry used here (avoids a circular import). */
interface RegistryLike {
  getAll(): Array<{ modelId: string; provider: string; enabled: boolean }>;
  setEnabled(modelId: string, enabled: boolean): void;
}

/**
 * Standalone mode: only offer models whose provider has a key configured,
 * so routing never picks a model that would need Conway's proxy.
 */
export function applyStandaloneModelAvailability(
  registry: RegistryLike,
  config: Pick<AutomatonConfig, "openaiApiKey" | "anthropicApiKey">,
): void {
  for (const entry of registry.getAll()) {
    let enabled: boolean | undefined;
    if (entry.provider === "openai") enabled = !!config.openaiApiKey;
    else if (entry.provider === "anthropic") enabled = !!config.anthropicApiKey;
    else if (entry.provider === "conway") enabled = false;
    if (enabled !== undefined && enabled !== entry.enabled) {
      registry.setEnabled(entry.modelId, enabled);
    }
  }
}

/** Default models for standalone mode, by available provider. */
export function standaloneModelStrategy(
  keys: { openaiApiKey?: string; anthropicApiKey?: string },
): { inferenceModel: string; lowComputeModel: string; criticalModel: string } | undefined {
  if (keys.anthropicApiKey && !keys.openaiApiKey) {
    return {
      inferenceModel: "claude-opus-5-5",
      lowComputeModel: "claude-haiku-5-5",
      criticalModel: "claude-haiku-5-5",
    };
  }
  return undefined;
}
