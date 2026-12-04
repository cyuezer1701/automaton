/**
 * Standalone mode tests
 *
 * Standalone mode runs without Conway Cloud: budget-based credits,
 * no topups, Conway-only tools hidden, hard stop when the budget is used up.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ulid } from "ulid";
import { runAgentLoop } from "../agent/loop.js";
import {
  createStandaloneClient,
  getRemainingBudgetCents,
  StandaloneDisabledError,
  STANDALONE_ENV,
  STANDALONE_DISABLED_TOOLS,
} from "../standalone.js";
import { bootstrapTopup, topupCredits } from "../conway/topup.js";
import {
  MockInferenceClient,
  MockConwayClient,
  createTestDb,
  createTestIdentity,
  createTestConfig,
  noToolResponse,
} from "./mocks.js";
import type { AutomatonDatabase, AgentState } from "../types.js";

function recordSpend(db: AutomatonDatabase, cents: number): void {
  db.raw
    .prepare(
      `INSERT INTO inference_costs (id, session_id, model, provider, input_tokens, output_tokens, cost_cents, latency_ms, tier, task_type)
       VALUES (?, 'test', 'gpt-5-mini', 'openai', 0, 0, ?, 0, 'normal', 'agent_turn')`,
    )
    .run(ulid(), cents);
}

describe("Standalone mode", () => {
  let db: AutomatonDatabase;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    delete process.env[STANDALONE_ENV];
    vi.restoreAllMocks();
    db.close();
  });

  it("credits are the budget minus recorded inference spend", async () => {
    const client = createStandaloneClient({
      local: new MockConwayClient(),
      db: db.raw,
      budgetCents: 1000,
    });
    expect(await client.getCreditsBalance()).toBe(1000);

    recordSpend(db, 250);
    expect(await client.getCreditsBalance()).toBe(750);

    recordSpend(db, 2000);
    expect(getRemainingBudgetCents(db.raw, 1000)).toBe(0);
    expect(await client.getCreditsBalance()).toBe(0);
  });

  it("Conway-only operations fail with a clear error", async () => {
    const client = createStandaloneClient({
      local: new MockConwayClient(),
      db: db.raw,
      budgetCents: 1000,
    });
    await expect(client.createSandbox({})).rejects.toBeInstanceOf(StandaloneDisabledError);
    await expect(client.transferCredits("0x0", 100)).rejects.toBeInstanceOf(StandaloneDisabledError);
    await expect(client.registerDomain("example.com")).rejects.toBeInstanceOf(StandaloneDisabledError);
    expect(await client.listModels()).toEqual([]);
  });

  it("exec and files go to the local client; ports use the public host", async () => {
    const local = new MockConwayClient();
    const client = createStandaloneClient({
      local,
      db: db.raw,
      budgetCents: 1000,
      publicHost: "203.0.113.7",
    });
    await client.exec("echo hi");
    expect(local.execCalls[0].command).toBe("echo hi");
    const port = await client.exposePort(8080);
    expect(port.publicUrl).toBe("http://203.0.113.7:8080");
  });

  it("never tops up Conway credits with USDC", async () => {
    process.env[STANDALONE_ENV] = "1";
    const account = { address: "0x1234567890abcdef1234567890abcdef12345678" } as any;
    expect(
      await bootstrapTopup({ apiUrl: "https://api.conway.tech", account, creditsCents: 0 }),
    ).toBeNull();
    const result = await topupCredits("https://api.conway.tech", account, 5);
    expect(result.success).toBe(false);
  });

  it("agent loop stops with state dead when the budget is used up", async () => {
    const config = createTestConfig({ standalone: true, standaloneBudgetCents: 100 });
    const conway = createStandaloneClient({
      local: new MockConwayClient(),
      db: db.raw,
      budgetCents: 100,
    });
    recordSpend(db, 100);

    const inference = new MockInferenceClient([noToolResponse("should not run")]);
    const chatSpy = vi.spyOn(inference, "chat");
    const states: AgentState[] = [];

    await runAgentLoop({
      identity: createTestIdentity(),
      config,
      db,
      conway,
      inference,
      onStateChange: (s) => states.push(s),
    });

    expect(states).toContain("dead");
    expect(db.getAgentState()).toBe("dead");
    expect(chatSpy).not.toHaveBeenCalled();
  });

  it("disabled tool list covers money and Conway-only tools", () => {
    for (const name of ["topup_credits", "transfer_credits", "spawn_child", "fund_child", "register_domain", "create_sandbox"]) {
      expect(STANDALONE_DISABLED_TOOLS.has(name)).toBe(true);
    }
  });
});

describe("Standalone settings validation", () => {
  const base = {
    name: "Moneta",
    genesisPrompt: "Build a small paid API.",
    creatorAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
    openaiApiKey: "sk-test",
    budgetCents: 1000,
  };

  it("accepts valid settings", async () => {
    const { validateStandaloneSettings } = await import("../setup/standalone-setup.js");
    const s = validateStandaloneSettings(base);
    expect(s.budgetCents).toBe(1000);
    expect(s.maxInferenceDailyCents).toBeUndefined();
  });

  it("rejects missing key, bad address and zero budget", async () => {
    const { validateStandaloneSettings } = await import("../setup/standalone-setup.js");
    expect(() => validateStandaloneSettings({ ...base, openaiApiKey: "" })).toThrow(/openaiApiKey/);
    expect(() => validateStandaloneSettings({ ...base, creatorAddress: "0x123" })).toThrow(/creatorAddress/);
    expect(() => validateStandaloneSettings({ ...base, budgetCents: 0 })).toThrow(/budgetCents/);
  });
});
