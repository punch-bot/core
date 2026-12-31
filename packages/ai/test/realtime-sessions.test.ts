import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { obj, str } from "@punch-bot/schema";
import { afterEach, describe, expect, it } from "vitest";
import { extractLiveUsage } from "../src/api/google-live.ts";
import { MODELS, REALTIME_MODELS } from "../src/models.generated.ts";
import { createModels, ModelsError } from "../src/models.ts";
import { getAllBuiltinModels, getBuiltinRealtimeModels } from "../src/providers/all.ts";
import { fauxRealtimeProvider } from "../src/providers/faux.ts";
import { googleProvider } from "../src/providers/google.ts";
import type { RealtimeEvent, RealtimeModel } from "../src/types.ts";
import { emptyRealtimeUsage } from "../src/utils/realtime-queue.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface FakeWsClient {
	readonly url: string;
	readonly received: unknown[];
	closed: boolean;
	onMessage(handler: (msg: Record<string, unknown>) => void): void;
	sendJson(payload: unknown): void;
	close(code?: number, reason?: string): void;
}

/** Minimal RFC 6455 WebSocket test server using only node:http + node:crypto. */
async function startFakeLiveServer(onConnection: (client: FakeWsClient, index: number) => void): Promise<{
	baseUrl: string;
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

		const received: unknown[] = [];
		let messageHandler: ((parsed: Record<string, unknown>) => void) | undefined;
		const client: FakeWsClient = {
			url: req.url ?? "",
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
		baseUrl: `http://127.0.0.1:${address.port}/v1beta`,
		connections,
		close: async () => {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function onClientMessage(client: FakeWsClient, handler: (msg: Record<string, unknown>) => void): void {
	client.onMessage(handler);
}

describe("realtime model catalog", () => {
	it("exposes Google realtime models only under type realtime and keeps them out of chat lists", () => {
		const models = createModels();
		models.setProvider(googleProvider());

		const chatIds = new Set(models.getModels("google").map((m) => m.id));
		const realtimeModels = models.getModelsOfType("realtime", "google");
		expect(realtimeModels.length).toBeGreaterThan(0);

		for (const model of realtimeModels) {
			expect(model.type).toBe("realtime");
			expect(model.api).toBe("google-live");
			expect(model.inputSampleRate).toBe(16000);
			expect(model.outputSampleRate).toBe(24000);
			expect(model.voices.length).toBeGreaterThan(0);
			expect(chatIds.has(model.id)).toBe(false);
			expect(Object.hasOwn(MODELS.google, model.id)).toBe(false);
		}
		expect(Object.hasOwn(REALTIME_MODELS.google, "gemini-live-duplex-1")).toBe(false);
		expect(getBuiltinRealtimeModels("google").length).toBe(realtimeModels.length);
		expect(getAllBuiltinModels("google").some((m) => m.type === "realtime")).toBe(true);
	});

	it("rejects non-realtime models in connectRealtime and non-chat models in stream", async () => {
		const models = createModels();
		models.setProvider(googleProvider());
		const chatModel = models.getModels("google")[0]!;
		const realtimeModel = models.getModelsOfType("realtime", "google")[0]!;

		await expect(
			models.connectRealtime(chatModel as unknown as RealtimeModel<"google-live">, {}, { apiKey: "test" }),
		).rejects.toThrow(ModelsError);

		const badStream = await models
			.stream(realtimeModel as unknown as typeof chatModel, { messages: [] }, { apiKey: "test" })
			.result();
		expect(badStream.stopReason).toBe("error");
	});
});

describe("fauxRealtimeProvider", () => {
	it("runs a scripted exchange and enforces exactly one terminal closed event", async () => {
		const faux = fauxRealtimeProvider();
		const models = createModels();
		models.setProvider(faux.provider);

		let releaseScript!: () => void;
		const scriptGate = new Promise<void>((resolve) => {
			releaseScript = resolve;
		});
		const controllerPromise = new Promise<void>((resolve) => {
			faux.setOnConnect((ctrl) => {
				void scriptGate.then(() => {
					ctrl.emit({ type: "input_transcript", delta: "hello" });
					ctrl.emit({
						type: "tool_call",
						toolCall: { type: "toolCall", id: "tc-1", name: "lookup", arguments: { q: "weather" } },
					});
					ctrl.emit({ type: "output_transcript", delta: "It is sunny." });
					ctrl.emit({ type: "audio", data: new Uint8Array([1, 2, 3, 4]) });
					ctrl.emit({ type: "turn_end", usage: emptyRealtimeUsage() });
					ctrl.close("closed");
					// Post-close events must never be emitted.
					ctrl.emit({ type: "output_transcript", delta: "after-close" });
					ctrl.close("error", "duplicate");
					resolve();
				});
			});
		});

		const session = await models.connectRealtime(faux.getModel(), { systemPrompt: "Be brief." });
		session.sendAudio(new Uint8Array([10, 20]));
		session.sendText("hi");
		session.sendToolResult("tc-1", "72F");
		session.interrupt?.();
		releaseScript();

		const events: RealtimeEvent[] = [];
		for await (const event of session) events.push(event);
		await controllerPromise;

		expect(events.map((e) => e.type)).toEqual([
			"ready",
			"interrupted",
			"input_transcript",
			"tool_call",
			"output_transcript",
			"audio",
			"turn_end",
			"closed",
		]);
		expect(events.filter((e) => e.type === "closed")).toHaveLength(1);
		expect(faux.sessions[0]?.sentAudio).toHaveLength(1);
		expect(faux.sessions[0]?.sentTexts).toEqual(["hi"]);
		expect(faux.sessions[0]?.sentToolResults).toEqual([{ id: "tc-1", content: "72F", isError: false }]);
		expect(faux.sessions[0]?.interruptCount).toBe(1);
	});

	it("closes cleanly on AbortSignal", async () => {
		const faux = fauxRealtimeProvider();
		const models = createModels();
		models.setProvider(faux.provider);

		const abort = new AbortController();
		const session = await models.connectRealtime(faux.getModel(), {}, { signal: abort.signal });
		const iter = session[Symbol.asyncIterator]();

		expect(await iter.next()).toEqual({ value: { type: "ready" }, done: false });
		abort.abort();
		expect(await iter.next()).toEqual({
			value: { type: "closed", reason: "aborted", message: "Session aborted" },
			done: false,
		});
		expect(await iter.next()).toEqual({ value: undefined, done: true });
	});

	it("returns done immediately on next() after return(), and rejects on abort/error during async onConnect", async () => {
		const faux = fauxRealtimeProvider();
		const models = createModels();
		models.setProvider(faux.provider);

		const session = await models.connectRealtime(faux.getModel(), {});
		const iter = session[Symbol.asyncIterator]();
		await iter.return?.();
		expect(await iter.next()).toEqual({ value: undefined, done: true });

		const abort = new AbortController();
		faux.setOnConnect(async () => {
			abort.abort();
		});
		await expect(models.connectRealtime(faux.getModel(), {}, { signal: abort.signal })).rejects.toThrow(
			/aborted during connect/,
		);

		faux.setOnConnect(async () => {
			throw new Error("boom on connect");
		});
		await expect(models.connectRealtime(faux.getModel(), {})).rejects.toThrow("boom on connect");
	});
});

describe("google-live over fake BidiGenerateContent WebSocket server", () => {
	let server: { baseUrl: string; connections: FakeWsClient[]; close(): Promise<void> } | undefined;

	afterEach(async () => {
		await server?.close();
		server = undefined;
	});

	it("holds a full spoken exchange with tool call, GoAway reconnect buffering, audio out, usage cost, interruption, and close", async () => {
		const setups: Array<Record<string, unknown>> = [];
		const socket2Messages: Array<Record<string, unknown>> = [];
		let socket1ClosedBeforeSocket2 = false;
		const outAudio = new Uint8Array([0x10, 0x00, 0x20, 0x00, 0x30, 0x00]);

		server = await startFakeLiveServer((client, index) => {
			if (index === 1) {
				socket1ClosedBeforeSocket2 = server?.connections[0]?.closed === true;
			}
			onClientMessage(client, (msg) => {
				if (msg.setup) {
					setups.push(msg.setup as Record<string, unknown>);
					if (index === 0) {
						client.sendJson({ setupComplete: { sessionId: "live-sess-1" } });
					} else {
						// Delay setupComplete on reconnect socket so caller audio + tool result queue up.
						setTimeout(() => {
							client.sendJson({ setupComplete: { sessionId: "live-sess-1" } });
						}, 40);
					}
					return;
				}

				if (index === 0 && (msg.realtimeInput as { audio?: unknown } | undefined)?.audio) {
					// Step 1: send resumption handle, input transcript, tool call, and GoAway!
					client.sendJson({
						sessionResumptionUpdate: { resumable: true, newHandle: "resume-handle-abc" },
					});
					client.sendJson({
						serverContent: { inputTranscription: { text: "What is the time?" } },
					});
					client.sendJson({
						toolCall: {
							functionCalls: [{ id: "call_time_1", name: "get_time", args: { tz: "UTC" } }],
						},
					});
					client.sendJson({ goAway: { timeLeft: "5s" } });
					return;
				}

				if (index === 1) {
					socket2Messages.push(msg);
					if (msg.toolResponse) {
						// Step 2: after receiving buffered toolResponse on socket 2, reply with audio + transcript + usage + turnComplete.
						client.sendJson({
							serverContent: {
								outputTranscription: { text: "It is noon UTC." },
								modelTurn: {
									parts: [
										{
											inlineData: {
												mimeType: "audio/pcm;rate=24000",
												data: Buffer.from(outAudio).toString("base64"),
											},
										},
									],
								},
							},
						});
						client.sendJson({
							usageMetadata: {
								promptTokenCount: 1_500_000,
								cachedContentTokenCount: 500_000,
								responseTokenCount: 500_000,
								totalTokenCount: 2_000_000,
								promptTokensDetails: [
									{ modality: "TEXT", tokenCount: 500_000 },
									{ modality: "AUDIO", tokenCount: 1_000_000 },
								],
								cacheTokensDetails: [{ modality: "AUDIO", tokenCount: 500_000 }],
								responseTokensDetails: [
									{ modality: "TEXT", tokenCount: 100_000 },
									{ modality: "AUDIO", tokenCount: 400_000 },
								],
							},
							serverContent: { turnComplete: true },
						});
						// Step 3: issue a second tool call then immediately interrupt & cancel it.
						client.sendJson({
							toolCall: {
								functionCalls: [{ id: "call_cancel_2", name: "get_time", args: { tz: "PST" } }],
							},
						});
						client.sendJson({
							serverContent: { interrupted: true },
							toolCallCancellation: { ids: ["call_cancel_2"] },
						});
					}
				}
			});
		});

		const models = createModels();
		models.setProvider(googleProvider());
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: server.baseUrl,
			input: ["text", "audio"],
			cost: {
				input: 0.75,
				output: 4.5,
				cacheRead: 0.0375,
				cacheWrite: 0,
				audioInput: 3,
				audioOutput: 12,
				audioCacheRead: 0.15,
			},
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck", "Kore"],
		};

		const session = await models.connectRealtime(
			liveModel,
			{
				systemPrompt: "Speak clearly.",
				tools: [{ name: "get_time", description: "Get current time", parameters: obj({ tz: str() }) }],
				messages: [{ role: "user", content: "Prior context", timestamp: 1 }],
			},
			{ apiKey: "test-key", voice: "Kore" },
		);

		const events: RealtimeEvent[] = [];
		const inAudio1 = new Uint8Array([1, 2, 3, 4]);
		const inAudio2 = Buffer.from([5, 6, 7, 8]);

		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				session.sendAudio(inAudio1);
				session.endAudio?.();
			} else if (event.type === "tool_call" && event.toolCall.id === "call_time_1") {
				// Wait one tick so GoAway arrives and enters reconnecting state, then send tool result + audio!
				await new Promise((resolve) => setTimeout(resolve, 10));
				session.sendToolResult("call_time_1", "12:00 UTC");
				session.sendAudio(inAudio2);
				// Mutate caller's Node Buffer immediately to prove reconnect buffering copies instead of aliasing.
				inAudio2.fill(0xff);
			} else if (event.type === "tool_cancelled") {
				// Late result for cancelled tool call must be ignored without error.
				session.sendToolResult("call_cancel_2", "late");
				session.close();
			}
		}

		// Verify two connections were opened, socket 1 closed before socket 2 connected, and socket 2 resumed with handle-abc.
		expect(server.connections).toHaveLength(2);
		expect(socket1ClosedBeforeSocket2).toBe(true);
		expect(setups[0]).toMatchObject({
			model: "models/gemini-live-1",
			sessionResumption: {},
			contextWindowCompression: { slidingWindow: {} },
			inputAudioTranscription: {},
			outputAudioTranscription: {},
		});
		expect(setups[1]).toMatchObject({
			sessionResumption: { handle: "resume-handle-abc" },
		});

		// Socket 1 received audioStreamEnd and prefilled user-only context messages.
		expect(server.connections[0]?.received).toContainEqual({
			realtimeInput: { audioStreamEnd: true },
		});
		expect(server.connections[0]?.received).toContainEqual({
			clientContent: {
				turns: [{ role: "user", parts: [{ text: "Prior context" }] }],
				turnComplete: false,
			},
		});

		// Socket 2 received BOTH buffered toolResponse (with resolved name!) and uncorrupted buffered PCM audio!
		expect(socket2Messages.some((m) => Boolean(m.toolResponse))).toBe(true);
		expect(socket2Messages).toContainEqual({
			toolResponse: {
				functionResponses: [{ id: "call_time_1", name: "get_time", response: { output: "12:00 UTC" } }],
			},
		});
		expect(socket2Messages).toContainEqual({
			realtimeInput: {
				audio: {
					data: Buffer.from([5, 6, 7, 8]).toString("base64"),
					mimeType: "audio/pcm;rate=16000",
				},
			},
		});

		// Verify full event stream and exact modality-based usage cost.
		expect(events.map((e) => e.type)).toEqual([
			"ready",
			"input_transcript",
			"tool_call",
			"output_transcript",
			"audio",
			"turn_end",
			"tool_call",
			"interrupted",
			"tool_cancelled",
			"closed",
		]);
		const audioEvent = events.find((e) => e.type === "audio");
		expect(audioEvent?.type === "audio" ? Array.from(audioEvent.data) : []).toEqual(Array.from(outAudio));

		const turnEnd = events.find((e) => e.type === "turn_end");
		expect(turnEnd?.type).toBe("turn_end");
		if (turnEnd?.type === "turn_end") {
			// Uncached input: 500k text @ $0.75/M ($0.375) + 500k audio @ $3/M ($1.50) = $1.875
			// Cached input: 500k audio @ $0.15/M = $0.075
			// Output: 100k text @ $4.50/M ($0.45) + 400k audio @ $12/M ($4.80) = $5.25
			expect(turnEnd.usage?.cost.input).toBeCloseTo(1.875, 6);
			expect(turnEnd.usage?.cost.cacheRead).toBeCloseTo(0.075, 6);
			expect(turnEnd.usage?.cost.output).toBeCloseTo(5.25, 6);
			expect(turnEnd.usage?.cost.total).toBeCloseTo(7.2, 6);
		}

		// Exactly one closed event, last.
		expect(events.filter((e) => e.type === "closed")).toHaveLength(1);
		expect(events.at(-1)).toEqual({ type: "closed", reason: "closed" });
	});

	it("drops oldest buffered audio on GoAway overflow while keeping tool results intact", async () => {
		const flushedOnSocket2: Array<Record<string, unknown>> = [];
		server = await startFakeLiveServer((client, index) => {
			onClientMessage(client, (msg) => {
				if (msg.setup) {
					if (index === 0) {
						client.sendJson({ setupComplete: {} });
						client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "h-overflow" } });
						client.sendJson({ toolCall: { functionCalls: [{ id: "tc-keep", name: "ping", args: {} }] } });
						client.sendJson({ goAway: { timeLeft: "2s" } });
					} else {
						setTimeout(() => client.sendJson({ setupComplete: {} }), 50);
					}
					return;
				}
				if (index === 1) {
					flushedOnSocket2.push(msg);
					if (msg.toolResponse) {
						client.sendJson({ serverContent: { turnComplete: true } });
					}
				}
			});
		});

		const models = createModels();
		models.setProvider(googleProvider());
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: server.baseUrl,
			input: ["text", "audio"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.0375, cacheWrite: 0, audioInput: 3, audioOutput: 12 },
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck"],
		};

		const session = await models.connectRealtime(
			liveModel,
			{},
			{ apiKey: "test-key", maxReconnectAudioBufferBytes: 8 },
		);

		const events: RealtimeEvent[] = [];
		for await (const event of session) {
			events.push(event);
			if (event.type === "tool_call") {
				await new Promise((resolve) => setTimeout(resolve, 10));
				session.sendAudio(new Uint8Array([1, 1, 1, 1])); // dropped oldest
				session.sendToolResult("tc-keep", "pong"); // must be preserved!
				session.sendAudio(new Uint8Array([2, 2, 2, 2])); // kept
				session.sendAudio(new Uint8Array([3, 3, 3, 3])); // kept
			} else if (event.type === "turn_end") {
				session.close();
			}
		}

		expect(events.some((e) => e.type === "error" && e.error.message.includes("buffer overflow"))).toBe(true);
		const flushedAudio = flushedOnSocket2
			.map((m) => (m.realtimeInput as { audio?: { data?: string } } | undefined)?.audio?.data)
			.filter((d): d is string => typeof d === "string")
			.map((b64) => Array.from(Buffer.from(b64, "base64")));
		expect(flushedAudio).toEqual([
			[2, 2, 2, 2],
			[3, 3, 3, 3],
		]);
		expect(flushedOnSocket2).toContainEqual({
			toolResponse: {
				functionResponses: [{ id: "tc-keep", name: "ping", response: { output: "pong" } }],
			},
		});
	});

	it("waits for a safe resumption handle when GoAway arrives while resumable is false and prunes early cancellations", async () => {
		const setups: Array<Record<string, unknown>> = [];
		const socket2Messages: Array<Record<string, unknown>> = [];
		let onSocket2Setup!: () => void;
		const socket2SetupReceived = new Promise<void>((resolve) => {
			onSocket2Setup = resolve;
		});
		let releaseSocket2SetupComplete!: () => void;
		const socket2SetupGate = new Promise<void>((resolve) => {
			releaseSocket2SetupComplete = resolve;
		});
		server = await startFakeLiveServer((client, index) => {
			onClientMessage(client, (msg) => {
				if (msg.setup) {
					setups.push(msg.setup as Record<string, unknown>);
					if (index === 0) {
						client.sendJson({ setupComplete: {} });
						// Initial safe handle, then non-resumable state during a tool call, then GoAway with 5s left.
						client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "stale-handle-1" } });
						client.sendJson({ sessionResumptionUpdate: { resumable: false } });
						client.sendJson({ toolCall: { functionCalls: [{ id: "tc-pruned", name: "ping", args: {} }] } });
						client.sendJson({ goAway: { timeLeft: "5s" } });
						// Server reaches a safe checkpoint shortly after while still within timeLeft.
						setTimeout(() => {
							client.sendJson({
								sessionResumptionUpdate: { resumable: true, newHandle: "fresh-safe-handle-2" },
							});
						}, 20);
					} else {
						onSocket2Setup();
						void socket2SetupGate.then(() => {
							// Deliver setupComplete and an early cancellation together before connect() resolves.
							client.sendJson({ setupComplete: {} });
							client.sendJson({ toolCallCancellation: { ids: ["tc-pruned"] } });
							client.sendJson({ serverContent: { turnComplete: true } });
						});
					}
					return;
				}
				if (index === 1) socket2Messages.push(msg);
			});
		});

		const models = createModels();
		models.setProvider(googleProvider());
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: server.baseUrl,
			input: ["text", "audio"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.0375, cacheWrite: 0, audioInput: 3, audioOutput: 12 },
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck"],
		};

		const session = await models.connectRealtime(
			liveModel,
			{
				systemPrompt: "Be concise.",
				messages: [
					{ role: "user", content: "Hi", timestamp: 1 },
					{
						role: "assistant",
						content: [{ type: "text", text: "Hello!" }],
						api: "google-generative-ai",
						provider: "google",
						model: "gemini-live-1",
						usage: emptyRealtimeUsage(),
						stopReason: "stop",
						timestamp: 2,
					},
				],
			},
			{ apiKey: "test-key" },
		);

		const events: RealtimeEvent[] = [];
		for await (const event of session) {
			events.push(event);
			if (event.type === "tool_call") {
				// Synchronize deterministically: enqueue tool result while socket 2 is connecting,
				// then release setupComplete + toolCallCancellation.
				await socket2SetupReceived;
				session.sendToolResult("tc-pruned", "should-be-pruned");
				releaseSocket2SetupComplete();
			} else if (event.type === "turn_end") {
				session.close();
			}
		}

		// Resumed with fresh-safe-handle-2, NOT stale-handle-1!
		expect(server.connections).toHaveLength(2);
		expect(setups[1]).toMatchObject({ sessionResumption: { handle: "fresh-safe-handle-2" } });
		// Early cancellation on socket 2 prevented flushing the queued toolResponse.
		expect(socket2Messages.some((m) => Boolean(m.toolResponse))).toBe(false);
		// Multi-turn history on gemini-live-1 was folded into systemInstruction instead of sending role: "model".
		expect(JSON.stringify(setups[0]?.systemInstruction)).toContain("Assistant: Hello!");
		expect(server.connections[0]?.received.some((m) => Boolean((m as Record<string, unknown>).clientContent))).toBe(
			false,
		);
		expect(events.some((e) => e.type === "tool_cancelled" && e.ids.includes("tc-pruned"))).toBe(true);
	});

	it("surfaces an error instead of resuming a stale handle when resumable becomes false before GoAway expires", async () => {
		server = await startFakeLiveServer((client, index) => {
			onClientMessage(client, (msg) => {
				if (msg.setup && index === 0) {
					client.sendJson({ setupComplete: {} });
					client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "stale-only" } });
					client.sendJson({ sessionResumptionUpdate: { resumable: false } });
					client.sendJson({ goAway: { timeLeft: "500ms" } });
				}
			});
		});

		const models = createModels();
		models.setProvider(googleProvider());
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: server.baseUrl,
			input: ["text", "audio"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.0375, cacheWrite: 0, audioInput: 3, audioOutput: 12 },
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck"],
		};

		const session = await models.connectRealtime(liveModel, {}, { apiKey: "test-key" });
		const events: RealtimeEvent[] = [];
		for await (const event of session) events.push(event);

		expect(server.connections).toHaveLength(1);
		expect(events.some((e) => e.type === "error" && e.error.message.includes("safe session resumption handle"))).toBe(
			true,
		);
		expect(events.at(-1)).toMatchObject({ type: "closed", reason: "error" });
	});

	it("resets unexpected disconnect retry budget after a completed turn and still stops reconnect loops", async () => {
		server = await startFakeLiveServer((client, index) => {
			onClientMessage(client, (msg) => {
				if (!msg.setup) return;
				if (index === 0) {
					client.sendJson({ setupComplete: {} });
					client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "h-1" } });
					// Drop socket 1 unexpectedly.
					setTimeout(() => client.close(1011, "drop 1"), 10);
				} else if (index === 1) {
					client.sendJson({ setupComplete: {} });
					client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "h-2" } });
					// Complete a turn on socket 2 so retry budget resets, then drop unexpectedly again.
					client.sendJson({ serverContent: { turnComplete: true } });
					setTimeout(() => client.close(1011, "drop 2"), 10);
				} else if (index === 2) {
					client.sendJson({ setupComplete: {} });
					client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "h-3" } });
					// Drop immediately BEFORE completing a turn -> retry budget must NOT reset; loop guard stops reconnect.
					setTimeout(() => client.close(1011, "drop 3 loop"), 10);
				}
			});
		});

		const models = createModels();
		models.setProvider(googleProvider());
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: server.baseUrl,
			input: ["text", "audio"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.0375, cacheWrite: 0, audioInput: 3, audioOutput: 12 },
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck"],
		};

		const session = await models.connectRealtime(liveModel, {}, { apiKey: "test-key" });
		const events: RealtimeEvent[] = [];
		for await (const event of session) events.push(event);

		// Survived drop 1 -> completed turn on socket 2 -> survived drop 2 -> stopped on drop 3 (no socket 4).
		expect(server.connections).toHaveLength(3);
		expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
		expect(events.some((e) => e.type === "error" && e.error.message.includes("drop 3 loop"))).toBe(true);
		expect(events.at(-1)).toMatchObject({ type: "closed", reason: "error" });
	});

	it("aborts promptly when AbortSignal fires during initial connect and enforces default cap when buffer limit is NaN", async () => {
		let mode: "hang" | "overflow" = "hang";
		let onSocket2Setup!: () => void;
		const socket2SetupReceived = new Promise<void>((resolve) => {
			onSocket2Setup = resolve;
		});
		let releaseSocket2!: () => void;
		const socket2Gate = new Promise<void>((resolve) => {
			releaseSocket2 = resolve;
		});
		server = await startFakeLiveServer((client, index) => {
			onClientMessage(client, (msg) => {
				if (mode === "hang") return;
				if (!msg.setup) return;
				if (index === 1) {
					client.sendJson({ setupComplete: {} });
					client.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: "h-nan" } });
					client.sendJson({ goAway: { timeLeft: "5s" } });
				} else if (index === 2) {
					onSocket2Setup();
					void socket2Gate.then(() => {
						client.sendJson({ setupComplete: {} });
						client.sendJson({ serverContent: { turnComplete: true } });
					});
				}
			});
		});

		const models = createModels();
		models.setProvider(googleProvider());
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: server.baseUrl,
			input: ["text", "audio"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.0375, cacheWrite: 0, audioInput: 3, audioOutput: 12 },
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck"],
		};

		const abort = new AbortController();
		setTimeout(() => abort.abort(), 20);
		await expect(models.connectRealtime(liveModel, {}, { apiKey: "test-key", signal: abort.signal })).rejects.toThrow(
			/aborted during connect/,
		);

		mode = "overflow";
		const session = await models.connectRealtime(
			liveModel,
			{},
			{ apiKey: "test-key", maxReconnectAudioBufferBytes: Number.NaN },
		);
		const events: RealtimeEvent[] = [];
		for await (const event of session) {
			events.push(event);
			if (event.type === "ready") {
				await socket2SetupReceived;
				// Exceed default 1 MiB cap to prove NaN fell back to default instead of disabling overflow.
				session.sendAudio(new Uint8Array(1_024 * 1_024 + 4));
				releaseSocket2();
			} else if (event.type === "turn_end") {
				session.close();
			}
		}
		expect(events.some((e) => e.type === "error" && e.error.message.includes("buffer overflow"))).toBe(true);
	});

	it("costs live usage with extractLiveUsage directly", () => {
		const liveModel: RealtimeModel<"google-live"> = {
			type: "realtime",
			id: "gemini-live-1",
			name: "Gemini Live 1",
			api: "google-live",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			input: ["text", "audio"],
			cost: {
				input: 0.75,
				output: 4.5,
				cacheRead: 0.0375,
				cacheWrite: 0,
				audioInput: 3,
				audioOutput: 12,
				audioCacheRead: 0.15,
			},
			contextWindow: 131072,
			inputSampleRate: 16000,
			outputSampleRate: 24000,
			voices: ["Puck"],
		};
		const usage = extractLiveUsage(liveModel, {
			promptTokenCount: 1_000_000,
			responseTokenCount: 1_000_000,
			promptTokensDetails: [{ modality: "AUDIO" as never, tokenCount: 1_000_000 }],
			responseTokensDetails: [{ modality: "AUDIO" as never, tokenCount: 1_000_000 }],
		});
		expect(usage.cost.input).toBeCloseTo(3, 6);
		expect(usage.cost.output).toBeCloseTo(12, 6);
		expect(usage.cost.total).toBeCloseTo(15, 6);
	});
});
