import { openAIDecisionsApi } from "../api/openai-decisions.lazy.ts";
import { openAIRealtimeApi } from "../api/openai-realtime.lazy.ts";
import { openAIResponsesApi } from "../api/openai-responses.lazy.ts";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.ts";
import { loadOpenAIChatGPTOAuth } from "../auth/oauth/load.ts";
import { createProvider, isModelType, type Provider } from "../models.ts";
import type { ClassifierModel, RealtimeModel } from "../types.ts";
import { OPENAI_CLASSIFIER_MODELS, OPENAI_MODELS, OPENAI_REALTIME_MODELS } from "./openai.models.ts";

export function openaiProvider(): Provider<"openai-responses"> {
	return createProvider<"openai-responses">({
		id: "openai",
		name: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		auth: {
			apiKey: envApiKeyAuth("OpenAI API key", ["OPENAI_API_KEY"]),
			oauth: lazyOAuth({
				name: "OpenAI (ChatGPT subscription)",
				isSubscription: true,
				loginLabel: "Sign in with ChatGPT",
				load: loadOpenAIChatGPTOAuth,
			}),
		},
		models: [
			...Object.values(OPENAI_MODELS),
			...Object.values<ClassifierModel<"openai-decisions">>(OPENAI_CLASSIFIER_MODELS),
			...Object.values<RealtimeModel<"openai-realtime">>(OPENAI_REALTIME_MODELS),
		],
		// Sign in with ChatGPT tokens only reach the Responses API; Decisions and Realtime reject them.
		filterAllModels: (models, credential) =>
			credential?.type === "oauth" ? models.filter((model) => isModelType(model, "chat")) : models,
		api: openAIResponsesApi(),
		classifiers: {
			"openai-decisions": openAIDecisionsApi(),
		},
		realtime: {
			"openai-realtime": openAIRealtimeApi(),
		},
	});
}
