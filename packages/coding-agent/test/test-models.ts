import type { Api, KnownProvider, Model } from "@punch-bot/ai";
import { getBuiltinModels } from "@punch-bot/ai/providers/all";

const DEFAULT_BASE_URLS: Partial<Record<string, string>> = {
	anthropic: "https://api.anthropic.com",
	openai: "https://api.openai.com/v1",
	"openai-codex": "https://chatgpt.com/backend-api",
	google: "https://generativelanguage.googleapis.com/v1beta",
	openrouter: "https://openrouter.ai/api/v1",
};

/** Build a deterministic local Model fixture without reading live models.dev catalog data. */
export function fixtureModel<TApi extends Api>(
	overrides: Partial<Model<TApi>> & Pick<Model<TApi>, "api" | "provider" | "id">,
): Model<TApi> {
	return {
		name: overrides.id,
		baseUrl: DEFAULT_BASE_URLS[overrides.provider] ?? "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	};
}

/** Deterministic Anthropic chat model fixture for offline coding-agent tests. */
export function anthropicTestModel(
	id = "claude-test-sonnet",
	overrides: Partial<Omit<Model<"anthropic-messages">, "api" | "provider" | "id" | "baseUrl">> = {},
): Model<"anthropic-messages"> {
	return fixtureModel<"anthropic-messages">({
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		...overrides,
		api: "anthropic-messages",
		provider: "anthropic",
		id,
		baseUrl: DEFAULT_BASE_URLS.anthropic,
	});
}

/** Pick a hydrated built-in model for `provider` by capability predicate without hardcoding model IDs. */
export function pickBuiltinModel(
	provider: KnownProvider,
	predicate?: (model: Model<Api>) => boolean,
): Model<Api> | undefined {
	const models = getBuiltinModels(provider) as Model<Api>[];
	return predicate ? models.find(predicate) : models[0];
}

/** Require a hydrated built-in model for `provider`, failing with a clear message if none fits. */
export function requireBuiltinModel(
	provider: KnownProvider,
	predicate?: (model: Model<Api>) => boolean,
	description?: string,
): Model<Api> {
	const model = pickBuiltinModel(provider, predicate);
	if (!model) {
		const detail = description ? ` matching ${description}` : "";
		throw new Error(`No hydrated built-in model found for provider "${provider}"${detail}`);
	}
	return model;
}
