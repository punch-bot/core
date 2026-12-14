import { afterEach, describe, expect, it } from "vitest";
import togetherProviderDef from "../catalog/providers/together.ts";
import { findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";
import type { Model } from "../src/types.ts";
import { buildSyntheticCatalog, syntheticSourceModel } from "./test-models.ts";

const togetherCatalog = buildSyntheticCatalog([togetherProviderDef], {
	togetherai: {
		models: {
			"moonshotai/Kimi-K3": syntheticSourceModel("moonshotai/Kimi-K3", {
				modalities: { input: ["text", "image"], output: ["text"] },
				cost: { text: { input: { price: 3, cache: { read: 0.3, write: 0 } }, output: { price: 15 } } },
				limit: { context: 1_048_576, output: 1_048_576 },
			}),
			"deepseek-ai/DeepSeek-V4.1-Flash": syntheticSourceModel("deepseek-ai/DeepSeek-V4.1-Flash"),
			"zai-org/GLM-5.3": syntheticSourceModel("zai-org/GLM-5.3"),
		},
	},
});

function getTogetherModel(id: string): Model<"openai-completions"> {
	const model = togetherCatalog.together.chat.find((m) => m.id === id);
	if (!model) throw new Error(`Missing synthetic together model ${id}`);
	return model as Model<"openai-completions">;
}

const originalTogetherApiKey = process.env.TOGETHER_API_KEY;

afterEach(() => {
	if (originalTogetherApiKey === undefined) {
		delete process.env.TOGETHER_API_KEY;
	} else {
		process.env.TOGETHER_API_KEY = originalTogetherApiKey;
	}
});

describe("Together models", () => {
	it("registers the default Kimi K3 model via OpenAI-compatible Chat Completions API", () => {
		const model = getTogetherModel("moonshotai/Kimi-K3");

		expect(model).toBeDefined();
		expect(model.api).toBe("openai-completions");
		expect(model.provider).toBe("together");
		expect(model.baseUrl).toBe("https://api.together.ai/v1");
		expect(model.reasoning).toBe(true);
		expect(model.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null });
		expect(model.input).toEqual(["text", "image"]);
		expect(model.contextWindow).toBe(1048576);
		expect(model.maxTokens).toBe(1048576);
		expect(model.cost).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 0,
		});
		expect(model.compat).toEqual({
			supportsStore: false,
			supportsReasoningEffort: false,
			maxTokensField: "max_tokens",
			thinkingFormat: "together",
			supportsStrictMode: false,
			supportsLongCacheRetention: false,
		});
	});

	it("gives every Together reasoning model the Together thinking toggle", () => {
		for (const id of ["deepseek-ai/DeepSeek-V4.1-Flash", "zai-org/GLM-5.3"] as const) {
			const model = getTogetherModel(id);
			expect(model.reasoning).toBe(true);
			expect(model.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null });
			expect(model.compat).toMatchObject({ supportsReasoningEffort: false, thinkingFormat: "together" });
		}
	});

	it("resolves TOGETHER_API_KEY from the environment", () => {
		process.env.TOGETHER_API_KEY = "test-together-key";

		expect(findEnvKeys("together")).toEqual(["TOGETHER_API_KEY"]);
		expect(getEnvApiKey("together")).toBe("test-together-key");
	});
});
