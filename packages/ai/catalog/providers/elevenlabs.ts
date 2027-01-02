import type { OpenAIRealtimeCompat, RealtimeModel } from "../../src/types.ts";
import { defineProvider } from "../define.ts";

// ElevenLabs OpenAI-compatible Realtime endpoint: wss://api.elevenlabs.io/v1/convai/realtime.
const BASE_URL = "https://api.elevenlabs.io/v1/convai";

// Standard ElevenLabs Voice Library names accepted in `audio.output.voice` (custom voice IDs also work).
const ELEVENLABS_REALTIME_VOICES = [
	"brian",
	"chris",
	"george",
	"jessica",
	"liam",
	"lily",
	"matilda",
	"sarah",
	"will",
] as const;

// ElevenLabs Realtime authenticates server-side with `xi-api-key`, reads `session.model` on the first
// `session.update` (ignoring `?model=`), requires `semantic_vad`, and performs input transcription natively.
const ELEVENLABS_REALTIME_COMPAT: OpenAIRealtimeCompat = {
	sessionFormat: "openai-ga",
	turnDetection: "semantic_vad",
	authHeader: "xi-api-key",
	modelSelection: "session",
	inputTranscriptionModel: null,
};

// models.dev v2 does not yet list ElevenLabs' realtime models under the `elevenlabs` provider directly.
// ElevenLabs bills per session minute and omits token usage from `response.done`, so catalog token rates stay 0.
const REALTIME_MODELS: readonly RealtimeModel<"openai-realtime">[] = [
	{
		type: "realtime",
		id: "eleven_realtime_v1_mini",
		name: "Eleven Realtime v1 Mini",
		api: "openai-realtime",
		provider: "elevenlabs",
		baseUrl: BASE_URL,
		input: ["text", "audio"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		inputSampleRate: 24000,
		outputSampleRate: 24000,
		voices: [...ELEVENLABS_REALTIME_VOICES],
		compat: { ...ELEVENLABS_REALTIME_COMPAT },
	},
	{
		type: "realtime",
		id: "eleven_realtime_v1_max",
		name: "Eleven Realtime v1 Max",
		api: "openai-realtime",
		provider: "elevenlabs",
		baseUrl: BASE_URL,
		input: ["text", "audio"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		inputSampleRate: 24000,
		outputSampleRate: 24000,
		voices: [...ELEVENLABS_REALTIME_VOICES],
		compat: { ...ELEVENLABS_REALTIME_COMPAT },
	},
];

export default defineProvider({
	id: "elevenlabs",
	realtime: () =>
		REALTIME_MODELS.map((model) => ({ ...model, voices: [...model.voices], compat: { ...model.compat } })),
});
