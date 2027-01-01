import { defineProvider, modelsDevInputModalities, modelsDevModels } from "../define.ts";
import { googleThinkingLevels } from "../families/google.ts";

export default defineProvider({
	id: "google-vertex",
	models: (ctx) =>
		modelsDevModels(ctx, "google-vertex", {
			api: "google-vertex",
			baseUrl: "https://{location}-aiplatform.googleapis.com",
			recordReasoning: false,
			// The models.dev catalog also includes Claude, OpenAI, and other MaaS models
			// that do not use the @google/genai Gemini streaming path.
			include: (source) => source.id.startsWith("gemini-"),
			map: (model, source) => {
				const thinkingLevelMap = googleThinkingLevels(model.id, source.reasoningOptions);
				return {
					...model,
					reasoning: source.reasoning,
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					input: modelsDevInputModalities(source),
					cost: {
						input: source.cost.input || 0,
						output: source.cost.output || 0,
						// pi only accounts cachedContentTokenCount as cacheRead.
						cacheRead: source.cost.cacheRead || 0,
						cacheWrite: 0,
						...(source.cost.audioInput !== undefined ? { audioInput: source.cost.audioInput } : {}),
						...(source.cost.audioOutput !== undefined ? { audioOutput: source.cost.audioOutput } : {}),
						...(source.cost.audioCacheRead !== undefined ? { audioCacheRead: source.cost.audioCacheRead } : {}),
					},
					contextWindow: source.contextWindow || 4096,
					maxTokens: source.maxTokens || 4096,
				};
			},
		}),
});
