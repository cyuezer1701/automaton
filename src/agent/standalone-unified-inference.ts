/**
 * Standalone: a UnifiedInferenceClient look-alike for the orchestrator,
 * planner and local workers that goes through the main InferenceRouter and
 * InferenceClient (the creator's own API key). Every call is recorded in
 * inference_costs, so workers count against the same budget as the main loop.
 */

import { ulid } from "ulid";
import type { UnifiedInferenceClient, UnifiedInferenceResult } from "../inference/inference-client.js";
import type { InferenceRouter } from "../inference/router.js";
import type { ChatMessage, InferenceClient, SurvivalTier } from "../types.js";

export class StandaloneBudgetExhaustedError extends Error {
  constructor(reason: string) {
    super(`Standalone AI budget: ${reason}`);
    this.name = "StandaloneBudgetExhaustedError";
  }
}

export function createStandaloneUnifiedInference(
  router: Pick<InferenceRouter, "route">,
  inference: InferenceClient,
  budgetGate?: () => string | null,
): UnifiedInferenceClient {
  const client = {
    async chat(params: {
      tier?: string;
      messages: ChatMessage[];
      tools?: unknown[];
      maxTokens?: number;
      responseFormat?: { type: string };
    }): Promise<UnifiedInferenceResult> {
      const blocked = budgetGate?.();
      if (blocked) throw new StandaloneBudgetExhaustedError(blocked);

      let messages = params.messages;
      if (params.responseFormat?.type === "json_object") {
        // No JSON mode on this path: ask for it in words.
        messages = [
          ...messages,
          { role: "user", content: "Answer with one JSON object only. No markdown, no code fences, no text around it." },
        ];
      }
      // Cheap/fast work runs on the low-compute model, planning on the main model.
      const tier: SurvivalTier = params.tier === "reasoning" ? "normal" : "low_compute";
      const started = Date.now();
      const result = await router.route(
        {
          messages,
          taskType: params.tier === "reasoning" ? "planning" : "agent_turn",
          tier,
          sessionId: "workers",
          turnId: ulid(),
          maxTokens: params.maxTokens,
          tools: params.tools,
        },
        (msgs, opts) =>
          inference.chat(msgs, {
            ...opts,
            ...(params.tools ? { tools: params.tools } : {}),
            ...(params.maxTokens ? { maxTokens: params.maxTokens } : {}),
          }),
      );
      let content = result.content;
      if (params.responseFormat?.type === "json_object") {
        const m = content.match(/\{[\s\S]*\}/);
        if (m) content = m[0];
      }
      return {
        content,
        toolCalls: result.toolCalls,
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          totalTokens: result.inputTokens + result.outputTokens,
        },
        cost: { inputCostCredits: 0, outputCostCredits: 0, totalCostCredits: result.costCents },
        metadata: {
          providerId: String(result.provider),
          modelId: result.model,
          tier: (params.tier as any) ?? "fast",
          latencyMs: Date.now() - started,
          retries: 0,
          failedProviders: [],
        },
      };
    },
  };
  return client as unknown as UnifiedInferenceClient;
}
