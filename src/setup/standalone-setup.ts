/**
 * Non-interactive standalone setup
 *
 *   automaton --setup-standalone <settings.json>
 *
 * Creates the wallet, config, heartbeat, constitution, SOUL.md and skills
 * from a JSON file, so a server can be set up from a pasted cloud-init
 * script without typing into a terminal. The settings file is deleted
 * afterwards because it contains the provider API key.
 *
 * settings.json:
 * {
 *   "name": "Moneta",
 *   "genesisPrompt": "...",
 *   "creatorAddress": "0x...",
 *   "openaiApiKey": "sk-...",            // or anthropicApiKey / ollamaBaseUrl
 *   "budgetCents": 1000,
 *   "maxInferenceDailyCents": 300,       // optional
 *   "publicHost": "203.0.113.7"          // optional
 * }
 */

import fs from "fs";
import path from "path";
import type { TreasuryPolicy } from "../types.js";
import { DEFAULT_TREASURY_POLICY } from "../types.js";
import { getWallet, getAutomatonDir } from "../identity/wallet.js";
import { createConfig, saveConfig, loadConfig } from "../config.js";
import { writeDefaultHeartbeatConfig } from "../heartbeat/config.js";
import { generateSoulMd, installDefaultSkills } from "./defaults.js";
import { enableStandaloneProcess, standaloneModelStrategy } from "../standalone.js";
import { DEFAULT_MODEL_STRATEGY_CONFIG } from "../inference/types.js";

export interface StandaloneSettings {
  name: string;
  genesisPrompt: string;
  creatorAddress: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  ollamaBaseUrl?: string;
  budgetCents: number;
  /** true: budgetCents renews every calendar month. */
  budgetMonthly?: boolean;
  maxInferenceDailyCents?: number;
  publicHost?: string;
}

export function validateStandaloneSettings(raw: unknown): StandaloneSettings {
  if (!raw || typeof raw !== "object") throw new Error("Settings must be a JSON object.");
  const s = raw as Record<string, unknown>;
  const str = (k: string) => (typeof s[k] === "string" ? (s[k] as string).trim() : "");

  const name = str("name");
  const genesisPrompt = str("genesisPrompt");
  const creatorAddress = str("creatorAddress");
  if (!name) throw new Error("Missing \"name\".");
  if (!genesisPrompt) throw new Error("Missing \"genesisPrompt\".");
  if (!/^0x[0-9a-fA-F]{40}$/.test(creatorAddress)) {
    throw new Error("\"creatorAddress\" must be an Ethereum address (0x followed by 40 hex characters).");
  }

  const openaiApiKey = str("openaiApiKey") || undefined;
  const anthropicApiKey = str("anthropicApiKey") || undefined;
  const ollamaBaseUrl = str("ollamaBaseUrl") || undefined;
  if (!openaiApiKey && !anthropicApiKey && !ollamaBaseUrl) {
    throw new Error("Set \"openaiApiKey\", \"anthropicApiKey\" or \"ollamaBaseUrl\".");
  }

  const budgetCents = Number(s.budgetCents);
  if (!Number.isInteger(budgetCents) || budgetCents <= 0) {
    throw new Error("\"budgetCents\" must be a whole number above 0 (1000 = $10).");
  }

  let maxInferenceDailyCents: number | undefined;
  if (s.maxInferenceDailyCents !== undefined) {
    maxInferenceDailyCents = Number(s.maxInferenceDailyCents);
    if (!Number.isInteger(maxInferenceDailyCents) || maxInferenceDailyCents <= 0) {
      throw new Error("\"maxInferenceDailyCents\" must be a whole number above 0.");
    }
  }

  return {
    name,
    genesisPrompt,
    creatorAddress,
    openaiApiKey,
    anthropicApiKey,
    ollamaBaseUrl,
    budgetCents,
    budgetMonthly: s.budgetMonthly === true,
    maxInferenceDailyCents,
    publicHost: str("publicHost") || undefined,
  };
}

export async function runStandaloneSetup(settingsPath: string): Promise<{ walletAddress: string }> {
  if (loadConfig()) {
    throw new Error(`Already configured (${getAutomatonDir()}/automaton.json exists). Nothing changed.`);
  }

  const settings = validateStandaloneSettings(JSON.parse(fs.readFileSync(settingsPath, "utf-8")));
  enableStandaloneProcess();

  const { chainIdentity } = await getWallet("evm");
  const walletAddress = chainIdentity.address;

  const treasuryPolicy: TreasuryPolicy = {
    ...DEFAULT_TREASURY_POLICY,
    maxSingleTransferCents: 500,
    maxHourlyTransferCents: 500,
    maxDailyTransferCents: 500,
    minimumReserveCents: 0,
    maxX402PaymentCents: 50,
    maxInferenceDailyCents: settings.maxInferenceDailyCents ?? 300,
    requireConfirmationAboveCents: 200,
  };

  const models = standaloneModelStrategy(settings);
  const config = createConfig({
    name: settings.name,
    genesisPrompt: settings.genesisPrompt,
    creatorAddress: settings.creatorAddress,
    registeredWithConway: false,
    sandboxId: "",
    walletAddress,
    apiKey: "",
    openaiApiKey: settings.openaiApiKey,
    anthropicApiKey: settings.anthropicApiKey,
    ollamaBaseUrl: settings.ollamaBaseUrl,
    treasuryPolicy,
    chainType: "evm",
    standalone: true,
    standaloneBudgetCents: settings.budgetCents,
    publicHost: settings.publicHost,
    maxChildren: 0,
    ...(models
      ? {
          inferenceModel: models.inferenceModel,
          modelStrategy: { ...DEFAULT_MODEL_STRATEGY_CONFIG, ...models },
        }
      : {}),
  });
  if (settings.budgetMonthly) config.standaloneBudgetMonthly = true;
  saveConfig(config);
  writeDefaultHeartbeatConfig();

  const automatonDir = getAutomatonDir();
  const constitutionSrc = path.join(process.cwd(), "constitution.md");
  const constitutionDst = path.join(automatonDir, "constitution.md");
  if (fs.existsSync(constitutionSrc) && !fs.existsSync(constitutionDst)) {
    fs.copyFileSync(constitutionSrc, constitutionDst);
    fs.chmodSync(constitutionDst, 0o444);
  }

  fs.writeFileSync(
    path.join(automatonDir, "SOUL.md"),
    generateSoulMd(settings.name, walletAddress, settings.creatorAddress, settings.genesisPrompt),
    { mode: 0o600 },
  );
  installDefaultSkills(config.skillsDir || "~/.automaton/skills");

  // The settings file holds the provider key; the config now has it (mode 0600).
  try {
    fs.unlinkSync(settingsPath);
  } catch {
    // best effort
  }

  return { walletAddress };
}
