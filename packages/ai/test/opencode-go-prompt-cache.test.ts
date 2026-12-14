import type Anthropic from "@anthropic-ai/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeOpencodeModel } from "../catalog/providers/opencode.ts";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { normalizeContext } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

interface CapturedCompletionsParams {
	model: string;
	messages: Array<{
		role: string;
		content: string | Array<{ type: string; text?: string; cache_control?: { type: string; ttl?: string } }> | null;
	}>;
	tools?: Array<{ type: string; cache_control?: { type: string; ttl?: string } }>;
	prompt_cache_key?: string;
	prompt_cache_retention?: string;
}

interface CapturedResponsesParams {
	model: string;
	prompt_cache_key?: string;
	prompt_cache_retention?: string;
}

const mockState = vi.hoisted(() => ({
	completionsParams: undefined as CapturedCompletionsParams | undefined,
	completionsUsage: {
		prompt_tokens: 210_000,
		completion_tokens: 50,
		prompt_tokens_details: { cached_tokens: 0 },
	} as Record<string, unknown>,
	responsesParams: undefined as CapturedResponsesParams | undefined,
	responsesUsage: {
		input_tokens: 210_000,
		output_tokens: 20,
		total_tokens: 210_020,
		input_tokens_details: { cached_tokens: 180_000 },
		output_tokens_details: { reasoning_tokens: 0 },
	} as Record<string, unknown>,
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: (params: CapturedCompletionsParams) => {
					mockState.completionsParams = params;
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								id: "chatcmpl-ocgo",
								choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
								usage: mockState.completionsUsage,
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
		responses = {
			create: (params: CapturedResponsesParams) => {
				mockState.responsesParams = params;
				const stream = {
					async *[Symbol.asyncIterator]() {
						yield {
							type: "response.completed",
							response: {
								id: "resp-ocgo",
								status: "completed",
								output: [
									{
										type: "message",
										id: "msg-1",
										role: "assistant",
										status: "completed",
										content: [{ type: "output_text", text: "ok", annotations: [] }],
									},
								],
								usage: mockState.responsesUsage,
							},
						};
					},
				};
				const promise = Promise.resolve(stream) as Promise<typeof stream> & {
					withResponse: () => Promise<{
						data: typeof stream;
						response: { status: number; headers: Headers };
					}>;
				};
				promise.withResponse = async () => ({
					data: stream,
					response: { status: 200, headers: new Headers() },
				});
				return promise;
			},
		};
	}

	return { default: FakeOpenAI };
});

function createCompletionsModel(
	id: string,
	overrides: Partial<Model<"openai-completions">> = {},
): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "opencode-go",
		baseUrl: "https://opencode.ai/inference/go/openai/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
		contextWindow: 262_144,
		maxTokens: 16_384,
		...overrides,
	};
}

function createAnthropicModel(id: string): Model<"anthropic-messages"> {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider: "opencode-go",
		baseUrl: "https://opencode.ai/inference/go/anthropic",
		reasoning: false,
		input: ["text"],
		cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 16_384,
	};
}

function createResponsesModel(id: string): Model<"openai-responses"> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider: "opencode-go",
		baseUrl: "https://opencode.ai/inference/go/openai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
		contextWindow: 400_000,
		maxTokens: 32_768,
	};
}

function sampleContext() {
	return normalizeContext({
		systemPrompt: "You are a helpful assistant.",
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
		tools: [
			{
				name: "read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
			},
		],
	});
}

function createSseResponse(events: Array<{ event: string; data: string }>): Response {
	const body = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n`).join("\n");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("OpenCode Go 1h prompt caching", () => {
	const originalRetention = process.env.PI_CACHE_RETENTION;

	beforeEach(() => {
		mockState.completionsParams = undefined;
		mockState.responsesParams = undefined;
		mockState.responsesUsage = {
			input_tokens: 210_000,
			output_tokens: 20,
			total_tokens: 210_020,
			input_tokens_details: { cached_tokens: 180_000 },
			output_tokens_details: { reasoning_tokens: 0 },
		};
		mockState.completionsUsage = {
			prompt_tokens: 210_000,
			completion_tokens: 50,
			prompt_tokens_details: { cached_tokens: 0 },
		};
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		if (originalRetention === undefined) {
			delete process.env.PI_CACHE_RETENTION;
		} else {
			process.env.PI_CACHE_RETENTION = originalRetention;
		}
	});

	it("stamps 1h cache_control, prompt_cache_key, and 24h retention on non-GLM completions with PI_CACHE_RETENTION=long", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		mockState.completionsUsage = {
			prompt_tokens: 210_000,
			completion_tokens: 50,
			prompt_tokens_details: { cached_tokens: 180_000 },
		};

		const model = createCompletionsModel("kimi-k3.1-pro");
		const result = await streamOpenAICompletions(model, sampleContext(), {
			apiKey: "test-key",
			sessionId: "ocgo-session-1",
		}).result();

		const params = mockState.completionsParams!;
		expect(params.prompt_cache_key).toBe("ocgo-session-1");
		expect(params.prompt_cache_retention).toBe("24h");
		expect(Array.isArray(params.messages[0]?.content)).toBe(true);
		expect((params.messages[0]?.content as Array<{ cache_control?: unknown }>)[0]?.cache_control).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
		expect(params.tools?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		const lastMsg = params.messages[params.messages.length - 1];
		expect((lastMsg?.content as Array<{ cache_control?: unknown }>)[0]?.cache_control).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});

		// Uncached prompt tokens count as 1h cache writes without double-billing cost.cacheWrite.
		expect(result.usage.input).toBe(30_000);
		expect(result.usage.cacheRead).toBe(180_000);
		expect(result.usage.cacheWrite).toBe(0);
		expect(result.usage.cacheWrite1h).toBe(30_000);
		expect(result.usage.cost.cacheWrite).toBe(0);
		expect(result.usage.cost.input).toBeCloseTo((30_000 * 2) / 1_000_000, 10);
	});

	it("counts explicit cache_write_tokens as 1h writes on OpenCode Go completions", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		mockState.completionsUsage = {
			prompt_tokens: 210_000,
			completion_tokens: 50,
			prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 205_000 },
		};

		const model = createCompletionsModel("deepseek-v4.1-flash", {
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
		});
		const result = await streamOpenAICompletions(model, sampleContext(), {
			apiKey: "test-key",
			sessionId: "ocgo-session-ds",
		}).result();

		expect(result.usage.cacheWrite).toBe(205_000);
		expect(result.usage.cacheWrite1h).toBe(205_000);
		// Model cost.cacheWrite is 0, so cost calculation does not invent a 2x surcharge.
		expect(result.usage.cost.cacheWrite).toBe(0);
	});

	it("does not mark short or disabled cacheRetention requests as 1h writes", async () => {
		const model = createCompletionsModel("kimi-k3.1-pro");
		const shortResult = await streamOpenAICompletions(model, sampleContext(), {
			apiKey: "test-key",
			sessionId: "ocgo-short",
		}).result();

		expect(mockState.completionsParams?.prompt_cache_key).toBe("ocgo-short");
		expect(mockState.completionsParams?.prompt_cache_retention).toBeUndefined();
		expect(mockState.completionsParams?.tools?.[0]?.cache_control).toEqual({ type: "ephemeral" });
		expect(shortResult.usage.cacheWrite1h).toBeUndefined();

		const noneResult = await streamOpenAICompletions(model, sampleContext(), {
			apiKey: "test-key",
			sessionId: "ocgo-none",
			cacheRetention: "none",
		}).result();

		expect(mockState.completionsParams?.prompt_cache_key).toBeUndefined();
		expect(mockState.completionsParams?.prompt_cache_retention).toBeUndefined();
		expect(mockState.completionsParams?.tools?.[0]?.cache_control).toBeUndefined();
		expect(noneResult.usage.cacheWrite1h).toBeUndefined();
	});

	it("skips cache_control, 24h retention, and 1h write tracking on OpenCode Go GLM models", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		for (const id of ["glm-5.3", "glm-5.3-flash", "glm-5.4", "glm-new"]) {
			const model = createCompletionsModel(id);
			const result = await streamOpenAICompletions(model, sampleContext(), {
				apiKey: "test-key",
				sessionId: "ocgo-glm-session",
			}).result();

			const params = mockState.completionsParams!;
			expect(params.prompt_cache_key).toBeUndefined();
			expect(params.prompt_cache_retention).toBeUndefined();
			expect(typeof params.messages[0]?.content).toBe("string");
			expect(params.tools?.[0]?.cache_control).toBeUndefined();
			const lastMsg = params.messages[params.messages.length - 1];
			expect(typeof lastMsg?.content).toBe("string");
			expect(result.usage.cacheWrite1h).toBeUndefined();
		}
	});

	it("sets catalog compat for OpenCode Go completions while skipping GLM models", () => {
		const kimi = createCompletionsModel("kimi-k3.1-pro");
		finalizeOpencodeModel(kimi);
		expect(kimi.compat).toMatchObject({
			cacheControlFormat: "anthropic",
			promptCacheKeyMode: "enabled",
			supportsLongCacheRetention: true,
		});

		const glm = createCompletionsModel("glm-5.4");
		finalizeOpencodeModel(glm);
		expect(glm.compat?.cacheControlFormat).toBeUndefined();
		expect(glm.compat?.supportsLongCacheRetention).toBe(false);
	});

	it("counts OpenCode Go anthropic-messages 1h writes when cache_creation breakdown is omitted, and respects explicit 0", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		const model = createAnthropicModel("minimax-m3");
		let capturedBody: Record<string, unknown> | undefined;

		const runWithUsage = async (startUsage: Record<string, unknown>, deltaUsage: Record<string, unknown>) => {
			const response = createSseResponse([
				{
					event: "message_start",
					data: JSON.stringify({ type: "message_start", message: { id: "m1", usage: startUsage } }),
				},
				{
					event: "content_block_start",
					data: JSON.stringify({
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					}),
				},
				{
					event: "content_block_delta",
					data: JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "ok" },
					}),
				},
				{ event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
				{
					event: "message_delta",
					data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: deltaUsage }),
				},
				{ event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
			]);
			const client = {
				beta: {
					messages: {
						create: (body: Record<string, unknown>) => {
							capturedBody = body;
							return { asResponse: async () => response };
						},
					},
				},
			} as unknown as Anthropic;
			return streamAnthropic(model, sampleContext(), { client }).result();
		};

		const inferred = await runWithUsage(
			{ input_tokens: 500, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 210_000 },
			{ input_tokens: 500, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 210_000 },
		);
		expect((capturedBody?.system as Array<{ cache_control?: unknown }>)?.[0]?.cache_control).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
		expect(inferred.usage.cacheWrite).toBe(210_000);
		expect(inferred.usage.cacheWrite1h).toBe(210_000);
		expect(inferred.usage.cost.cacheWrite).toBe(0);

		const explicitZero = await runWithUsage(
			{
				input_tokens: 500,
				output_tokens: 0,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 210_000,
				cache_creation: { ephemeral_5m_input_tokens: 210_000, ephemeral_1h_input_tokens: 0 },
			},
			{ input_tokens: 500, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 210_000 },
		);
		expect(explicitZero.usage.cacheWrite1h).toBe(0);
	});

	it("tracks 1h writes on OpenCode Go openai-responses models under PI_CACHE_RETENTION=long", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		const model = createResponsesModel("gpt-6-luna");
		const result = await streamOpenAIResponses(model, sampleContext(), {
			apiKey: "test-key",
			sessionId: "ocgo-responses-session",
		}).result();

		expect(mockState.responsesParams?.prompt_cache_key).toBe("ocgo-responses-session");
		expect(mockState.responsesParams?.prompt_cache_retention).toBe("24h");
		expect(result.usage.input).toBe(30_000);
		expect(result.usage.cacheRead).toBe(180_000);
		expect(result.usage.cacheWrite1h).toBe(30_000);
		expect(result.usage.cost.cacheWrite).toBe(0);
	});

	it("preserves explicit cache_write_tokens: 0 as cacheWrite1h: 0 on OpenCode Go completions and responses", async () => {
		process.env.PI_CACHE_RETENTION = "long";
		mockState.completionsUsage = {
			prompt_tokens: 210_000,
			completion_tokens: 50,
			prompt_tokens_details: { cached_tokens: 180_000, cache_write_tokens: 0 },
		};
		const completionsResult = await streamOpenAICompletions(
			createCompletionsModel("kimi-k3.1-pro"),
			sampleContext(),
			{
				apiKey: "test-key",
				sessionId: "ocgo-explicit-zero-completions",
			},
		).result();
		expect(completionsResult.usage.input).toBe(30_000);
		expect(completionsResult.usage.cacheWrite).toBe(0);
		expect(completionsResult.usage.cacheWrite1h).toBe(0);

		mockState.responsesUsage = {
			input_tokens: 210_000,
			output_tokens: 20,
			total_tokens: 210_020,
			input_tokens_details: { cached_tokens: 180_000, cache_write_tokens: 0 },
			output_tokens_details: { reasoning_tokens: 0 },
		};
		const responsesResult = await streamOpenAIResponses(createResponsesModel("gpt-6-luna"), sampleContext(), {
			apiKey: "test-key",
			sessionId: "ocgo-explicit-zero-responses",
		}).result();
		expect(responsesResult.usage.input).toBe(30_000);
		expect(responsesResult.usage.cacheWrite).toBe(0);
		expect(responsesResult.usage.cacheWrite1h).toBe(0);
	});
});
