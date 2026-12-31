import { googleGenerativeAIApi } from "../api/google-generative-ai.lazy.ts";
import { googleLiveApi } from "../api/google-live.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import type { RealtimeModel } from "../types.ts";
import { GOOGLE_MODELS, GOOGLE_REALTIME_MODELS } from "./google.models.ts";

export function googleProvider(): Provider<"google-generative-ai"> {
	return createProvider({
		id: "google",
		name: "Google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		auth: { apiKey: envApiKeyAuth("Gemini API key", ["GEMINI_API_KEY"]) },
		models: [...Object.values(GOOGLE_MODELS), ...Object.values<RealtimeModel<"google-live">>(GOOGLE_REALTIME_MODELS)],
		api: googleGenerativeAIApi(),
		realtime: {
			"google-live": googleLiveApi(),
		},
	});
}
