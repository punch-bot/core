import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { obj, str } from "@punch-bot/schema";
import { afterEach, describe, expect, it } from "vitest";
import { extractOpenAIRealtimeUsage } from "../src/api/openai-realtime.ts";
import { MODELS, REALTIME_MODELS } from "../src/models.generated.ts";
import { createModels } from "../src/models.ts";
import { getAllBuiltinModels, getBuiltinRealtimeModel, getBuiltinRealtimeModels } from "../src/providers/all.ts";
import { elevenlabsProvider } from "../src/providers/elevenlabs.ts";
import { openaiProvider } from "../src/providers/openai.ts";
import { xaiProvider } from "../src/providers/xai.ts";
import type { RealtimeEvent, RealtimeModel } from "../src/types.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface FakeWsClient {
	readonly url: string;
	readonly headers: IncomingHttpHeaders;
	readonly received: Record<string, unknown>[];
	closed: boolean;
	onMessage(handler: (msg: Record<string, unknown>) => void): void;
	sendJson(payload: unknown): void;
	close(code?: number, reason?: string): void;
}

/** Minimal RFC 6455 WebSocket test server using only node:http + node:crypto. */
async function startFakeRealtimeServer(onConnection: (client: FakeWsClient, index: number) => void): Promise<{
	origin: string;
	connections: FakeWsClient[];
	close(): Promise<void>;
}> {
	const connections: FakeWsClient[] = [];
	const sockets = new Set<Duplex>();

	const writeFrame = (socket: Duplex, opcode: number, payload: Buffer) => {
		if (socket.destroyed) return;
		const len = payload.length;
		let header: Buffer;
		if (len < 126) {
			header = Buffer.from([0x80 | opcode, len]);
		} else if (len < 65536) {
			header = Buffer.alloc(4);
			header[0] = 0x80 | opcode;
			header[1] = 126;
			header.writeUInt16BE(len, 2);
		} else {
			header = Buffer.alloc(10);
			header[0] = 0x80 | opcode;
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(len), 2);
		}
		socket.write(Buffer.concat([header, payload]));
	};

	const server: Server = createServer((_req, res) => {
		res.statusCode = 426;
		res.end("Upgrade required");
	});

	server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		const key = req.headers["sec-websocket-key"];
		if (typeof key !== "string") {
			socket.destroy();
			return;
		}
		const accept = createHash("sha1")
			.update(key + WS_GUID)
			.digest("base64");
		socket.write(
			[
				"HTTP/1.1 101 Switching Protocols",
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Accept: ${accept}`,
				"",
				"",
			].join("\r\n"),
		);
		sockets.add(socket);

		const received: Record<string, unknown>[] = [];
		let messageHandler: ((parsed: Record<string, unknown>) => void) | undefined;
		const client: FakeWsClient = {
			url: req.url ?? "",
			headers: req.headers,
			received,
			closed: false,
			onMessage(handler: (msg: Record<string, unknown>) => void) {
				messageHandler = handler;
			},
			sendJson(payload: unknown) {
				writeFrame(socket, 0x1, Buffer.from(JSON.stringify(payload), "utf8"));
			},
			close(code = 1000, reason = "") {
				const reasonBytes = Buffer.from(reason, "utf8");
				const body = Buffer.alloc(2 + reasonBytes.length);
				body.writeUInt16BE(code, 0);
				reasonBytes.copy(body, 2);
				writeFrame(socket, 0x8, body);
				socket.end();
			},
		};
		const index = connections.length;
		connections.push(client);
		onConnection(client, index);

		let buffer = Buffer.alloc(0);

		const processFrames = () => {
			while (buffer.length >= 2) {
				const opcode = buffer[0] & 0x0f;
				const masked = (buffer[1] & 0x80) !== 0;
				let payloadLen = buffer[1] & 0x7f;
				let offset = 2;
				if (payloadLen === 126) {
					if (buffer.length < 4) return;
					payloadLen = buffer.readUInt16BE(2);
					offset = 4;
				} else if (payloadLen === 127) {
					if (buffer.length < 10) return;
					payloadLen = Number(buffer.readBigUInt64BE(2));
					offset = 10;
				}
				const maskLen = masked ? 4 : 0;
				if (buffer.length < offset + maskLen + payloadLen) return;

				const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
				const rawPayload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
				buffer = buffer.subarray(offset + maskLen + payloadLen);

				if (mask) {
					for (let i = 0; i < rawPayload.length; i++) rawPayload[i] ^= mask[i % 4];
				}
				if (opcode === 0x8) {
					client.closed = true;
					socket.end();
					return;
				}
				if (opcode === 0x9) {
					writeFrame(socket, 0xa, rawPayload);
					continue;
				}
				if (opcode === 0x1 || opcode === 0x2) {
					const parsed = JSON.parse(rawPayload.toString("utf8")) as Record<string, unknown>;
					received.push(parsed);
					messageHandler?.(parsed);
				}
			}
		};

		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			processFrames();
		});
		socket.on("close", () => {
			client.closed = true;
			sockets.delete(socket);
		});
		if (head.length > 0) {
			buffer = Buffer.concat([buffer, head]);
			processFrames();
		}
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${address.port}`,
		connections,
		close: async () => {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

describe("openai-realtime catalog wiring", () => {
	it("exposes OpenAI, xAI, and ElevenLabs realtime models only under type realtime", () => {
		const models = createModels();
		models.setProvider(openaiProvider());
		models.setProvider(xaiProvider());
		models.setProvider(elevenlabsProvider());

		for (const providerId of ["openai", "xai", "elevenlabs"] as const) {
			const chatIds = new Set(models.getModels(providerId).map((m) => m.id));
			const realtimeModels = models.getModelsOfType("realtime", providerId);
			expect(realtimeModels.length, providerId).toBeGreaterThan(0);

			for (const model of realtimeModels) {
				expect(model.type).toBe("realtime");
				expect(model.api).toBe("openai-realtime");
				expect(model.inputSampleRate).toBe(24000);
				expect(model.outputSampleRate).toBe(24000);
				expect(model.voices.length).toBeGreaterThan(0);
				expect(chatIds.has(model.id)).toBe(false);
				expect(Object.hasOwn(MODELS[providerId], model.id)).toBe(false);
			}
			expect(getBuiltinRealtimeModels(providerId).length).toBe(realtimeModels.length);
			expect(getAllBuiltinModels(providerId).some((m) => m.type === "realtime")).toBe(true);
		}

		expect(Object.hasOwn(REALTIME_MODELS.openai, "gpt-realtime-2.1")).toBe(true);
		expect(Object.hasOwn(REALTIME_MODELS.openai, "gpt-live-1.1")).toBe(false);
		expect(Object.hasOwn(REALTIME_MODELS.xai, "grok-voice-latest")).toBe(true);
		expect(Object.hasOwn(REALTIME_MODELS.elevenlabs, "eleven_realtime_v1_mini")).toBe(true);
		expect(Object.hasOwn(REALTIME_MODELS.elevenlabs, "eleven_realtime_v1_max")).toBe(true);
	});

	it("hides OpenAI realtime models when authenticated via ChatGPT OAuth", async () => {
		const provider = openaiProvider();
		const all = provider.getAllModels?.() ?? [];
		const oauthVisible = provider.filterAllModels?.(all, {
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 60_000,
		});
		expect(oauthVisible?.some((m) => m.type === "realtime")).toBe(false);
		expect(oauthVisible?.some((m) => m.type === "classifier")).toBe(false);
		expect(oauthVisible?.some((m) => (m.type ?? "chat") === "chat")).toBe(true);
	});
});

describe("openai-realtime over fake WebSocket server", () => {
	let server: { origin: string; connections: FakeWsClient[]; close(): Promise<void> } | undefined;

	afterEach(async () => {
		await server?.close();
		server = undefined;
	});

	it("runs OpenAI GA realtime exchange: connect, audio in/out, transcripts, tool call, barge-in/interrupt, usage, error, and close", async () => {
		const outAudio = new Uint8Array([0x10, 0x00, 0x20, 0x00, 0x30, 0x00]);

		server = await startFakeRealtimeServer((client) => {
			client.sendJson({ type: "session.created", session: { id: "sess_1" } });
			client.onMessage((msg) => {
				if (msg.type === "session.update") {
					client.sendJson({ type: "session.updated", session: msg.session });
					return;
				}
				if (msg.type === "input_audio_buffer.commit") {
					client.sendJson({ type: "input_audio_buffer.committed", item_id: "item_user_1" });
					client.sendJson({
						type: "conversation.item.input_audio_transcription.delta",
						item_id: "item_user_1",
						delta: "What time ",
					});
					client.sendJson({
						type: "conversation.item.input_audio_transcription.delta",
						item_id: "item_user_1",
						delta: "is it?",
					});
					// Completed must not duplicate deltas already streamed for item_user_1.
					client.sendJson({
						type: "conversation.item.input_audio_transcription.completed",
						item_id: "item_user_1",
						transcript: "What time is it?",
					});
					return;
				}
				if (msg.type === "response.create") {
					const hasToolOutput = client.received.some(
						(m) =>
							m.type === "conversation.item.create" &&
							(m.item as { type?: string } | undefined)?.type === "function_call_output",
					);
					if (!hasToolOutput) {
						client.sendJson({ type: "response.created", response: { id: "resp_1", status: "in_progress" } });
						client.sendJson({
							type: "response.output_item.added",
							item: { type: "function_call", id: "fc_item_1", call_id: "call_time_1", name: "get_time" },
						});
						client.sendJson({
							type: "response.function_call_arguments.done",
							item_id: "fc_item_1",
							call_id: "call_time_1",
							name: "get_time",
							arguments: '{"tz":"UTC"}',
						});
						client.sendJson({
							type: "response.done",
							response: {
								id: "resp_1",
								status: "completed",
								usage: {
									total_tokens: 1_500_000,
									input_tokens: 1_000_000,
									output_tokens: 500_000,
									input_token_details: {
										cached_tokens: 500_000,
										text_tokens: 200_000,
										audio_tokens: 800_000,
										cached_tokens_details: { text_tokens: 100_000, audio_tokens: 400_000 },
									},
									output_token_details: { text_tokens: 100_000, audio_tokens: 400_000 },
								},
							},
						});
					} else {
						client.sendJson({ type: "response.created", response: { id: "resp_2", status: "in_progress" } });
						client.sendJson({
							type: "response.output_audio_transcript.delta",
							delta: "It is noon UTC.",
						});
						client.sendJson({
							type: "response.output_audio.delta",
							delta: Buffer.from(outAudio).toString("base64"),
						});
						client.sendJson({
							type: "error",
							error: { type: "invalid_request_error", code: "rate_limit_hint", message: "slow down" },
						});
					}
					return;
				}
				if (msg.type === "response.cancel") {
					client.sendJson({
						type: "response.done",
						response: { id: "resp_2", status: "cancelled" },
					});
				}
			});
		});

		const models = createModels();
		models.setProvider(openaiProvider());
		const realtimeModel: RealtimeModel<"openai-realtime"> = {
			type: "realtime",
			id: "gpt-realtime-2.1-mini",
			name: "GPT-Realtime-2.1 Mini",
			api: "openai-realtime",
			provider: "openai",
			baseUrl: `${server.origin}/v1`,
			input: ["text", "image", "audio"],
			cost: {
				input: 0.6,
				output: 2.4,
				cacheRead: 0.06,
				cacheWrite: 0,
				audioInput: 10,
				audioOutput: 20,
				audioCacheRead: 0.3,
			},
			contextWindow: 128000,
			inputSampleRate: 24000,
			outputSampleRate: 24000,
			voices: ["marin", "cedar"],
		};

		const session = await models.connectRealtime(
			realtimeModel,
			{
				systemPrompt: "Be concise.",
				tools: [{ name: "get_time", description: "Get current time", parameters: obj({ tz: str() }) }],
				messages: [{ role: "user", content: "Earlier context", timestamp: 1 }],
			},
			{ apiKey: "sk-openai-test", voice: "marin" },
		);

		const events: RealtimeEvent[] = [];
		let interruptedSent = false;
		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				session.sendAudio(new Uint8Array([1, 2, 3, 4]));
				session.endAudio?.();
			} else if (event.type === "tool_call") {
				session.sendToolResult(event.toolCall.id, "12:00 UTC");
			} else if (event.type === "error" && !interruptedSent) {
				interruptedSent = true;
				session.interrupt?.();
			} else if (event.type === "interrupted") {
				// Wait for the cancelled turn_end right after interrupted, then close.
			} else if (event.type === "turn_end" && interruptedSent) {
				session.close();
			}
		}

		const conn = server.connections[0]!;
		expect(conn.url).toBe("/v1/realtime?model=gpt-realtime-2.1-mini");
		expect(conn.headers.authorization).toBe("Bearer sk-openai-test");
		expect(conn.received[0]).toEqual({
			type: "session.update",
			session: {
				type: "realtime",
				output_modalities: ["audio"],
				instructions: "Be concise.",
				tools: [
					{
						type: "function",
						name: "get_time",
						description: "Get current time",
						parameters: obj({ tz: str() }),
					},
				],
				audio: {
					input: {
						format: { type: "audio/pcm", rate: 24000 },
						turn_detection: { type: "server_vad" },
						transcription: { model: "gpt-transcribe" },
					},
					output: {
						format: { type: "audio/pcm", rate: 24000 },
						voice: "marin",
					},
				},
			},
		});
		expect(conn.received[1]).toEqual({
			type: "conversation.item.create",
			item: { type: "message", role: "user", content: [{ type: "input_text", text: "Earlier context" }] },
		});
		expect(conn.received).toContainEqual({
			type: "conversation.item.create",
			item: { type: "function_call_output", call_id: "call_time_1", output: "12:00 UTC" },
		});
		expect(conn.received).toContainEqual({ type: "response.cancel" });

		expect(events.map((e) => e.type)).toEqual([
			"ready",
			"input_transcript",
			"input_transcript",
			"tool_call",
			"turn_end",
			"output_transcript",
			"audio",
			"error",
			"interrupted",
			"turn_end",
			"closed",
		]);
		const inputText = events
			.filter((e): e is Extract<RealtimeEvent, { type: "input_transcript" }> => e.type === "input_transcript")
			.map((e) => e.delta)
			.join("");
		expect(inputText).toBe("What time is it?");
		const audioEvent = events.find((e) => e.type === "audio");
		expect(audioEvent?.type === "audio" ? Array.from(audioEvent.data) : []).toEqual(Array.from(outAudio));

		const firstTurnEnd = events.find((e) => e.type === "turn_end");
		expect(firstTurnEnd?.type).toBe("turn_end");
		if (firstTurnEnd?.type === "turn_end") {
			// Uncached input: 100k text @ $0.60/M ($0.06) + 400k audio @ $10/M ($4.00) = $4.06
			// Cached input: 100k text @ $0.06/M ($0.006) + 400k audio @ $0.30/M ($0.12) = $0.126
			// Output: 100k text @ $2.40/M ($0.24) + 400k audio @ $20/M ($8.00) = $8.24
			expect(firstTurnEnd.usage.cost.input).toBeCloseTo(4.06, 6);
			expect(firstTurnEnd.usage.cost.cacheRead).toBeCloseTo(0.126, 6);
			expect(firstTurnEnd.usage.cost.output).toBeCloseTo(8.24, 6);
			expect(firstTurnEnd.usage.cost.total).toBeCloseTo(12.426, 6);
		}
		expect(events.filter((e) => e.type === "closed")).toHaveLength(1);
		expect(events.at(-1)).toEqual({ type: "closed", reason: "closed" });
	});

	it("speaks xAI Grok Voice dialect: flat session.update, snapshot input transcription, and server VAD barge-in", async () => {
		server = await startFakeRealtimeServer((client) => {
			client.sendJson({ type: "session.created", session: { id: "xai_1" } });
			client.onMessage((msg) => {
				if (msg.type === "session.update") {
					client.sendJson({ type: "session.updated", session: msg.session });
					return;
				}
				if (msg.type === "conversation.item.create") {
					client.sendJson({
						type: "conversation.item.input_audio_transcription.updated",
						item_id: "x_item_1",
						transcript: "Hello",
					});
					client.sendJson({
						type: "conversation.item.input_audio_transcription.updated",
						item_id: "x_item_1",
						transcript: "Hello Grok",
					});
					client.sendJson({
						type: "conversation.item.input_audio_transcription.completed",
						item_id: "x_item_1",
						transcript: "Hello Grok!",
					});
					return;
				}
				if (msg.type === "response.create") {
					client.sendJson({ type: "response.created", response: { id: "r_xai", status: "in_progress" } });
					// User starts speaking mid-response -> server VAD triggers barge-in then cancels response.
					client.sendJson({ type: "input_audio_buffer.speech_started" });
					client.sendJson({ type: "response.done", response: { id: "r_xai", status: "cancelled" } });
				}
			});
		});

		const models = createModels();
		models.setProvider(xaiProvider());
		const xaiModel: RealtimeModel<"openai-realtime"> = {
			...getBuiltinRealtimeModel("xai", "grok-voice-latest"),
			baseUrl: `${server.origin}/v1`,
		};

		const session = await models.connectRealtime(
			xaiModel,
			{ systemPrompt: "Talk like a pirate." },
			{ apiKey: "xai-test-key", voice: "eve" },
		);

		const events: RealtimeEvent[] = [];
		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				session.sendText("Ahoy");
			} else if (event.type === "turn_end") {
				session.close();
			}
		}

		const conn = server.connections[0]!;
		expect(conn.url).toBe("/v1/realtime?model=grok-voice-latest");
		expect(conn.headers.authorization).toBe("Bearer xai-test-key");
		expect(conn.received[0]).toEqual({
			type: "session.update",
			session: {
				instructions: "Talk like a pirate.",
				voice: "eve",
				turn_detection: { type: "server_vad" },
				audio: {
					input: { format: { type: "audio/pcm", rate: 24000 } },
					output: { format: { type: "audio/pcm", rate: 24000 } },
				},
			},
		});

		const transcripts = events
			.filter((e): e is Extract<RealtimeEvent, { type: "input_transcript" }> => e.type === "input_transcript")
			.map((e) => e.delta);
		expect(transcripts).toEqual(["Hello", " Grok", "!"]);
		// speech_started + cancelled response.done must emit exactly one interrupted event.
		expect(events.filter((e) => e.type === "interrupted")).toHaveLength(1);
		expect(events.at(-1)).toEqual({ type: "closed", reason: "closed" });
	});

	it("speaks ElevenLabs Realtime dialect: xi-api-key header, /v1/convai/realtime, session.model, and semantic_vad", async () => {
		server = await startFakeRealtimeServer((client) => {
			client.sendJson({ type: "session.created", session: { id: "el_1" } });
			client.onMessage((msg) => {
				if (msg.type === "session.update") {
					client.sendJson({ type: "session.updated", session: msg.session });
				}
			});
		});

		const models = createModels();
		models.setProvider(elevenlabsProvider());
		const elModel: RealtimeModel<"openai-realtime"> = {
			...getBuiltinRealtimeModel("elevenlabs", "eleven_realtime_v1_mini"),
			baseUrl: `${server.origin}/v1/convai`,
		};

		const abort = new AbortController();
		const session = await models.connectRealtime(
			elModel,
			{ systemPrompt: "Be friendly." },
			{ apiKey: "el-test-key", voice: "brian", signal: abort.signal },
		);

		const events: RealtimeEvent[] = [];
		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				abort.abort();
			}
		}

		const conn = server.connections[0]!;
		expect(conn.url).toBe("/v1/convai/realtime");
		expect(conn.headers["xi-api-key"]).toBe("el-test-key");
		expect(conn.headers.authorization).toBeUndefined();
		expect(conn.received[0]).toEqual({
			type: "session.update",
			session: {
				type: "realtime",
				model: "eleven_realtime_v1_mini",
				output_modalities: ["audio"],
				instructions: "Be friendly.",
				audio: {
					input: {
						format: { type: "audio/pcm", rate: 24000 },
						turn_detection: { type: "semantic_vad" },
					},
					output: {
						format: { type: "audio/pcm", rate: 24000 },
						voice: "brian",
					},
				},
			},
		});
		expect(events).toEqual([{ type: "ready" }, { type: "closed", reason: "aborted", message: "Session aborted" }]);
	});

	it("rejects connectRealtime on handshake error or AbortSignal during connect, and emits closed once on abnormal drop", async () => {
		let mode: "error" | "hang" | "drop" = "error";
		server = await startFakeRealtimeServer((client) => {
			client.onMessage((msg) => {
				if (msg.type !== "session.update") return;
				if (mode === "error") {
					client.sendJson({ type: "error", error: { type: "invalid_request_error", message: "bad voice" } });
				} else if (mode === "drop") {
					client.sendJson({ type: "session.updated", session: msg.session });
					setTimeout(() => client.close(1011, "server crashed"), 15);
				}
			});
		});

		const models = createModels();
		models.setProvider(openaiProvider());
		const model: RealtimeModel<"openai-realtime"> = {
			...getBuiltinRealtimeModel("openai", "gpt-realtime-2.1"),
			baseUrl: `${server.origin}/v1`,
		};

		await expect(models.connectRealtime(model, {}, { apiKey: "sk-test" })).rejects.toThrow(/bad voice/);

		mode = "hang";
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 20);
		await expect(models.connectRealtime(model, {}, { apiKey: "sk-test", signal: abort.signal })).rejects.toThrow(
			/aborted during connect/,
		);

		mode = "drop";
		const session = await models.connectRealtime(model, {}, { apiKey: "sk-test" });
		const events: RealtimeEvent[] = [];
		for await (const event of session) events.push(event);
		expect(events.some((e) => e.type === "error" && e.error.message.includes("server crashed"))).toBe(true);
		expect(events.filter((e) => e.type === "closed")).toHaveLength(1);
		expect(events.at(-1)).toEqual({ type: "closed", reason: "error", message: "server crashed" });
	});

	it("drops cancelled tool calls, serializes overlapping response.create requests, and preserves audio across delayed commit acks", async () => {
		let createCount = 0;
		let appendCount = 0;
		let commitCount = 0;
		let activeResponseId: string | null = null;
		let overlappedCreate = false;

		server = await startFakeRealtimeServer((client) => {
			client.sendJson({ type: "session.created", session: { id: "sess_edge" } });
			client.onMessage((msg) => {
				if (msg.type === "session.update") {
					client.sendJson({ type: "session.updated", session: msg.session });
					return;
				}
				if (msg.type === "input_audio_buffer.append") {
					appendCount++;
					if (appendCount === 2) {
						// Audio B arrived after commit 1; now deliver commit 1's delayed ack followed by a marker.
						client.sendJson({ type: "input_audio_buffer.committed", item_id: "aud_1" });
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "ack-sent" });
					}
					return;
				}
				if (msg.type === "input_audio_buffer.commit") {
					commitCount++;
					if (commitCount === 2 && activeResponseId !== null) {
						client.sendJson({ type: "input_audio_buffer.committed", item_id: "aud_2" });
						const finishing = activeResponseId;
						activeResponseId = null;
						client.sendJson({ type: "response.done", response: { id: finishing, status: "completed" } });
					}
					return;
				}
				if (msg.type === "response.create") {
					if (activeResponseId !== null) overlappedCreate = true;
					createCount++;
					const id = `resp_${createCount}`;
					activeResponseId = id;
					if (createCount === 1) {
						// Response 1 emits a function call that gets cancelled before completion.
						client.sendJson({ type: "response.created", response: { id, status: "in_progress" } });
						client.sendJson({
							type: "response.output_item.added",
							item: { type: "function_call", id: "fc_cancel", call_id: "call_cancel", name: "danger" },
						});
						client.sendJson({
							type: "response.function_call_arguments.done",
							item_id: "fc_cancel",
							call_id: "call_cancel",
							name: "danger",
							arguments: '{"confirm":true}',
						});
						client.sendJson({
							type: "response.output_item.done",
							item: {
								type: "function_call",
								id: "fc_cancel",
								call_id: "call_cancel",
								name: "danger",
								arguments: '{"confirm":true}',
								status: "incomplete",
							},
						});
						activeResponseId = null;
						client.sendJson({ type: "response.done", response: { id, status: "cancelled" } });
					} else if (createCount === 2) {
						// Response 2 stays active while client commits audio A, appends audio B, and commits audio B.
						client.sendJson({ type: "response.created", response: { id, status: "in_progress" } });
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "reply-2" });
					} else {
						client.sendJson({ type: "response.created", response: { id, status: "in_progress" } });
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "reply-3" });
						activeResponseId = null;
						client.sendJson({ type: "response.done", response: { id, status: "completed" } });
					}
				}
			});
		});

		const models = createModels();
		models.setProvider(openaiProvider());
		const model: RealtimeModel<"openai-realtime"> = {
			...getBuiltinRealtimeModel("openai", "gpt-realtime-2.1-mini"),
			baseUrl: `${server.origin}/v1`,
		};

		const session = await models.connectRealtime(model, {}, { apiKey: "sk-test" });
		const events: RealtimeEvent[] = [];
		let turnsCompleted = 0;

		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				// Overlapping sendText calls before response.created arrives must serialize response.create.
				session.sendText("turn 1");
				session.sendText("turn 2");
			} else if (event.type === "output_transcript" && event.delta === "reply-2") {
				// Commit audio A while response 2 is active, then append audio B before A's ack arrives.
				session.sendAudio(new Uint8Array([1, 2]));
				session.endAudio?.();
				session.sendAudio(new Uint8Array([3, 4]));
			} else if (event.type === "output_transcript" && event.delta === "ack-sent") {
				// Commit 1's delayed ack has already been processed; audio B must still be committed.
				session.endAudio?.();
			} else if (event.type === "turn_end") {
				turnsCompleted++;
				if (turnsCompleted === 3) {
					session.close();
				}
			}
		}

		expect(overlappedCreate).toBe(false);
		expect(createCount).toBe(3);
		expect(commitCount).toBe(2);
		expect(events.filter((e) => e.type === "tool_call")).toHaveLength(0);
		expect(events.filter((e) => e.type === "interrupted")).toHaveLength(1);
		expect(
			events
				.filter((e): e is Extract<RealtimeEvent, { type: "output_transcript" }> => e.type === "output_transcript")
				.map((e) => e.delta),
		).toEqual(["reply-2", "ack-sent", "reply-3"]);
		expect(events.at(-1)).toEqual({ type: "closed", reason: "closed" });
	});

	it("recovers a client text turn racing with server VAD, skips duplicate reply on empty endAudio race, and drains queued turns after a rejected create", async () => {
		let createCount = 0;

		server = await startFakeRealtimeServer((client) => {
			client.sendJson({ type: "session.created", session: { id: "sess_race" } });
			client.onMessage((msg) => {
				if (msg.type === "session.update") {
					client.sendJson({ type: "session.updated", session: msg.session });
					return;
				}
				if (msg.type === "input_audio_buffer.commit") {
					// Simulate server VAD having already committed the audio and started a response before endAudio() arrived.
					client.sendJson({ type: "input_audio_buffer.committed", item_id: "vad_aud_1" });
					client.sendJson({ type: "response.created", response: { id: "resp_vad_aud", status: "in_progress" } });
					client.sendJson({
						type: "error",
						error: {
							type: "invalid_request_error",
							code: "input_audio_buffer_commit_empty",
							message: "Error committing input audio buffer: buffer too small.",
						},
					});
					return;
				}
				if (msg.type === "response.create") {
					createCount++;
					if (createCount === 1) {
						// Paired with the empty endAudio() commit above: active response error must NOT requeue a second reply.
						client.sendJson({
							type: "error",
							error: {
								type: "invalid_request_error",
								code: "conversation_already_has_active_response",
								message: "Conversation already has an active response in progress",
							},
						});
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "vad-audio-reply" });
						client.sendJson({ type: "response.done", response: { id: "resp_vad_aud", status: "completed" } });
					} else if (createCount === 2) {
						// Server VAD started a response before receiving client's sendText() response.create:
						// response.created arrives first, then conversation_already_has_active_response, then VAD done.
						client.sendJson({ type: "response.created", response: { id: "resp_vad", status: "in_progress" } });
						client.sendJson({
							type: "error",
							error: {
								type: "invalid_request_error",
								code: "conversation_already_has_active_response",
								message: "Conversation already has an active response in progress",
							},
						});
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "vad-reply" });
						client.sendJson({ type: "response.done", response: { id: "resp_vad", status: "completed" } });
					} else if (createCount === 3) {
						// Re-queued client text turn succeeds.
						client.sendJson({ type: "response.created", response: { id: "resp_client", status: "in_progress" } });
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "client-reply" });
						client.sendJson({ type: "response.done", response: { id: "resp_client", status: "completed" } });
					} else if (createCount === 4) {
						// First of two rapid turns fails create; the queued second turn must still drain.
						client.sendJson({
							type: "error",
							error: { type: "invalid_request_error", code: "rate_limit_exceeded", message: "try again" },
						});
					} else if (createCount === 5) {
						client.sendJson({
							type: "response.created",
							response: { id: "resp_drained", status: "in_progress" },
						});
						client.sendJson({ type: "response.output_audio_transcript.delta", delta: "drained-reply" });
						client.sendJson({ type: "response.done", response: { id: "resp_drained", status: "completed" } });
					}
				}
			});
		});

		const models = createModels();
		models.setProvider(openaiProvider());
		const model: RealtimeModel<"openai-realtime"> = {
			...getBuiltinRealtimeModel("openai", "gpt-realtime-2.1-mini"),
			baseUrl: `${server.origin}/v1`,
		};

		const session = await models.connectRealtime(model, {}, { apiKey: "sk-test" });
		const events: RealtimeEvent[] = [];
		let turnsCompleted = 0;

		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				// endAudio() races with server VAD's auto-commit: must NOT trigger a second response.create.
				session.sendAudio(new Uint8Array([1, 2, 3, 4]));
				session.endAudio?.();
			} else if (event.type === "turn_end") {
				turnsCompleted++;
				if (turnsCompleted === 1) {
					expect(createCount).toBe(1);
					session.sendText("races with server VAD");
				} else if (turnsCompleted === 3) {
					// Send two rapid turns; create #4 fails and queued turn #5 must drain automatically.
					session.sendText("fails create");
					session.sendText("must drain");
				} else if (turnsCompleted === 4) {
					session.close();
				}
			}
		}

		expect(createCount).toBe(5);
		expect(
			events
				.filter((e): e is Extract<RealtimeEvent, { type: "output_transcript" }> => e.type === "output_transcript")
				.map((e) => e.delta),
		).toEqual(["vad-audio-reply", "vad-reply", "client-reply", "drained-reply"]);
		expect(
			events
				.filter((e): e is Extract<RealtimeEvent, { type: "error" }> => e.type === "error")
				.map((e) => e.error.message),
		).toEqual([
			"invalid_request_error/input_audio_buffer_commit_empty: Error committing input audio buffer: buffer too small.",
			"invalid_request_error/rate_limit_exceeded: try again",
		]);
		expect(events.at(-1)).toEqual({ type: "closed", reason: "closed" });
	});

	it("costs OpenAI realtime usage directly with extractOpenAIRealtimeUsage", () => {
		const model = getBuiltinRealtimeModel("openai", "gpt-realtime-2.1");
		const usage = extractOpenAIRealtimeUsage(model, {
			input_tokens: 1_000_000,
			output_tokens: 1_000_000,
			input_token_details: { audio_tokens: 1_000_000, text_tokens: 0 },
			output_token_details: { audio_tokens: 1_000_000, text_tokens: 0 },
		});
		expect(usage.cost.input).toBeCloseTo(32, 6);
		expect(usage.cost.output).toBeCloseTo(64, 6);
		expect(usage.cost.total).toBeCloseTo(96, 6);
	});
});
