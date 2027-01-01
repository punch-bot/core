import { MediaModality } from "@google/genai";
import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamGoogleInteractions } from "../src/api/google-interactions.ts";
import { convertMessages as convertGoogleMessages, extractGoogleUsage } from "../src/api/google-shared.ts";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import { stream as streamPiMessages } from "../src/api/pi-messages.ts";
import {
	transformMessages,
	UNSUPPORTED_USER_AUDIO_PLACEHOLDER,
	UNSUPPORTED_USER_VIDEO_PLACEHOLDER,
} from "../src/api/transform-messages.ts";
import { MODELS } from "../src/models.generated.ts";
import { AZURE_MODELS } from "../src/providers/azure.models.ts";
import { fauxAssistantMessage, fauxProvider } from "../src/providers/faux.ts";
import { GOOGLE_MODELS } from "../src/providers/google.models.ts";
import { GOOGLE_AI_ULTRA_MODELS } from "../src/providers/google-ai-ultra.models.ts";
import { GOOGLE_VERTEX_MODELS } from "../src/providers/google-vertex.models.ts";
import { OPENAI_MODELS } from "../src/providers/openai.models.ts";
import { OPENAI_CODEX_MODELS } from "../src/providers/openai-codex.models.ts";
import type { AudioContent, FetchFunction, UserMessage, VideoContent } from "../src/types.ts";
import { estimateMessageTokens } from "../src/utils/estimate.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { fixtureModel } from "./test-models.ts";

const sampleAudio: AudioContent = { type: "audio", data: "SUQzBAAAAAA=", mimeType: "audio/mpeg" };
const samplePcmAudio: AudioContent = { type: "audio", data: "AAAA", mimeType: "audio/pcm;rate=16000" };
const sampleVideo: VideoContent = { type: "video", data: "AAAAIGZ0eXBpc29t", mimeType: "video/mp4" };

describe("media input placeholders in transformMessages", () => {
	it("replaces unsupported audio and video with deduplicated placeholders", () => {
		const textOnly = fixtureModel({
			api: "openai-responses",
			provider: "openai",
			id: "text-only",
			input: ["text", "image"],
		});
		const messages: UserMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "listen" }, sampleAudio, sampleAudio, sampleVideo, sampleVideo],
				timestamp: 0,
			},
		];

		const transformed = transformMessages(messages, textOnly);
		expect(transformed[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "listen" },
				{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER },
				{ type: "text", text: UNSUPPORTED_USER_VIDEO_PLACEHOLDER },
			],
		});
	});

	it("does not suppress an unsupported clip after identical literal user text", () => {
		const textOnly = fixtureModel({
			api: "openai-responses",
			provider: "openai",
			id: "text-only",
			input: ["text", "image"],
		});
		const messages: UserMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER }, sampleAudio],
				timestamp: 0,
			},
		];

		const transformed = transformMessages(messages, textOnly);
		expect(transformed[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER },
				{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER },
			],
		});
	});

	it("preserves audio and video when the model declares those modalities", () => {
		const multimodal = fixtureModel({
			api: "google-generative-ai",
			provider: "google",
			id: "multimodal",
			input: ["text", "image", "audio", "video"],
		});
		const messages: UserMessage[] = [
			{ role: "user", content: [{ type: "text", text: "check" }, sampleAudio, sampleVideo], timestamp: 0 },
		];

		const transformed = transformMessages(messages, multimodal);
		expect(transformed[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "check" }, sampleAudio, sampleVideo],
		});
	});
});

describe("media input adapters", () => {
	it("sends inlineData for audio and video on google-generative-ai and google-vertex", () => {
		const context = normalizeContext({
			messages: [
				{ role: "user", content: [{ type: "text", text: "describe" }, sampleAudio, sampleVideo], timestamp: 0 },
			],
		});

		for (const api of ["google-generative-ai", "google-vertex"] as const) {
			const model = fixtureModel({
				api,
				provider: api === "google-vertex" ? "google-vertex" : "google",
				id: "gemini-test",
				input: ["text", "image", "audio", "video"],
			});
			const contents = convertGoogleMessages(model, context);
			expect(contents).toEqual([
				{
					role: "user",
					parts: [
						{ text: "describe" },
						{ inlineData: { mimeType: sampleAudio.mimeType, data: sampleAudio.data } },
						{ inlineData: { mimeType: sampleVideo.mimeType, data: sampleVideo.data } },
					],
				},
			]);
		}
	});

	it("sends typed audio and video blocks on google-interactions", async () => {
		const model = fixtureModel({
			api: "google-interactions",
			provider: "google-ai-ultra",
			id: "gemini-4-neon",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			input: ["text", "image", "audio", "video"],
		});
		let body: Record<string, unknown> = {};
		const fetch: FetchFunction = async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return new Response("", { status: 500 });
		};

		await streamGoogleInteractions(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: [{ type: "text", text: "describe" }, sampleAudio, sampleVideo], timestamp: 0 },
				],
			}),
			{ headers: { Authorization: "Bearer test" }, fetch, maxRetries: 0 },
		).result();

		expect(body.input).toEqual([
			{
				type: "user_input",
				content: [
					{ type: "text", text: "describe" },
					{ type: "audio", mime_type: sampleAudio.mimeType, data: sampleAudio.data },
					{ type: "video", mime_type: sampleVideo.mimeType, data: sampleVideo.data },
				],
			},
		]);
	});

	it("sends input_audio with audio_url and PCM format on openai-responses", () => {
		const model = fixtureModel({
			api: "openai-responses",
			provider: "openai",
			id: "gpt-6.3-astra",
			input: ["text", "image", "audio"],
		});
		const context = normalizeContext({
			messages: [
				{ role: "user", content: [{ type: "text", text: "listen" }, sampleAudio, samplePcmAudio], timestamp: 0 },
			],
		});

		const input = convertResponsesMessages(model, context, new Set(["openai"]));
		expect(input).toEqual([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "listen" },
					{ type: "input_audio", audio_url: `data:${sampleAudio.mimeType};base64,${sampleAudio.data}` },
					{
						type: "input_audio",
						audio_url: `data:audio/pcm;base64,${samplePcmAudio.data}`,
						format: { type: "audio/pcm", sample_rate: 16000 },
					},
				],
			},
		]);
	});

	it("downgrades audio and video to text placeholders on adapters that do not send them", async () => {
		const context = normalizeContext({
			messages: [{ role: "user", content: [sampleAudio, sampleVideo], timestamp: 0 }],
		});

		let anthropicPayload: { messages?: unknown[] } | undefined;
		const anthropicModel = fixtureModel({
			api: "anthropic-messages",
			provider: "anthropic",
			id: "claude-test",
			input: ["text", "image"],
		});
		await streamAnthropic(anthropicModel, context, {
			apiKey: "test",
			cacheRetention: "none",
			maxRetries: 0,
			fetch: async (_url, init) => {
				anthropicPayload = JSON.parse(String(init?.body)) as { messages?: unknown[] };
				return new Response("", { status: 500 });
			},
		}).result();
		expect(anthropicPayload?.messages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER },
					{ type: "text", text: UNSUPPORTED_USER_VIDEO_PLACEHOLDER },
				],
			},
		]);

		let completionsPayload: { messages?: unknown[] } | undefined;
		const completionsModel = fixtureModel({
			api: "openai-completions",
			provider: "openai",
			id: "completions-test",
			input: ["text", "image"],
		});
		await streamOpenAICompletions(completionsModel, context, {
			apiKey: "test",
			maxRetries: 0,
			fetch: async (_url, init) => {
				completionsPayload = JSON.parse(String(init?.body)) as { messages?: unknown[] };
				return new Response("", { status: 500 });
			},
		}).result();
		expect(completionsPayload?.messages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER },
					{ type: "text", text: UNSUPPORTED_USER_VIDEO_PLACEHOLDER },
				],
			},
		]);

		let piPayload: { context?: { messages?: unknown[] } } | undefined;
		const piModel = fixtureModel({
			api: "pi-messages",
			provider: "radius",
			id: "text-only-gateway",
			baseUrl: "https://radius.example/v1",
			input: ["text"],
		});
		await streamPiMessages(piModel, context, {
			apiKey: "test",
			fetch: async (_url, init) => {
				piPayload = JSON.parse(String(init?.body)) as { context?: { messages?: unknown[] } };
				return new Response("", { status: 500 });
			},
		}).result();
		expect(piPayload?.context?.messages).toEqual([
			expect.objectContaining({
				role: "user",
				content: [
					{ type: "text", text: UNSUPPORTED_USER_AUDIO_PLACEHOLDER },
					{ type: "text", text: UNSUPPORTED_USER_VIDEO_PLACEHOLDER },
				],
			}),
		]);
	});

	it("validates OpenAI inline PCM sample rate range", () => {
		const model = fixtureModel({
			api: "openai-responses",
			provider: "openai",
			id: "gpt-6.3-astra",
			input: ["text", "image", "audio"],
		});
		const badContext = normalizeContext({
			messages: [
				{
					role: "user",
					content: [{ type: "audio", data: "AAAA", mimeType: "audio/pcm;rate=4000" }],
					timestamp: 0,
				},
			],
		});
		expect(() => convertResponsesMessages(model, badContext, new Set(["openai"]))).toThrow(/8000 and 48000/);
	});

	it("prices Gemini audio input and cached audio tokens at modality-specific rates", () => {
		const model = fixtureModel<"google-generative-ai">({
			api: "google-generative-ai",
			provider: "google",
			id: "gemini-3-flash-preview",
			input: ["text", "image", "audio", "video"],
			cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0, audioInput: 1, audioCacheRead: 0.1 },
		});
		const usage = extractGoogleUsage(model, {
			promptTokenCount: 2_000_000,
			cachedContentTokenCount: 500_000,
			candidatesTokenCount: 100_000,
			totalTokenCount: 2_100_000,
			promptTokensDetails: [
				{ modality: MediaModality.TEXT, tokenCount: 1_000_000 },
				{ modality: MediaModality.AUDIO, tokenCount: 1_000_000 },
			],
			cacheTokensDetails: [
				{ modality: MediaModality.TEXT, tokenCount: 250_000 },
				{ modality: MediaModality.AUDIO, tokenCount: 250_000 },
			],
		});
		// Uncached input: 750k text @ $0.50/M ($0.375) + 750k audio @ $1.00/M ($0.75) = $1.125
		// Cached input: 250k text @ $0.05/M ($0.0125) + 250k audio @ $0.10/M ($0.025) = $0.0375
		expect(usage.audioInput).toBe(750_000);
		expect(usage.audioCacheRead).toBe(250_000);
		expect(usage.cost.input).toBeCloseTo(1.125, 6);
		expect(usage.cost.cacheRead).toBeCloseTo(0.0375, 6);
	});
});

describe("media token estimation", () => {
	it("uses fixed estimates instead of base64 payload length", async () => {
		const hugeData = "A".repeat(400_000);
		const audioMsg: UserMessage = {
			role: "user",
			content: [{ type: "audio", data: hugeData, mimeType: "audio/mpeg" }],
			timestamp: 0,
		};
		const videoMsg: UserMessage = {
			role: "user",
			content: [{ type: "video", data: hugeData, mimeType: "video/mp4" }],
			timestamp: 0,
		};

		expect(estimateMessageTokens(audioMsg)).toBeLessThan(10_000);
		expect(estimateMessageTokens(videoMsg)).toBeLessThan(20_000);

		const faux = fauxProvider({ models: [{ id: "faux-media", input: ["text", "image", "audio", "video"] }] });
		faux.setResponses([fauxAssistantMessage("ok")]);
		const reply = await faux.provider
			.stream(faux.getModel(), normalizeContext({ messages: [audioMsg, videoMsg] }))
			.result();
		expect(reply.usage.input).toBeLessThan(100);
	});
});

describe("catalog media modalities", () => {
	it("enables audio and video only for documented first-party provider/API pairs", () => {
		expect(
			Object.values(GOOGLE_MODELS).some((model) => model.input.includes("audio") && model.input.includes("video")),
		).toBe(true);
		expect(
			Object.values(GOOGLE_VERTEX_MODELS).some(
				(model) => model.input.includes("audio") && model.input.includes("video"),
			),
		).toBe(true);
		expect(
			Object.values(GOOGLE_AI_ULTRA_MODELS).every(
				(model) => model.input.includes("audio") && model.input.includes("video"),
			),
		).toBe(true);
		expect(Object.values(OPENAI_MODELS).some((model) => model.input.includes("audio"))).toBe(true);
		expect(Object.values(OPENAI_MODELS).some((model) => model.input.includes("video"))).toBe(true);

		const allowedProviders = new Set(["google", "google-vertex", "google-ai-ultra", "openai"]);
		for (const [providerId, providerModels] of Object.entries(MODELS)) {
			if (allowedProviders.has(providerId)) continue;
			for (const model of Object.values(providerModels)) {
				expect(model.input, `${providerId}/${model.id} (${model.api})`).not.toContain("audio");
				expect(model.input, `${providerId}/${model.id} (${model.api})`).not.toContain("video");
			}
		}

		for (const model of Object.values(AZURE_MODELS)) {
			expect(model.input).not.toContain("audio");
			expect(model.input).not.toContain("video");
		}
		for (const model of Object.values(OPENAI_CODEX_MODELS)) {
			expect(model.input).not.toContain("audio");
			expect(model.input).not.toContain("video");
		}
	});
});
