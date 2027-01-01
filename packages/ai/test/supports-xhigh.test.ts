import { describe, expect, it } from "vitest";
import amazonBedrockProviderDef from "../catalog/providers/amazon-bedrock.ts";
import anthropicProviderDef from "../catalog/providers/anthropic.ts";
import azureProviderDef from "../catalog/providers/azure.ts";
import deepseekProviderDef from "../catalog/providers/deepseek.ts";
import kimiCodingProviderDef from "../catalog/providers/kimi-coding.ts";
import moonshotaiProviderDef from "../catalog/providers/moonshotai.ts";
import moonshotaiCnProviderDef from "../catalog/providers/moonshotai-cn.ts";
import openaiProviderDef from "../catalog/providers/openai.ts";
import openaiCodexProviderDef from "../catalog/providers/openai-codex.ts";
import opencodeProviderDef from "../catalog/providers/opencode.ts";
import opencodeGoProviderDef from "../catalog/providers/opencode-go.ts";
import openrouterProviderDef from "../catalog/providers/openrouter.ts";
import xaiProviderDef from "../catalog/providers/xai.ts";
import { getSupportedThinkingLevels } from "../src/models.ts";
import type { Api, Model } from "../src/types.ts";
import { buildSyntheticCatalog, openaiCompletionsFixture, syntheticSourceModel } from "./test-models.ts";

const openaiResponsesApi = { responses: { base_url: "https://api.openai.com/v1" } };
const opencodeChatApi = { "chat-completions": { base_url: "https://opencode.ai/zen/v1" } };
const opencodeGoChatApi = { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" } };

const thinkingCatalog = buildSyntheticCatalog(
	[
		anthropicProviderDef,
		openaiProviderDef,
		openaiCodexProviderDef,
		deepseekProviderDef,
		azureProviderDef,
		openrouterProviderDef,
		opencodeProviderDef,
		opencodeGoProviderDef,
		moonshotaiProviderDef,
		moonshotaiCnProviderDef,
		kimiCodingProviderDef,
		amazonBedrockProviderDef,
		xaiProviderDef,
	],
	{
		anthropic: {
			models: {
				"claude-opus-4-6": syntheticSourceModel("claude-opus-4-6", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
				}),
				"claude-opus-4-8": syntheticSourceModel("claude-opus-4-8", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
				}),
				"claude-opus-5": syntheticSourceModel("claude-opus-5", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
				}),
				"claude-opus-5-5": syntheticSourceModel("claude-opus-5-5", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: false } },
					cost: { text: { input: { price: 4, cache: { read: 0.2, write: 5 } }, output: { price: 20 } } },
					limit: { context: 1_000_000, output: 128_000 },
				}),
				"claude-sonnet-5-5": syntheticSourceModel("claude-sonnet-5-5", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: false } },
					cost: { text: { input: { price: 2, cache: { read: 0.1, write: 2.5 } }, output: { price: 10 } } },
					limit: { context: 1_000_000, output: 128_000 },
				}),
				"claude-opus-5-6": syntheticSourceModel("claude-opus-5-6", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: false } },
					cost: { text: { input: { price: 4, cache: { read: 0.2, write: 5 } }, output: { price: 20 } } },
					limit: { context: 1_000_000, output: 128_000 },
				}),
				"claude-sonnet-5-6": syntheticSourceModel("claude-sonnet-5-6", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: false } },
					cost: { text: { input: { price: 2, cache: { read: 0.1, write: 2.5 } }, output: { price: 10 } } },
					limit: { context: 1_000_000, output: 128_000 },
				}),
				"claude-sonnet-4-6": syntheticSourceModel("claude-sonnet-4-6", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
				}),
				"claude-sonnet-5": syntheticSourceModel("claude-sonnet-5", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
				}),
				"claude-fable-5": syntheticSourceModel("claude-fable-5", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: false } },
				}),
				"claude-haiku-4-5": syntheticSourceModel("claude-haiku-4-5", {
					capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
				}),
			},
		},
		openai: {
			models: {
				"gpt-5.5-pro": syntheticSourceModel("gpt-5.5-pro", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-5.6-sol": syntheticSourceModel("gpt-5.6-sol", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] },
					},
				}),
				"gpt-5.6-terra": syntheticSourceModel("gpt-5.6-terra", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] },
					},
				}),
				"gpt-5.6-luna": syntheticSourceModel("gpt-5.6-luna", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] },
					},
				}),
				"gpt-6-astra": syntheticSourceModel("gpt-6-astra", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6-sol": syntheticSourceModel("gpt-6-sol", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6-luna": syntheticSourceModel("gpt-6-luna", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6.1-sol": syntheticSourceModel("gpt-6.1-sol", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6.1-terra": syntheticSourceModel("gpt-6.1-terra", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6.2-astra": syntheticSourceModel("gpt-6.2-astra", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6.2-sol": syntheticSourceModel("gpt-6.2-sol", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
				"gpt-6.3-astra": syntheticSourceModel("gpt-6.3-astra", {
					api: openaiResponsesApi,
					modalities: { input: ["text", "image"], output: ["text"] },
				}),
			},
		},
		opencode: {
			models: {
				"grok-build-0.1": syntheticSourceModel("grok-build-0.1", { api: opencodeChatApi }),
			},
		},
		"opencode-go": {
			models: {
				"deepseek-v4.1-flash": syntheticSourceModel("deepseek-v4.1-flash", {
					api: opencodeGoChatApi,
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["low", "high", "max"] },
					},
				}),
			},
		},
		moonshotai: {
			models: {
				"kimi-k2.7-code": syntheticSourceModel("kimi-k2.7-code"),
				"kimi-k3": syntheticSourceModel("kimi-k3", {
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["low", "high", "max"] },
					},
				}),
			},
		},
		"moonshotai-cn": {
			models: {
				"kimi-k2.7-code": syntheticSourceModel("kimi-k2.7-code"),
				"kimi-k3": syntheticSourceModel("kimi-k3", {
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["low", "high", "max"] },
					},
				}),
			},
		},
		"kimi-code-plan-global": {
			models: {
				k3: syntheticSourceModel("k3", {
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["low", "high", "max"] },
					},
				}),
				"kimi-for-coding-highspeed": syntheticSourceModel("kimi-for-coding-highspeed"),
			},
		},
		"amazon-bedrock": {
			models: {
				"global.anthropic.claude-opus-5": syntheticSourceModel("global.anthropic.claude-opus-5", {
					canonical_id: "anthropic/claude-opus-5",
				}),
				"global.anthropic.claude-fable-5": syntheticSourceModel("global.anthropic.claude-fable-5", {
					canonical_id: "anthropic/claude-fable-5",
				}),
			},
		},
		xai: {
			models: {
				"grok-4.6": syntheticSourceModel("grok-4.6", {
					capabilities: {
						tools: { supported: true },
						reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh"] },
					},
				}),
			},
		},
	},
	{
		openRouter: {
			chat: [
				openaiCompletionsFixture({ id: "openai/gpt-5.5-pro", provider: "openrouter", reasoning: true }),
				openaiCompletionsFixture({
					id: "deepseek/deepseek-v4.1-flash",
					provider: "openrouter",
					reasoning: true,
					thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
				}),
				openaiCompletionsFixture({ id: "deepseek/deepseek-v4-flash", provider: "openrouter", reasoning: true }),
				openaiCompletionsFixture({ id: "anthropic/claude-opus-4.6", provider: "openrouter", reasoning: true }),
			],
			images: [],
			classifiers: [],
		},
	},
);

function getCatalogModel(provider: string, id: string): Model<Api> {
	const model = thinkingCatalog[provider]?.chat.find((m) => m.id === id);
	if (!model) throw new Error(`Missing synthetic model ${provider}/${id}`);
	return model;
}

describe("getSupportedThinkingLevels", () => {
	it("includes max but not xhigh for Anthropic Opus 4.6 on anthropic-messages API", () => {
		const model = getCatalogModel("anthropic", "claude-opus-4-6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("max");
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
	});

	it("includes xhigh and max for Anthropic Opus 4.8 on anthropic-messages API", () => {
		const model = getCatalogModel("anthropic", "claude-opus-4-8");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
	});

	it("includes xhigh and max for Anthropic Opus 5 on anthropic-messages API", () => {
		const model = getCatalogModel("anthropic", "claude-opus-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
	});

	it("includes Claude Opus 5.5 with its always-on effort levels and official pricing", () => {
		const model = getCatalogModel("anthropic", "claude-opus-5-5");
		expect(model).toMatchObject({
			cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: {
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	it("includes Claude Sonnet 5.5 with managed effort levels and official pricing", () => {
		const model = getCatalogModel("anthropic", "claude-sonnet-5-5");
		expect(model).toMatchObject({
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: {
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsTemperature: false,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	it.each([
		["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
		["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
	] as const)("includes %s with always-on managed effort levels and official pricing", (id, cost) => {
		const model = getCatalogModel("anthropic", id);
		expect(model).toMatchObject({
			cost,
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: {
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsTemperature: false,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	it("includes max but not xhigh for Anthropic Sonnet 4.6 on anthropic-messages API", () => {
		const model = getCatalogModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("max");
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
	});

	it("includes xhigh and max for Anthropic Sonnet 5 on anthropic-messages API", () => {
		const model = getCatalogModel("anthropic", "claude-sonnet-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
	});

	it("includes xhigh and max but not off for Anthropic Claude Fable 5 on anthropic-messages API", () => {
		const model = getCatalogModel("anthropic", "claude-fable-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
		expect(getSupportedThinkingLevels(model)).not.toContain("off");
	});

	it("does not include xhigh or max for Claude Haiku 4.5", () => {
		const model = getCatalogModel("anthropic", "claude-haiku-4-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).not.toContain("max");
	});

	it.each([
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.3-astra",
	] as const)("includes xhigh for openai-codex %s models", (modelId) => {
		const model = getCatalogModel("openai-codex", modelId);
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
	});

	it.each(["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"] as const)(
		"includes xhigh and max for OpenAI %s models",
		(modelId) => {
			const model = getCatalogModel("openai", modelId);
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
		},
	);

	// OpenAI and Codex reject reasoning.effort "none" for GPT-6.1 Sol, GPT-6.2, and GPT-6.3 Astra.
	it.each(["gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"] as const)(
		"does not support off for %s",
		(modelId) => {
			const expected = {
				openai: ["low", "medium", "high", "xhigh", "max"],
				azure: ["low", "medium", "high", "xhigh", "max"],
				"openai-codex": ["minimal", "low", "medium", "high", "xhigh", "max"],
			} as const;
			for (const [provider, levels] of Object.entries(expected)) {
				const model = getCatalogModel(provider, modelId);
				expect(model).toBeDefined();
				expect(getSupportedThinkingLevels(model)).toEqual(levels);
				expect(model.thinkingLevelMap?.off).toBeNull();
			}
		},
	);

	// GPT-6.1 Terra accepts reasoning.effort "none" but, like GPT-6.1 Sol, rejects "minimal".
	it("supports off but not minimal for GPT-6.1 Terra", () => {
		for (const provider of ["openai", "azure", "openai-codex"] as const) {
			const model = getCatalogModel(provider, "gpt-6.1-terra");
			expect(model).toBeDefined();
			expect(model.thinkingLevelMap?.off).toBe("none");
			expect(model.thinkingLevelMap?.minimal).toBe(provider === "openai-codex" ? "low" : null);
		}
	});

	it.each([
		["gpt-6-sol", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, 272000],
		["gpt-6-luna", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, 272000],
		// Codex serves GPT-6.1 Sol with a 500K default context window (#10840)
		["gpt-6.1-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 500000],
		["gpt-6.1-terra", { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }, 500000],
		["gpt-6.2-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, 272000],
		["gpt-6.2-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 500000],
		["gpt-6.3-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, 272000],
	] as const)("includes official metadata for OpenAI and Codex %s", (modelId, cost, codexContextWindow) => {
		for (const provider of ["openai", "openai-codex"] as const) {
			const model = getCatalogModel(provider, modelId);
			expect(model).toMatchObject({
				input: expect.arrayContaining(["text", "image"]),
				cost: {
					...cost,
					tiers: [
						{
							inputTokensAbove: 272000,
							input: cost.input * 2,
							output: cost.output * 1.5,
							cacheRead: cost.cacheRead * 2,
							cacheWrite: cost.cacheWrite * 2,
						},
					],
				},
				contextWindow: provider === "openai-codex" ? codexContextWindow : 272000,
				maxTokens: 128000,
				compat: {
					supportsAdditionalTools: true,
					supportsMidConvoSystemMessages: true,
					supportsOpenAIGrammarTools: true,
					supportsToolSearch: true,
				},
			});
		}
	});

	it.each([
		"gpt-6-astra",
		"gpt-6-luna",
		"gpt-6-sol",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
	] as const)("uses the Azure Foundry 1.05M context window for %s", (modelId) => {
		expect(getCatalogModel("azure", modelId).contextWindow).toBe(1050000);
	});

	it("includes only medium/high/xhigh for OpenAI GPT-5.5 Pro", () => {
		const model = getCatalogModel("openai", "gpt-5.5-pro");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["medium", "high", "xhigh"]);
	});

	it("includes only medium/high/xhigh for OpenRouter GPT-5.5 Pro", () => {
		const model = getCatalogModel("openrouter", "openai/gpt-5.5-pro");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["medium", "high", "xhigh"]);
	});

	it("includes low/high/max plus off for DeepSeek V4.1 Flash on the DeepSeek provider", () => {
		const model = getCatalogModel("deepseek", "deepseek-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
	});

	it("preserves low/high/max metadata for DeepSeek V4.1 Flash on OpenRouter", () => {
		const model = getCatalogModel("openrouter", "deepseek/deepseek-v4.1-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
	});

	it("preserves low/high/max metadata for DeepSeek V4.1 Flash on opencode-go", () => {
		const model = getCatalogModel("opencode-go", "deepseek-v4.1-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
	});

	it("excludes thinking off for Moonshot Kimi K2.7 Code models", () => {
		const cases = [
			getCatalogModel("moonshotai", "kimi-k2.7-code"),
			getCatalogModel("moonshotai-cn", "kimi-k2.7-code"),
		];

		for (const model of cases) {
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model)).toEqual(["minimal", "low", "medium", "high"]);
		}
	});

	it.each(["moonshotai", "moonshotai-cn"] as const)("uses the verified effort options for %s Kimi K3", (provider) => {
		const model = getCatalogModel(provider, "kimi-k3");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "high", "max"]);
	});

	it("includes only low, high, max for Kimi Coding K3", () => {
		const model = getCatalogModel("kimi-coding", "k3");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "high", "max"]);
	});

	it("excludes off for always-thinking Kimi Coding Highspeed", () => {
		const model = getCatalogModel("kimi-coding", "kimi-for-coding-highspeed");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).not.toContain("off");
	});

	it("includes only high for OpenCode Grok Build", () => {
		const model = getCatalogModel("opencode", "grok-build-0.1");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["high"]);
	});

	it("includes only high/xhigh plus off for DeepSeek V4 Flash on OpenRouter", () => {
		const model = getCatalogModel("openrouter", "deepseek/deepseek-v4-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "high", "xhigh"]);
	});

	it("includes max but not xhigh for OpenRouter Opus 4.6 (openai-completions API)", () => {
		const model = getCatalogModel("openrouter", "anthropic/claude-opus-4.6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("max");
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
	});

	it("includes xhigh and max for Bedrock Claude Opus 5", () => {
		const model = getCatalogModel("amazon-bedrock", "global.anthropic.claude-opus-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
	});

	it("includes xhigh but not off or max for xAI Grok 4.6", () => {
		const model = getCatalogModel("xai", "grok-4.6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh"]);
	});

	it("includes xhigh and max but not off for Bedrock Claude Fable 5", () => {
		const model = getCatalogModel("amazon-bedrock", "global.anthropic.claude-fable-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
		expect(getSupportedThinkingLevels(model)).not.toContain("off");
	});
});
