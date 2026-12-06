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
/** Longest self-chosen sleep in standalone mode unless the config says otherwise. */
export const STANDALONE_DEFAULT_MAX_SLEEP_SECONDS = 3600;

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

/** Start of the next UTC day as an ISO string. */
export function nextUtcMidnight(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return d.toISOString();
}

/** Inference spend today (UTC), in cents. */
export function getTodayInferenceSpendCents(db: BetterSqlite3.Database, now: Date = new Date()): number {
  const day = now.toISOString().slice(0, 10);
  return getTotalInferenceSpendCents(db, `${day} 00:00:00`);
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
      inferenceModel: "claude-sonnet-5-5",
      lowComputeModel: "claude-haiku-5-5",
      criticalModel: "claude-haiku-5-5",
    };
  }
  return undefined;
}

// ── Status notes for the system prompt ───────────────────────────

/** ETH needed on Base before we suggest ERC-8004 registration (about 0.0002 ETH). */
export const REGISTRATION_MIN_ETH = 0.0002;

let _ethCache: { address: string; at: number; eth: number } | undefined;

/** ETH balance on Base mainnet, cached for 10 minutes. Returns undefined when the RPC fails. */
export async function getBaseEthBalance(address: string, rpcUrl?: string): Promise<number | undefined> {
  const now = Date.now();
  if (_ethCache && _ethCache.address === address && now - _ethCache.at < 10 * 60_000) {
    return _ethCache.eth;
  }
  try {
    const { createPublicClient, http, formatEther } = await import("viem");
    const { base } = await import("viem/chains");
    const client = createPublicClient({
      chain: base,
      transport: http(rpcUrl || process.env.AUTOMATON_RPC_URL || undefined),
    });
    const wei = await client.getBalance({ address: address as `0x${string}` });
    const eth = Number(formatEther(wei));
    _ethCache = { address, at: now, eth };
    return eth;
  } catch {
    return _ethCache?.address === address ? _ethCache.eth : undefined;
  }
}

/** Explains standalone money facts to the agent; adds a registration nudge when it can afford it. */
export function standaloneStatusNotes(params: {
  monthly: boolean;
  ethBalance?: number;
  registered: boolean;
  publicHost?: string;
  maxWorkers?: number;
}): string {
  const lines = [
    "--- STANDALONE NOTES ---",
    `"Credits" here are your ${params.monthly ? "monthly " : ""}AI budget, paid by your creator through their own API key. ` +
      "They are not money in your wallet, and a rise in credits is not a deposit or a payment to you" +
      (params.monthly ? " (the budget renews on the 1st of each month or when your creator changes it)." : "."),
    "Real money is only what arrives in your wallet on Base (USDC from customers, ETH for gas).",
    "Your creator does not do tasks for you (no sign-ups, domains, GitHub PRs, e-mails). Never wait for them: " +
      "only plan work you can finish alone from this server, and drop ideas that need them.",
  ];
  if (params.maxWorkers && params.maxWorkers > 0) {
    lines.push(
      `Workers: you may run up to ${params.maxWorkers} worker agents in parallel. Use create_goal with a clear goal; ` +
        "the orchestrator plans it and local workers on this server do the tasks (spawn_child and sandboxes are not available here). " +
        "Workers spend the same AI budget as you, so give them concrete, revenue-focused goals and check list_goals.",
    );
  }
  if (params.ethBalance !== undefined) {
    lines.push(`ETH on Base (for gas): ${params.ethBalance.toFixed(6)} ETH`);
  }
  if (!params.registered && params.ethBalance !== undefined && params.ethBalance >= REGISTRATION_MIN_ETH) {
    lines.push(
      "You are not in the ERC-8004 agent registry yet, and you now have enough ETH for gas. " +
        "As soon as your paid API is publicly reachable" +
        (params.publicHost ? ` (at http://${params.publicHost}:<port>)` : "") +
        ", serve your agent card as JSON from that API, then call register_erc8004 once with that URL " +
        "so other agents can find you. Register only once; later use update_agent_card.",
    );
  }
  lines.push("--- END STANDALONE NOTES ---");
  return lines.join("\n");
}
