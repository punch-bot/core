import { describe, expect, it } from "vitest";
import openaiCodexProviderDef from "../catalog/providers/openai-codex.ts";
import { streamSimple as streamSimpleOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { clampThinkingLevel, getSupportedThinkingLevels } from "../src/models.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { buildSyntheticCatalog } from "./test-models.ts";

const codexCatalog = buildSyntheticCatalog([openaiCodexProviderDef], {});

function getCodexModel(id: string): Model<"openai-codex-responses"> {
	const model = codexCatalog["openai-codex"].chat.find((m) => m.id === id);
	if (!model) throw new Error(`Missing synthetic openai-codex model ${id}`);
	return model as Model<"openai-codex-responses">;
}

function mockToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

/** Builds the Codex request for the max thinking level without sending it. */
async function captureCodexMaxRequest(model: Model<"openai-codex-responses">): Promise<unknown> {
	const context = normalizeContext({
		systemPrompt: "You are a helpful assistant.",
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	});
	let payload: unknown;
	await streamSimpleOpenAICodexResponses(model, context, {
		apiKey: mockToken(),
		reasoning: "max",
		onPayload: (request) => {
			payload = request;
			throw new Error("payload captured");
		},
	}).result();
	return payload;
}

describe("max thinking level", () => {
	it("is opt-in for ordinary reasoning models", () => {
		const model: Model<"openai-completions"> = {
			id: "ordinary-reasoning",
			name: "Ordinary Reasoning",
			api: "openai-completions",
			provider: "test",
			baseUrl: "https://example.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		};

		expect(getSupportedThinkingLevels(model)).toEqual(["off", "minimal", "low", "medium", "high"]);
		expect(clampThinkingLevel(model, "max")).toBe("high");
	});

	it.each(["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-luna", "gpt-6-sol"] as const)(
		"exposes xhigh and max for openai-codex/%s",
		(modelId) => {
			const model = getCodexModel(modelId);
			expect(model).toBeDefined();
			expect(model?.thinkingLevelMap).toMatchObject({ xhigh: "xhigh", max: "max" });
			expect(getSupportedThinkingLevels(model!)).toEqual([
				"off",
				"minimal",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
		},
	);

	it("supports a hole between high and max", () => {
		const model: Model<"openai-completions"> = {
			id: "high-and-max",
			name: "High and Max",
			api: "openai-completions",
			provider: "test",
			baseUrl: "https://example.com/v1",
			reasoning: true,
			thinkingLevelMap: { xhigh: null, max: "max" },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		};

		expect(getSupportedThinkingLevels(model)).toEqual(["off", "minimal", "low", "medium", "high", "max"]);
		expect(clampThinkingLevel(model, "xhigh")).toBe("max");
	});

	it.each([
		"gpt-5.6-sol",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.3-astra",
	] as const)("sends max as the initial reasoning.effort for openai-codex/%s", async (modelId) => {
		expect(await captureCodexMaxRequest(getCodexModel(modelId))).toMatchObject({
			reasoning: { effort: "max", summary: "auto" },
			input: expect.not.arrayContaining([expect.objectContaining({ type: "configuration_update" })]),
		});
	});
});
