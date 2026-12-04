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

describe("Standalone with a Claude key", () => {
  let db: AutomatonDatabase;
  beforeEach(() => {
    db = createTestDb();
  });
  afterEach(() => {
    db.close();
  });

  it("routes to Claude models when only an Anthropic key is set", async () => {
    const { ModelRegistry } = await import("../inference/registry.js");
    const { InferenceBudgetTracker } = await import("../inference/budget.js");
    const { InferenceRouter } = await import("../inference/router.js");
    const { DEFAULT_MODEL_STRATEGY_CONFIG } = await import("../inference/types.js");
    const { applyStandaloneModelAvailability, standaloneModelStrategy } = await import("../standalone.js");

    const registry = new ModelRegistry(db.raw);
    registry.initialize();
    applyStandaloneModelAvailability(registry, { anthropicApiKey: "sk-ant-x" });

    const strategy = { ...DEFAULT_MODEL_STRATEGY_CONFIG, ...standaloneModelStrategy({ anthropicApiKey: "sk-ant-x" }) };
    const router = new InferenceRouter(db.raw, registry, new InferenceBudgetTracker(db.raw, strategy));

    expect(router.selectModel("high", "agent_turn")?.modelId).toBe("claude-sonnet-5-5");
    expect(router.selectModel("normal", "agent_turn")?.modelId).toBe("claude-sonnet-5-5");
    expect(router.selectModel("low_compute", "agent_turn")?.modelId).toBe("claude-haiku-5-5");
    expect(router.selectModel("critical", "agent_turn")?.modelId).toBe("claude-haiku-5-5");
    expect(registry.get("gpt-5.2")?.enabled).toBe(false);
  });

  it("keeps OpenAI models when an OpenAI key is set", async () => {
    const { ModelRegistry } = await import("../inference/registry.js");
    const { applyStandaloneModelAvailability, standaloneModelStrategy } = await import("../standalone.js");
    const registry = new ModelRegistry(db.raw);
    registry.initialize();
    applyStandaloneModelAvailability(registry, { openaiApiKey: "sk-x" });
    expect(registry.get("gpt-5.2")?.enabled).toBe(true);
    expect(registry.get("claude-sonnet-5-5")?.enabled).toBe(false);
    expect(standaloneModelStrategy({ openaiApiKey: "sk-x" })).toBeUndefined();
  });

  it("Anthropic messages always start and end with a user turn", async () => {
    const { transformMessagesForAnthropic } = await import("../conway/inference.js");
    const onlySystem = transformMessagesForAnthropic([{ role: "system", content: "sys" }]);
    expect(onlySystem.system).toBe("sys");
    expect(onlySystem.messages).toEqual([{ role: "user", content: "Continue." }]);

    const endsWithAssistant = transformMessagesForAnthropic([
      { role: "system", content: "sys" },
      { role: "assistant", content: "" },
    ]);
    expect(endsWithAssistant.messages[0].role).toBe("user");
    expect(endsWithAssistant.messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "(no content)" }],
    });
    expect(endsWithAssistant.messages[2].role).toBe("user");
  });
});

describe("Anthropic tool_use / tool_result pairing", () => {
  const assistantWithTools = {
    role: "assistant" as const,
    content: "Checking.",
    tool_calls: [
      { id: "t1", type: "function" as const, function: { name: "exec", arguments: "{}" } },
      { id: "t2", type: "function" as const, function: { name: "exec", arguments: "{}" } },
    ],
  };

  it("router + client produce tool_result blocks right after tool_use", async () => {
    const { transformMessagesForAnthropic } = await import("../conway/inference.js");
    const { InferenceRouter } = await import("../inference/router.js");
    const router = new InferenceRouter({} as any, {} as any, {} as any);
    const routed = router.transformMessagesForProvider(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "wake up" },
        assistantWithTools,
        { role: "tool", content: "r1", tool_call_id: "t1" },
        { role: "tool", content: "r2", tool_call_id: "t2" },
        { role: "user", content: "next input" },
      ],
      "anthropic",
    );
    const { messages } = transformMessagesForAnthropic(routed);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const blocks = messages[2].content as Array<Record<string, unknown>>;
    expect(blocks.slice(0, 2).map((b) => [b.type, b.tool_use_id])).toEqual([
      ["tool_result", "t1"],
      ["tool_result", "t2"],
    ]);
    expect(blocks[2]).toEqual({ type: "text", text: "next input" });
  });

  it("adds placeholders for missing results and turns orphan results into text", async () => {
    const { transformMessagesForAnthropic } = await import("../conway/inference.js");
    const missing = transformMessagesForAnthropic([
      { role: "user", content: "go" },
      assistantWithTools,
      { role: "tool", content: "r1", tool_call_id: "t1" },
    ]);
    const blocks = missing.messages[2].content as Array<Record<string, unknown>>;
    expect(blocks.map((b) => b.tool_use_id)).toEqual(["t1", "t2"]);

    const orphan = transformMessagesForAnthropic([
      { role: "tool", content: "old", tool_call_id: "gone" },
      { role: "user", content: "hi" },
    ]);
    const first = orphan.messages[0].content as Array<Record<string, unknown>>;
    expect(first.some((b) => b.type === "tool_result")).toBe(false);
    expect(JSON.stringify(first)).toContain("old");
  });
});

describe("Standalone status notes", () => {
  it("explains credits and nudges registration only with enough ETH", async () => {
    const { standaloneStatusNotes } = await import("../standalone.js");
    const poor = standaloneStatusNotes({ monthly: true, ethBalance: 0, registered: false });
    expect(poor).toContain("not a deposit");
    expect(poor).not.toContain("register_erc8004");
    const funded = standaloneStatusNotes({ monthly: true, ethBalance: 0.001, registered: false, publicHost: "1.2.3.4" });
    expect(funded).toContain("register_erc8004");
    expect(funded).toContain("http://1.2.3.4:<port>");
    const done = standaloneStatusNotes({ monthly: true, ethBalance: 0.001, registered: true });
    expect(done).not.toContain("register_erc8004");
  });
});

describe("Daily limit", () => {
  let db: AutomatonDatabase;
  beforeEach(() => {
    db = createTestDb();
  });
  afterEach(() => {
    db.close();
  });

  it("agent loop sleeps until midnight UTC when today's spend reaches the daily limit", async () => {
    const config = createTestConfig({ standalone: true, standaloneBudgetCents: 10000 });
    config.treasuryPolicy = { ...(config.treasuryPolicy as any), maxInferenceDailyCents: 100 };
    const conway = createStandaloneClient({ local: new MockConwayClient(), db: db.raw, budgetCents: 10000 });
    recordSpend(db, 150);
    const inference = new MockInferenceClient([noToolResponse("should not run")]);
    const chatSpy = vi.spyOn(inference, "chat");
    await runAgentLoop({ identity: createTestIdentity(), config, db, conway, inference });
    expect(db.getAgentState()).toBe("sleeping");
    expect(chatSpy).not.toHaveBeenCalled();
    const { nextUtcMidnight } = await import("../standalone.js");
    expect(db.getKV("sleep_until")).toBe(nextUtcMidnight());
    expect(nextUtcMidnight(new Date("2026-12-31T23:00:00Z"))).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("Monthly budget", () => {
  let db: AutomatonDatabase;
  beforeEach(() => {
    db = createTestDb();
  });
  afterEach(() => {
    db.close();
  });

  it("counts only this month's spend when monthly", async () => {
    const { getRemainingBudgetCents, currentMonthStart } = await import("../standalone.js");
    db.raw
      .prepare(
        `INSERT INTO inference_costs (id, session_id, model, provider, cost_cents, tier, task_type, created_at)
         VALUES ('old', 's', 'm', 'anthropic', 900, 'normal', 'agent_turn', '2000-01-15 10:00:00')`,
      )
      .run();
    recordSpend(db, 100);
    expect(getRemainingBudgetCents(db.raw, 1000, false)).toBe(0);
    expect(getRemainingBudgetCents(db.raw, 1000, true)).toBe(900);
    expect(currentMonthStart(new Date("2026-12-04T11:00:00Z"))).toBe("2026-12-01 00:00:00");
  });
});
