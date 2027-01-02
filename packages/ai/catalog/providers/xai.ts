import type { OpenAIRealtimeCompat, RealtimeModel } from "../../src/types.ts";
import { defineProvider, mergeThinking, modelsDevModels, modelsDevRealtime } from "../define.ts";

const BASE_URL = "https://api.x.ai/v1";

// Redundant variants, left out of pi's built-in catalog.
const EXCLUDED_MODEL_IDS = new Set(["grok-4.20-0309-non-reasoning", "grok-4.20-0309-reasoning"]);

// Built-in voices documented for xAI's Grok Voice Agent Realtime API.
const XAI_REALTIME_VOICES = ["ara", "eve", "leo", "rex", "sal"] as const;

// xAI Grok Voice puts `voice` and `turn_detection` at top-level of `session` and streams native
// input transcription snapshots without an OpenAI transcription model field.
const XAI_REALTIME_COMPAT: OpenAIRealtimeCompat = {
	sessionFormat: "flat",
	turnDetection: "server_vad",
	authHeader: "bearer",
	modelSelection: "query",
	inputTranscriptionModel: null,
};

const XAI_REALTIME_FALLBACK_MODELS: readonly RealtimeModel<"openai-realtime">[] = [
	{
		type: "realtime",
		id: "grok-voice-latest",
		name: "Grok Voice (Latest)",
		api: "openai-realtime",
		provider: "xai",
		baseUrl: BASE_URL,
		input: ["text", "audio"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131072,
		inputSampleRate: 24000,
		outputSampleRate: 24000,
		voices: [...XAI_REALTIME_VOICES],
		compat: { ...XAI_REALTIME_COMPAT },
	},
];

export default defineProvider({
	id: "xai",
	models: (ctx) =>
		modelsDevModels(ctx, "xai", {
			api: "openai-responses",
			baseUrl: BASE_URL,
			compat: { supportsLongCacheRetention: false },
			include: (source) => !EXCLUDED_MODEL_IDS.has(source.id),
		}),
	realtime: (ctx) => {
		const models = modelsDevRealtime(ctx, "xai", {
			api: "openai-realtime",
			protocol: "realtime",
			baseUrl: BASE_URL,
			defaultContextWindow: 131072,
			inputSampleRate: 24000,
			outputSampleRate: 24000,
			voices: XAI_REALTIME_VOICES,
			compat: XAI_REALTIME_COMPAT,
		});
		for (const addition of XAI_REALTIME_FALLBACK_MODELS) {
			if (!models.some((model) => model.id === addition.id)) models.push(addition);
		}
		return models;
	},
	finalize: (model) => {
		// Models without verified effort options must not send the undocumented
		// "none"/"minimal" efforts.
		if (model.api === "openai-responses" && model.thinkingLevelMap === undefined) {
			mergeThinking(model, { off: null, minimal: null });
		}
	},
});
