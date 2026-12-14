import { buildCatalog, type ProviderCatalog } from "../catalog/build.ts";
import type { ProviderDefinition } from "../catalog/define.ts";
import type { CatalogSources } from "../catalog/sources/index.ts";
import type { ModelsDevV2Catalog, ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import { CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL } from "../src/api/cloudflare.ts";
import type { Api, Model } from "../src/types.ts";

const DEFAULT_BASE_URLS: Partial<Record<string, string>> = {
	anthropic: "https://api.anthropic.com",
	openai: "https://api.openai.com/v1",
	"openai-codex": "https://chatgpt.com/backend-api",
	"azure-openai-responses": "https://example.openai.azure.com/openai/v1",
	azure: "",
	google: "https://generativelanguage.googleapis.com/v1beta",
	"google-vertex": "https://{location}-aiplatform.googleapis.com",
	"amazon-bedrock": "https://bedrock-runtime.us-east-1.amazonaws.com",
	openrouter: "https://openrouter.ai/api/v1",
	"vercel-ai-gateway": "https://ai-gateway.vercel.sh",
	xai: "https://api.x.ai/v1",
	groq: "https://api.groq.com/openai/v1",
	cerebras: "https://api.cerebras.ai/v1",
	zai: "https://api.z.ai/api/coding/paas/v4",
	"zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
	mistral: "https://api.mistral.ai",
	minimax: "https://api.minimax.io/anthropic",
	"minimax-cn": "https://api.minimaxi.com/anthropic",
	moonshotai: "https://api.moonshot.ai/v1",
	"moonshotai-cn": "https://api.moonshot.cn/v1",
	huggingface: "https://router.huggingface.co/v1",
	fireworks: "https://api.fireworks.ai/inference/v1",
	together: "https://api.together.ai/v1",
	baseten: "https://inference.baseten.co/v1",
	opencode: "https://opencode.ai/zen/v1",
	"opencode-go": "https://opencode.ai/inference/go/openai/v1",
	"kimi-coding": "https://api.kimi.com/coding/v1",
	"github-copilot": "https://api.individual.githubcopilot.com",
	deepseek: "https://api.deepseek.com",
	nvidia: "https://integrate.api.nvidia.com/v1",
	"cloudflare-workers-ai": "https://api.cloudflare.com/client/v4/accounts/test/ai/v1",
	"cloudflare-ai-gateway": CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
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

export function anthropicFixture(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return fixtureModel<"anthropic-messages">({
		api: "anthropic-messages",
		provider: "anthropic",
		id: "claude-test",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		...overrides,
	});
}

export function bedrockFixture(
	overrides: Partial<Model<"bedrock-converse-stream">> = {},
): Model<"bedrock-converse-stream"> {
	return fixtureModel<"bedrock-converse-stream">({
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		id: "us.anthropic.claude-test-v1:0",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		...overrides,
	});
}

export function openaiResponsesFixture(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return fixtureModel<"openai-responses">({
		api: "openai-responses",
		provider: "openai",
		id: "gpt-test",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	});
}

export function openaiCompletionsFixture(
	overrides: Partial<Model<"openai-completions">> = {},
): Model<"openai-completions"> {
	return fixtureModel<"openai-completions">({
		api: "openai-completions",
		provider: "openai",
		id: "gpt-test",
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	});
}

export function codexFixture(
	overrides: Partial<Model<"openai-codex-responses">> = {},
): Model<"openai-codex-responses"> {
	return fixtureModel<"openai-codex-responses">({
		api: "openai-codex-responses",
		provider: "openai-codex",
		id: "gpt-codex-test",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_768,
		...overrides,
	});
}

export function azureFixture(
	overrides: Partial<Model<"azure-openai-responses">> = {},
): Model<"azure-openai-responses"> {
	return fixtureModel<"azure-openai-responses">({
		api: "azure-openai-responses",
		provider: "azure",
		id: "gpt-azure-test",
		input: ["text", "image"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	});
}

export function googleFixture(overrides: Partial<Model<"google-generative-ai">> = {}): Model<"google-generative-ai"> {
	return fixtureModel<"google-generative-ai">({
		api: "google-generative-ai",
		provider: "google",
		id: "gemini-test",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		...overrides,
	});
}

export function googleVertexFixture(overrides: Partial<Model<"google-vertex">> = {}): Model<"google-vertex"> {
	return fixtureModel<"google-vertex">({
		api: "google-vertex",
		provider: "google-vertex",
		id: "gemini-vertex-test",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		...overrides,
	});
}

export function mistralFixture(
	overrides: Partial<Model<"mistral-conversations">> = {},
): Model<"mistral-conversations"> {
	return fixtureModel<"mistral-conversations">({
		api: "mistral-conversations",
		provider: "mistral",
		id: "mistral-test",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	});
}

/** Build in-memory CatalogSources from a local synthetic models.dev fixture for catalog unit tests. */
export function syntheticCatalogSources(
	modelsDev: ModelsDevV2Catalog,
	overrides: Partial<CatalogSources> = {},
): CatalogSources {
	return {
		modelsDev,
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], classifiers: [] },
		nvidiaModelIds: new Map(),
		radius: { chat: [], images: [], classifiers: [] },
		...overrides,
	};
}

/** Build a synthetic models.dev v2 chat model entry for local catalog unit tests. */
export function syntheticSourceModel(id: string, overrides: Partial<ModelsDevV2Model> = {}): ModelsDevV2Model {
	return {
		id,
		type: "chat",
		name: id,
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: true } },
		limit: { context: 200_000, output: 16_384 },
		api: {},
		...overrides,
	};
}

/** Run `buildCatalog` on local provider definitions and synthetic sources without network or live data. */
export function buildSyntheticCatalog(
	definitions: readonly ProviderDefinition[],
	modelsDev: ModelsDevV2Catalog,
	overrides: Partial<CatalogSources> = {},
): Record<string, ProviderCatalog> {
	return buildCatalog(definitions, syntheticCatalogSources(modelsDev, overrides), false);
}
