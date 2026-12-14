import { expect, expectTypeOf, it } from "vitest";
import githubCopilotProviderDef from "../catalog/providers/github-copilot.ts";
import { flattenChatModelCatalog } from "../src/model-catalog.ts";
import { buildSyntheticCatalog, syntheticSourceModel } from "./test-models.ts";

const SYNTHETIC_XAI_GROUPS = {
	"openai-responses": {
		"chat:grok-4.5": {
			type: "chat",
			id: "grok-4.5",
			name: "Grok 4.5",
			api: "openai-responses",
			provider: "xai",
			baseUrl: "https://api.x.ai/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		},
		"chat:grok-4.7": {
			type: "chat",
			id: "grok-4.7",
			name: "Grok 4.7",
			api: "openai-responses",
			provider: "xai",
			baseUrl: "https://api.x.ai/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500_000,
			maxTokens: 500_000,
		},
	},
} as const;

const copilotModels = flattenChatModelCatalog("github-copilot", {
	"openai-responses": {
		"chat:grok-4.5": {
			...SYNTHETIC_XAI_GROUPS["openai-responses"]["chat:grok-4.5"],
			provider: "github-copilot",
			baseUrl: "https://api.individual.githubcopilot.com",
		},
	},
});

const copilotCatalog = buildSyntheticCatalog([githubCopilotProviderDef], {
	"github-copilot": {
		models: {
			"grok-4.5": syntheticSourceModel("grok-4.5"),
			"gpt-6-astra": syntheticSourceModel("gpt-6-astra"),
			"gpt-6-sol": syntheticSourceModel("gpt-6-sol", { limit: { context: 1_000_000, output: 128_000 } }),
		},
	},
});

it("derives model API, ID, and provider literals from grouped model data", () => {
	const flattened = flattenChatModelCatalog("xai", SYNTHETIC_XAI_GROUPS);
	expectTypeOf(flattened["grok-4.5"].api).toEqualTypeOf<"openai-responses">();
	expectTypeOf(flattened["grok-4.5"].id).toEqualTypeOf<"grok-4.5">();
	expectTypeOf(flattened["grok-4.5"].provider).toEqualTypeOf<"xai">();
	expectTypeOf(flattened["grok-4.7"].api).toEqualTypeOf<"openai-responses">();
	expectTypeOf(flattened["grok-4.7"].id).toEqualTypeOf<"grok-4.7">();
});

it("routes GitHub Copilot Grok 4.5 through the Responses API", () => {
	expectTypeOf(copilotModels["grok-4.5"].api).toEqualTypeOf<"openai-responses">();
	expectTypeOf(copilotModels["grok-4.5"].id).toEqualTypeOf<"grok-4.5">();
	expectTypeOf(copilotModels["grok-4.5"].provider).toEqualTypeOf<"github-copilot">();
	const grok = copilotCatalog["github-copilot"].chat.find((model) => model.id === "grok-4.5");
	expect(grok?.api).toBe("openai-responses");
});

// Regression test for https://github.com/earendil-works/pi/issues/9209
it("routes all GitHub Copilot GPT models through the Responses API", () => {
	const gptModels = copilotCatalog["github-copilot"].chat.filter((model) => model.id.startsWith("gpt-"));
	expect(gptModels.length).toBeGreaterThan(0);
	expect(gptModels.every((model) => model.api === "openai-responses")).toBe(true);
	for (const modelId of ["gpt-6-sol", "gpt-6-luna"] as const) {
		const model = copilotCatalog["github-copilot"].chat.find((candidate) => candidate.id === modelId);
		expect(model).toMatchObject({
			api: "openai-responses",
			contextWindow: 1000000,
			maxTokens: 128000,
			thinkingLevelMap: { off: "none", max: "max" },
		});
	}
});
