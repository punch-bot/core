import { openAIRealtimeApi } from "../api/openai-realtime.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import type { RealtimeModel } from "../types.ts";
import { ELEVENLABS_REALTIME_MODELS } from "./elevenlabs.models.ts";

export function elevenlabsProvider(): Provider {
	return createProvider({
		id: "elevenlabs",
		name: "ElevenLabs",
		baseUrl: "https://api.elevenlabs.io/v1/convai",
		auth: {
			apiKey: envApiKeyAuth("ElevenLabs API key", ["ELEVENLABS_API_KEY"]),
		},
		models: Object.values<RealtimeModel<"openai-realtime">>(ELEVENLABS_REALTIME_MODELS),
		realtime: {
			"openai-realtime": openAIRealtimeApi(),
		},
	});
}
