import { expect, it } from "vitest";
import zaiProviderDef from "../catalog/providers/zai.ts";
import zaiCodingCnProviderDef from "../catalog/providers/zai-coding-cn.ts";
import { buildSyntheticCatalog, syntheticSourceModel } from "./test-models.ts";

const catalog = buildSyntheticCatalog([zaiProviderDef, zaiCodingCnProviderDef], {
	zai: {
		models: {
			"glm-5.3": syntheticSourceModel("glm-5.3", {
				cost: { text: { input: { price: 1.4, cache: { read: 0.26, write: 0 } }, output: { price: 4.4 } } },
			}),
			"glm-5.4": syntheticSourceModel("glm-5.4", {
				cost: { text: { input: { price: 1.4, cache: { read: 0.26, write: 0 } }, output: { price: 4.4 } } },
			}),
		},
	},
	"zai-coding-plan": {
		models: {
			"glm-5.3": syntheticSourceModel("glm-5.3", {
				cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } },
			}),
			"glm-5.4": syntheticSourceModel("glm-5.4", {
				cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } },
			}),
		},
	},
	"zhipuai-coding-plan": {
		models: {
			"glm-5.3-flash": syntheticSourceModel("glm-5.3-flash", {
				modalities: { input: ["text", "image"], output: ["text"] },
				cost: { text: { input: { price: 0.15, cache: { read: 0.03, write: 0 } }, output: { price: 0.5 } } },
				limit: { context: 1_000_000, output: 131_072 },
			}),
			"glm-5.3": syntheticSourceModel("glm-5.3", {
				cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } },
			}),
			"glm-5.4": syntheticSourceModel("glm-5.4", {
				cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } },
			}),
		},
	},
});

function getCatalogModel(provider: "zai" | "zai-coding-cn", id: string) {
	const model = catalog[provider].chat.find((m) => m.id === id);
	if (!model) throw new Error(`Missing synthetic model ${provider}/${id}`);
	return model;
}

it("exposes GLM-5.3-Flash on the China Coding Plan catalog", () => {
	const model = getCatalogModel("zai-coding-cn", "glm-5.3-flash");

	expect(model).toMatchObject({
		id: "glm-5.3-flash",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const id of ["glm-5.3", "glm-5.4"] as const) {
			expect(getCatalogModel(provider, id).cost).toEqual({
				input: 1.4,
				output: 4.4,
				cacheRead: 0.26,
				cacheWrite: 0,
			});
		}
	}
});
