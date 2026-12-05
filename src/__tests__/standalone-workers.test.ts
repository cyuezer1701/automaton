import { describe, it, expect, vi } from "vitest";
import { createStandaloneUnifiedInference } from "../agent/standalone-unified-inference.js";

describe("standalone worker inference", () => {
  const router = {
    route: vi.fn(async (_req: any, chat: any) => {
      await chat([], {});
      return { content: 'Sure: {"a":1} done', model: "m", provider: "anthropic", inputTokens: 5, outputTokens: 7, costCents: 2, latencyMs: 1, finishReason: "stop" } as any;
    }),
  };
  const inference = { chat: vi.fn(async () => ({})), setLowComputeMode: () => {}, getDefaultModel: () => "m" } as any;

  it("routes through the router (cost recorded there) and extracts JSON", async () => {
    const c = createStandaloneUnifiedInference(router as any, inference);
    const r = await c.chat({ tier: "reasoning", responseFormat: { type: "json_object" }, messages: [{ role: "user", content: "x" }] } as any);
    expect(r.content).toBe('{"a":1}');
    expect(router.route).toHaveBeenCalledOnce();
    expect((router.route.mock.calls[0][0] as any).tier).toBe("normal");
    expect(r.cost.totalCostCredits).toBe(2);
  });

  it("refuses when the budget gate says no", async () => {
    const c = createStandaloneUnifiedInference(router as any, inference, () => "daily limit reached");
    await expect(c.chat({ tier: "fast", messages: [] } as any)).rejects.toThrow("daily limit");
  });
});
