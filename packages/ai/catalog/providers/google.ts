import {
	defineProvider,
	modelsDevInputModalities,
	modelsDevModels,
	modelsDevRealtime,
	withInputLimits,
} from "../define.ts";
import { googleThinkingLevels } from "../families/google.ts";
import { modelsDevCost } from "../sources/models-dev.ts";

// Prebuilt Gemini Live voices documented at https://ai.google.dev/gemini-api/docs/live-guide.
const GOOGLE_LIVE_VOICES = ["Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"] as const;

export default defineProvider({
	id: "google",
	models: (ctx) =>
		modelsDevModels(ctx, "google", {
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			recordReasoning: false,
			map: (model, source) => {
				const thinkingLevelMap = googleThinkingLevels(model.id, source.reasoningOptions);
				return {
					...model,
					reasoning: source.reasoning,
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					input: modelsDevInputModalities(source),
					cost: modelsDevCost(source.cost),
					contextWindow: source.contextWindow || 4096,
					maxTokens: source.maxTokens || 4096,
				};
			},
		}),
	realtime: (ctx) =>
		modelsDevRealtime(ctx, "google", {
			api: "google-live",
			protocol: "bidi-generate-content",
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: GOOGLE_LIVE_VOICES,
		}),
	finalize: (model) => withInputLimits(model, { maxRequestBytes: 20 * 1024 * 1024, images: { maxPerRequest: 3600 } }),
});
