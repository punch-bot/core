import { buildCatalog, type ProviderCatalog } from "../catalog/build.ts";
import type { ProviderDefinition } from "../catalog/define.ts";
import type { CatalogSources } from "../catalog/sources/index.ts";
import type { ModelsDevV2Catalog } from "../catalog/sources/models-dev.ts";
import type { Api, Model } from "../src/types.ts";

const DEFAULT_BASE_URLS: Partial<Record<string, string>> = {
	anthropic: "https://api.anthropic.com",
	openai: "https://api.openai.com/v1",
	"openai-codex": "https://chatgpt.com/backend-api",
	"azure-openai-responses": "https://example.openai.azure.com/openai/v1",
	azure: "https://example.openai.azure.com/openai/v1",
	google: "https://generativelanguage.googleapis.com/v1beta",
	"google-vertex": "https://us-central1-aiplatform.googleapis.com",
	"amazon-bedrock": "https://bedrock-runtime.us-east-1.amazonaws.com",
	openrouter: "https://openrouter.ai/api/v1",
	"vercel-ai-gateway": "https://ai-gateway.vercel.sh",
	xai: "https://api.x.ai/v1",
	groq: "https://api.groq.com/openai/v1",
	cerebras: "https://api.cerebras.ai/v1",
	zai: "https://api.z.ai/api/coding/paas/v4",
	"zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
	mistral: "https://api.mistral.ai/v1",
	minimax: "https://api.minimax.io/anthropic",
	"minimax-cn": "https://api.minimaxi.com/anthropic",
	moonshotai: "https://api.moonshot.ai/v1",
	"moonshotai-cn": "https://api.moonshot.cn/v1",
	huggingface: "https://router.huggingface.co/v1",
	fireworks: "https://api.fireworks.ai/inference/v1",
	together: "https://api.together.xyz/v1",
	baseten: "https://inference.baseten.co/v1",
	opencode: "https://opencode.ai/zen/v1",
	"opencode-go": "https://opencode.ai/inference/go/openai/v1",
	"kimi-coding": "https://api.kimi.com/coding",
	"github-copilot": "https://api.githubcopilot.com",
	deepseek: "https://api.deepseek.com",
	nvidia: "https://integrate.api.nvidia.com/v1",
	"cloudflare-workers-ai": "https://api.cloudflare.com/client/v4/accounts/test/ai/v1",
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

/** Build in-memory CatalogSources from a local synthetic models.dev fixture for catalog unit tests. */
export function syntheticCatalogSources(
	modelsDev: ModelsDevV2Catalog,
	overrides: Partial<CatalogSources> = {},
): CatalogSources {
	return {
		modelsDev,
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], images: [], classifiers: [] },
		nvidiaModelIds: new Map(),
		radius: { chat: [], images: [], classifiers: [] },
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
