import {
	type Content,
	GoogleGenAI,
	type HttpOptions,
	type LiveConnectConfig,
	type LiveServerMessage,
	MediaModality,
	Modality,
	type ModalityTokenCount,
	type Part,
	type Session,
	type UsageMetadata,
} from "@google/genai";
import { calculateCost } from "../models.ts";
import type {
	ImageContent,
	JsonObject,
	Message,
	RealtimeApi,
	RealtimeCloseReason,
	RealtimeContext,
	RealtimeEvent,
	RealtimeModel,
	RealtimeOptions,
	RealtimeSession,
	TextContent,
	Usage,
} from "../types.ts";
import { providerHeadersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { emptyRealtimeUsage, RealtimeEventQueue } from "../utils/realtime-queue.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { convertTools } from "./google-shared.ts";

const DEFAULT_MAX_RECONNECT_AUDIO_BUFFER_BYTES = 1_024 * 1_024;
const MAX_CANCELLED_TOOL_IDS = 256;
const GO_AWAY_SAFETY_MARGIN_MS = 1_000;

type OutboundItem =
	| { kind: "audio"; pcm: Uint8Array }
	| { kind: "audioEnd" }
	| { kind: "text"; text: string }
	| {
			kind: "toolResult";
			id: string;
			name: string;
			content: string | (TextContent | ImageContent)[];
			isError: boolean;
	  };

function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

function decodeBase64(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function parseLiveEndpoint(rawBaseUrl: string): { baseUrl: string; apiVersion: string } {
	const trimmed = rawBaseUrl.trim().replace(/\/+$/u, "");
	if (!trimmed) {
		return { baseUrl: "https://generativelanguage.googleapis.com", apiVersion: "v1beta" };
	}
	try {
		const parsed = new URL(trimmed);
		const versionMatch = parsed.pathname.match(/^(.*)\/(v\d+(?:alpha|beta\d*)?)$/u);
		if (versionMatch) {
			parsed.pathname = versionMatch[1] || "/";
			return { baseUrl: parsed.toString().replace(/\/+$/u, ""), apiVersion: versionMatch[2] };
		}
		return { baseUrl: parsed.toString().replace(/\/+$/u, ""), apiVersion: "v1beta" };
	} catch {
		return { baseUrl: trimmed, apiVersion: "v1beta" };
	}
}

function sumModalityTokens(details: readonly ModalityTokenCount[] | undefined, modality: MediaModality): number {
	if (!details) return 0;
	let total = 0;
	for (const entry of details) {
		if (entry.modality === modality && entry.tokenCount) total += entry.tokenCount;
	}
	return total;
}

/** Convert Gemini Live `UsageMetadata` into `Usage` with per-modality audio token breakdown and cost. */
export function extractLiveUsage(model: RealtimeModel<RealtimeApi>, usageMetadata: UsageMetadata): Usage {
	const cacheRead = usageMetadata.cachedContentTokenCount ?? 0;
	const input = Math.max(0, (usageMetadata.promptTokenCount ?? 0) - cacheRead);
	const output = (usageMetadata.responseTokenCount ?? 0) + (usageMetadata.thoughtsTokenCount ?? 0);
	const audioCacheRead = Math.min(cacheRead, sumModalityTokens(usageMetadata.cacheTokensDetails, MediaModality.AUDIO));
	const promptAudio = sumModalityTokens(usageMetadata.promptTokensDetails, MediaModality.AUDIO);
	const audioInput = Math.min(input, Math.max(0, promptAudio - audioCacheRead));
	const audioOutput = Math.min(output, sumModalityTokens(usageMetadata.responseTokensDetails, MediaModality.AUDIO));

	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		reasoning: usageMetadata.thoughtsTokenCount ?? 0,
		...(audioInput > 0 ? { audioInput } : {}),
		...(audioOutput > 0 ? { audioOutput } : {}),
		...(audioCacheRead > 0 ? { audioCacheRead } : {}),
		totalTokens: usageMetadata.totalTokenCount ?? input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

/**
 * Parse a protobuf duration string from `goAway.timeLeft` (e.g. `"5s"`, `"1.5s"`, `"500ms"`)
 * into milliseconds. Returns `0` when missing or unparseable.
 */
function parseProtobufDurationMs(value: string | undefined): number {
	if (!value) return 0;
	const trimmed = value.trim();
	const msMatch = trimmed.match(/^(\d+(?:\.\d+)?)ms$/u);
	if (msMatch) return Math.max(0, Math.floor(Number(msMatch[1])));
	const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)s$/u);
	if (secMatch) return Math.max(0, Math.floor(Number(secMatch[1]) * 1_000));
	return 0;
}

/**
 * Gemini 3.1 / 3.8 live models require `historyConfig.initialHistoryInClientContent` for initial
 * `clientContent` history (omitted by `@google/genai` 3.6.1's developer API serializer) and accept
 * mid-session text over `realtimeInput.text`.
 */
function usesRealtimeTextAndSystemHistory(modelId: string): boolean {
	return modelId.startsWith("gemini-3.8-live") || modelId.startsWith("gemini-3.1-flash-live");
}

/** `gemini-live-1` and `gemini-4-live` reject `role: "model"` turns in `clientContent`. */
function rejectsModelRoleInClientContent(modelId: string): boolean {
	return modelId.startsWith("gemini-live-1") || modelId.startsWith("gemini-4-live");
}

function formatMessagesForSystemInstruction(messages: readonly Message[]): string {
	const lines: string[] = [];
	for (const msg of messages) {
		if (msg.role === "user") {
			const body =
				typeof msg.content === "string"
					? sanitizeSurrogates(msg.content)
					: msg.content
							.map((item) =>
								item.type === "text" ? sanitizeSurrogates(item.text) : `[${item.type}: ${item.mimeType}]`,
							)
							.join("\n");
			if (body) lines.push(`User: ${body}`);
		} else if (msg.role === "assistant") {
			const parts: string[] = [];
			for (const block of msg.content) {
				if (block.type === "text" && block.text) parts.push(sanitizeSurrogates(block.text));
				else if (block.type === "toolCall")
					parts.push(`[tool_call ${block.name}(${JSON.stringify(block.arguments)})]`);
			}
			if (parts.length > 0) lines.push(`Assistant: ${parts.join("\n")}`);
		} else if (msg.role === "toolResult") {
			const text = msg.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => sanitizeSurrogates(block.text))
				.join("\n");
			lines.push(`Tool (${msg.toolName}${msg.isError ? ", error" : ""}): ${text}`);
		}
	}
	return lines.join("\n");
}

function convertInitialMessages(messages: readonly Message[]): Content[] {
	const turns: Content[] = [];
	for (const msg of messages) {
		if (msg.role === "user") {
			const parts: Part[] =
				typeof msg.content === "string"
					? [{ text: sanitizeSurrogates(msg.content) }]
					: msg.content.map((item) =>
							item.type === "text"
								? { text: sanitizeSurrogates(item.text) }
								: { inlineData: { mimeType: item.mimeType, data: item.data } },
						);
			if (parts.length > 0) turns.push({ role: "user", parts });
		} else if (msg.role === "assistant") {
			const parts: Part[] = [];
			for (const block of msg.content) {
				if (block.type === "text" && block.text) {
					parts.push({ text: sanitizeSurrogates(block.text) });
				} else if (block.type === "toolCall") {
					parts.push({ functionCall: { id: block.id, name: block.name, args: block.arguments } });
				}
			}
			if (parts.length > 0) turns.push({ role: "model", parts });
		} else if (msg.role === "toolResult") {
			const text = msg.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			turns.push({
				role: "user",
				parts: [
					{
						functionResponse: {
							id: msg.toolCallId,
							name: msg.toolName,
							response: msg.isError ? { error: sanitizeSurrogates(text) } : { output: sanitizeSurrogates(text) },
						},
					},
				],
			});
		}
	}
	return turns;
}

function toError(value: unknown, fallback: string): Error {
	if (value instanceof Error) return value;
	if (typeof value === "object" && value !== null && "message" in value && typeof value.message === "string") {
		return new Error(value.message);
	}
	return new Error(typeof value === "string" && value.length > 0 ? value : fallback);
}

/**
 * Connect to a Google Gemini Live (`BidiGenerateContent`) session.
 *
 * Uses `@google/genai`'s live WebSocket client with session resumption and sliding-window context
 * compression enabled. Survives server `GoAway` notices by opening a resumed socket on the same
 * `RealtimeSession` instance while buffering outbound tool results, text, and bounded PCM audio.
 */
export async function connectRealtime(
	model: RealtimeModel<RealtimeApi>,
	context: RealtimeContext,
	options?: RealtimeOptions,
): Promise<RealtimeSession> {
	const apiKey = options?.apiKey;
	if (!apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}
	if (options?.signal?.aborted) {
		throw new Error("Realtime session aborted before connect");
	}

	const { baseUrl, apiVersion } = parseLiveEndpoint(model.baseUrl);
	const headers = providerHeadersToRecord(
		getIdentityHeaders(model, options?.identity),
		model.headers,
		options?.headers,
	);
	const httpOptions: HttpOptions = {
		baseUrl,
		apiVersion,
		...(headers ? { headers } : {}),
		...(options?.fetch ? { fetch: options.fetch } : {}),
	};
	const client = new GoogleGenAI({ apiKey, httpOptions });

	const rawMaxAudioBytes = options?.maxReconnectAudioBufferBytes ?? DEFAULT_MAX_RECONNECT_AUDIO_BUFFER_BYTES;
	const finiteMaxAudioBytes =
		Number.isFinite(rawMaxAudioBytes) && rawMaxAudioBytes > 0
			? Math.floor(rawMaxAudioBytes)
			: DEFAULT_MAX_RECONNECT_AUDIO_BUFFER_BYTES;
	// Align to 2-byte PCM16 sample boundary.
	const maxAudioBufferBytes = Math.max(2, finiteMaxAudioBytes - (finiteMaxAudioBytes % 2));

	const useRealtimeText = usesRealtimeTextAndSystemHistory(model.id);
	const initialMessages = context.messages ?? [];
	const foldHistoryIntoSystemPrompt =
		initialMessages.length > 0 &&
		(useRealtimeText ||
			(rejectsModelRoleInClientContent(model.id) && initialMessages.some((msg) => msg.role !== "user")));
	const initialHistorySection = foldHistoryIntoSystemPrompt ? formatMessagesForSystemInstruction(initialMessages) : "";
	const effectiveSystemPrompt = [
		context.systemPrompt ? sanitizeSurrogates(context.systemPrompt) : "",
		initialHistorySection ? `Prior conversation history:\n${initialHistorySection}` : "",
	]
		.filter(Boolean)
		.join("\n\n");

	let state: "open" | "reconnecting" | "closed" = "open";
	const isClosed = (): boolean => state === "closed";
	let activeSession: Session | undefined;
	let activeSessionClosed: Promise<void> = Promise.resolve();
	let activeConnectionId = 0;
	let nextConnectionId = 0;
	let resumptionHandle: string | undefined;
	let pendingGoAway = false;
	let goAwayTimer: ReturnType<typeof setTimeout> | undefined;
	let latestUsage: Usage | undefined;
	let reconnectPromise: Promise<void> | undefined;
	let toolCallCounter = 0;
	let unexpectedDisconnectRetries = 0;

	const pendingToolCalls = new Map<string, string>();
	const cancelledToolIds = new Set<string>();
	const pendingOutbound: OutboundItem[] = [];
	let pendingAudioBytes = 0;
	let reportedBufferOverflow = false;

	const recordCancelledToolId = (id: string) => {
		cancelledToolIds.add(id);
		if (cancelledToolIds.size > MAX_CANCELLED_TOOL_IDS) {
			const oldest = cancelledToolIds.values().next().value;
			if (oldest !== undefined) cancelledToolIds.delete(oldest);
		}
	};

	const closeSocketSilently = (socket: Session | undefined) => {
		if (!socket) return;
		try {
			socket.close();
		} catch {
			// Ignore close errors on already-closed sockets.
		}
	};

	const clearGoAwayTimer = (): void => {
		if (goAwayTimer !== undefined) {
			clearTimeout(goAwayTimer);
			goAwayTimer = undefined;
		}
		pendingGoAway = false;
	};

	let removeAbortListener: (() => void) | undefined;
	const shutdown = (reason: RealtimeCloseReason, message?: string): void => {
		if (state === "closed") return;
		state = "closed";
		clearGoAwayTimer();
		removeAbortListener?.();
		removeAbortListener = undefined;
		const socket = activeSession;
		activeSession = undefined;
		activeConnectionId = -1;
		pendingOutbound.length = 0;
		pendingAudioBytes = 0;
		closeSocketSilently(socket);
		events.close(reason, message);
	};

	const events = new RealtimeEventQueue(() => shutdown("closed"));

	const buildConfig = (handle: string | undefined): LiveConnectConfig => ({
		responseModalities: [Modality.AUDIO],
		...(effectiveSystemPrompt ? { systemInstruction: { parts: [{ text: effectiveSystemPrompt }] } } : {}),
		...(context.tools?.length ? { tools: convertTools(context.tools, false, false) } : {}),
		...(options?.voice
			? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } } }
			: {}),
		...(options?.inputAudioTranscription === false ? {} : { inputAudioTranscription: {} }),
		...(options?.outputAudioTranscription === false ? {} : { outputAudioTranscription: {} }),
		sessionResumption: handle ? { handle } : {},
		contextWindowCompression: { slidingWindow: {} },
	});

	const sendNow = (socket: Session, item: OutboundItem): void => {
		if (item.kind === "audio") {
			socket.sendRealtimeInput({
				audio: {
					data: encodeBase64(item.pcm),
					mimeType: `audio/pcm;rate=${model.inputSampleRate}`,
				},
			});
			return;
		}
		if (item.kind === "audioEnd") {
			socket.sendRealtimeInput({ audioStreamEnd: true });
			return;
		}
		if (item.kind === "text") {
			if (useRealtimeText) {
				socket.sendRealtimeInput({ text: sanitizeSurrogates(item.text) });
			} else {
				socket.sendClientContent({
					turns: [{ role: "user", parts: [{ text: sanitizeSurrogates(item.text) }] }],
					turnComplete: true,
				});
			}
			return;
		}
		const text =
			typeof item.content === "string"
				? item.content
				: item.content
						.filter((block): block is TextContent => block.type === "text")
						.map((block) => block.text)
						.join("\n");
		const images =
			typeof item.content === "string"
				? []
				: item.content.filter((block): block is ImageContent => block.type === "image");
		const responsePayload = item.isError
			? { error: sanitizeSurrogates(text) }
			: { output: sanitizeSurrogates(text || (images.length > 0 ? "(see attached image)" : "")) };
		socket.sendToolResponse({
			functionResponses: [
				{
					id: item.id,
					name: item.name,
					response: responsePayload,
					...(images.length > 0
						? {
								parts: images.map((img) => ({
									inlineData: { mimeType: img.mimeType, data: img.data },
								})),
							}
						: {}),
				},
			],
		});
	};

	const enqueueForReconnect = (item: OutboundItem): void => {
		if (item.kind !== "audio") {
			pendingOutbound.push(item);
			return;
		}
		// Trim first, then copy via `new Uint8Array(...)` so Node `Buffer` inputs are copied
		// (unlike `Buffer.prototype.slice()`, which aliases memory) and oversized backing buffers
		// are not retained.
		const retained =
			item.pcm.byteLength > maxAudioBufferBytes
				? item.pcm.subarray(item.pcm.byteLength - maxAudioBufferBytes)
				: item.pcm;
		const pcm = new Uint8Array(retained);
		let droppedBytes = item.pcm.byteLength - retained.byteLength;
		while (pendingAudioBytes + pcm.byteLength > maxAudioBufferBytes) {
			const oldestAudioIndex = pendingOutbound.findIndex((entry) => entry.kind === "audio");
			if (oldestAudioIndex === -1) break;
			const [removed] = pendingOutbound.splice(oldestAudioIndex, 1);
			if (removed?.kind === "audio") {
				pendingAudioBytes -= removed.pcm.byteLength;
				droppedBytes += removed.pcm.byteLength;
			}
		}
		pendingOutbound.push({ kind: "audio", pcm });
		pendingAudioBytes += pcm.byteLength;
		if (droppedBytes > 0 && !reportedBufferOverflow) {
			reportedBufferOverflow = true;
			events.push({
				type: "error",
				error: new Error(
					`Reconnect audio buffer overflow (limit ${maxAudioBufferBytes} bytes): dropped oldest buffered audio`,
				),
			});
		}
	};

	const openConnection = async (
		handle: string | undefined,
	): Promise<{
		session: Session;
		connectionId: number;
		earlyMessages: LiveServerMessage[];
		closed: Promise<void>;
	}> => {
		const connectionId = ++nextConnectionId;
		const earlyMessages: LiveServerMessage[] = [];
		let readyForLiveDispatch = false;
		let resolveClosed!: () => void;
		const closed = new Promise<void>((resolve) => {
			resolveClosed = resolve;
		});
		const session = await client.live.connect({
			model: model.id,
			config: buildConfig(handle),
			callbacks: {
				onmessage: (message) => {
					if (!readyForLiveDispatch) {
						earlyMessages.push(message);
						return;
					}
					handleServerMessage(connectionId, message);
				},
				onerror: (errorEvent) => {
					if (connectionId !== activeConnectionId || state === "closed") return;
					events.push({
						type: "error",
						error: toError(errorEvent?.error ?? errorEvent, "Google Live socket error"),
					});
				},
				onclose: (closeEvent) => {
					resolveClosed();
					if (connectionId !== activeConnectionId || state === "closed") return;
					if (state === "reconnecting") return;
					// Unexpected drop while open: try one transparent resumption if we hold a safe handle.
					if (resumptionHandle && unexpectedDisconnectRetries === 0) {
						unexpectedDisconnectRetries++;
						void reconnect("unexpected_close");
						return;
					}
					const code = closeEvent?.code;
					const reasonText = closeEvent?.reason || (code ? `WebSocket closed (${code})` : "WebSocket closed");
					if (code && code !== 1000 && code !== 1001) {
						events.push({ type: "error", error: new Error(reasonText) });
						shutdown("error", reasonText);
					} else {
						shutdown("closed", closeEvent?.reason || undefined);
					}
				},
			},
		});
		readyForLiveDispatch = true;
		return { session, connectionId, earlyMessages, closed };
	};

	const reconnect = (trigger: "goAway" | "unexpected_close"): Promise<void> => {
		if (reconnectPromise) return reconnectPromise;
		if (state === "closed") return Promise.resolve();
		clearGoAwayTimer();

		const handle = resumptionHandle;
		if (!handle) {
			const error = new Error(`Google Live ${trigger} received without a safe session resumption handle`);
			events.push({ type: "error", error });
			shutdown("error", error.message);
			return Promise.resolve();
		}

		state = "reconnecting";
		// Close the previous socket and wait for its close handshake (bounded) before opening the
		// resumed connection so Google Live does not reject the handle with 409 ALREADY_EXISTS.
		const previousSession = activeSession;
		const previousClosed = activeSessionClosed;
		activeSession = undefined;
		activeSessionClosed = Promise.resolve();
		activeConnectionId = -1;
		closeSocketSilently(previousSession);

		const run = (async () => {
			try {
				if (previousSession) {
					let timer: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([
						previousClosed,
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, 500);
						}),
					]);
					if (timer !== undefined) clearTimeout(timer);
				}
				if (isClosed() || options?.signal?.aborted) return;
				const { session: newSession, connectionId, earlyMessages, closed } = await openConnection(handle);
				if (isClosed() || options?.signal?.aborted) {
					closeSocketSilently(newSession);
					return;
				}
				activeConnectionId = connectionId;
				activeSession = newSession;
				activeSessionClosed = closed;
				state = "open";
				reportedBufferOverflow = false;
				if (trigger === "goAway") unexpectedDisconnectRetries = 0;

				// Process early messages (such as toolCallCancellation) before flushing queued
				// outbound items so cancelled tool results are pruned instead of sent.
				for (const msg of earlyMessages) {
					handleServerMessage(connectionId, msg);
				}

				if (state === "open" && activeSession === newSession) {
					const toFlush = pendingOutbound.splice(0, pendingOutbound.length);
					pendingAudioBytes = 0;
					for (const item of toFlush) {
						if (state !== "open" || !activeSession) break;
						sendNow(activeSession, item);
					}
				}
			} catch (error) {
				const err = toError(error, "Google Live reconnect failed");
				events.push({ type: "error", error: err });
				shutdown("error", err.message);
			} finally {
				reconnectPromise = undefined;
			}
		})();

		reconnectPromise = run;
		return run;
	};

	const handleServerMessage = (connectionId: number, message: LiveServerMessage): void => {
		if (connectionId !== activeConnectionId || state === "closed") return;

		if (message.sessionResumptionUpdate) {
			if (message.sessionResumptionUpdate.resumable && message.sessionResumptionUpdate.newHandle) {
				resumptionHandle = message.sessionResumptionUpdate.newHandle;
				if (pendingGoAway && state === "open") {
					void reconnect("goAway");
				}
			} else if (message.sessionResumptionUpdate.resumable === false) {
				// Clear any prior handle so reconnect never silently resumes from stale state.
				resumptionHandle = undefined;
			}
		}

		if (message.usageMetadata) {
			latestUsage = extractLiveUsage(model, message.usageMetadata);
		}

		if (message.serverContent) {
			const content = message.serverContent;
			if (content.inputTranscription?.text) {
				events.push({ type: "input_transcript", delta: content.inputTranscription.text });
			}
			if (content.outputTranscription?.text) {
				events.push({ type: "output_transcript", delta: content.outputTranscription.text });
			}
			if (content.interrupted) {
				events.push({ type: "interrupted" });
			}
			for (const part of content.modelTurn?.parts ?? []) {
				if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
					events.push({ type: "audio", data: decodeBase64(part.inlineData.data) });
				}
			}
			if (content.turnComplete) {
				unexpectedDisconnectRetries = 0;
				const usage = latestUsage ?? emptyRealtimeUsage();
				latestUsage = undefined;
				events.push({ type: "turn_end", usage });
			}
		}

		if (message.toolCall?.functionCalls?.length) {
			for (const call of message.toolCall.functionCalls) {
				const name = call.name || "";
				const id = call.id || `${name}_${++toolCallCounter}`;
				pendingToolCalls.set(id, name);
				events.push({
					type: "tool_call",
					toolCall: {
						type: "toolCall",
						id,
						name,
						arguments: (call.args as JsonObject) ?? {},
					},
				});
			}
		}

		if (message.toolCallCancellation?.ids?.length) {
			const cancelled = new Set(message.toolCallCancellation.ids);
			for (const id of cancelled) {
				pendingToolCalls.delete(id);
				recordCancelledToolId(id);
			}
			// Drop any buffered tool results whose calls were cancelled before reconnect finished.
			for (let i = pendingOutbound.length - 1; i >= 0; i--) {
				const item = pendingOutbound[i];
				if (item.kind === "toolResult" && cancelled.has(item.id)) {
					pendingOutbound.splice(i, 1);
				}
			}
			events.push({ type: "tool_cancelled", ids: [...message.toolCallCancellation.ids] });
		}

		if (message.goAway) {
			if (resumptionHandle) {
				void reconnect("goAway");
			} else if (!pendingGoAway) {
				// Current server state is non-resumable (or no safe handle yet). Use remaining
				// connection time to wait for a safe checkpoint before reconnecting.
				const timeLeftMs = parseProtobufDurationMs(message.goAway.timeLeft);
				const waitMs = Math.max(0, timeLeftMs - GO_AWAY_SAFETY_MARGIN_MS);
				if (waitMs === 0) {
					void reconnect("goAway");
				} else {
					pendingGoAway = true;
					goAwayTimer = setTimeout(() => {
						goAwayTimer = undefined;
						pendingGoAway = false;
						if (state === "open") void reconnect("goAway");
					}, waitMs);
				}
			}
		}
	};

	// Establish initial connection before returning the session, aborting promptly if signal fires mid-connect.
	const connectPromise = openConnection(undefined);
	let initial: Awaited<ReturnType<typeof openConnection>>;
	if (options?.signal) {
		const signal = options.signal;
		let onConnectAbort: (() => void) | undefined;
		try {
			initial = await Promise.race([
				connectPromise,
				new Promise<never>((_resolve, reject) => {
					onConnectAbort = () => reject(new Error("Realtime session aborted during connect"));
					signal.addEventListener("abort", onConnectAbort, { once: true });
				}),
			]);
		} catch (error) {
			void connectPromise.then(
				(late) => closeSocketSilently(late.session),
				() => {},
			);
			throw error;
		} finally {
			if (onConnectAbort) signal.removeEventListener("abort", onConnectAbort);
		}
	} else {
		initial = await connectPromise;
	}
	if (options?.signal?.aborted) {
		closeSocketSilently(initial.session);
		throw new Error("Realtime session aborted during connect");
	}
	activeConnectionId = initial.connectionId;
	activeSession = initial.session;
	activeSessionClosed = initial.closed;

	if (options?.signal) {
		const onAbort = () => shutdown("aborted", "Session aborted");
		options.signal.addEventListener("abort", onAbort, { once: true });
		removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
	}

	if (!foldHistoryIntoSystemPrompt && initialMessages.length > 0) {
		const turns = convertInitialMessages(initialMessages);
		if (turns.length > 0) {
			activeSession.sendClientContent({ turns, turnComplete: false });
		}
	}

	events.push({ type: "ready" });
	for (const msg of initial.earlyMessages) {
		handleServerMessage(initial.connectionId, msg);
	}

	const dispatchOutbound = (item: OutboundItem): void => {
		if (state === "closed") return;
		if (state === "reconnecting" || !activeSession) {
			enqueueForReconnect(item);
			return;
		}
		try {
			sendNow(activeSession, item);
		} catch (error) {
			if (resumptionHandle && unexpectedDisconnectRetries === 0) {
				unexpectedDisconnectRetries++;
				enqueueForReconnect(item);
				void reconnect("unexpected_close");
				return;
			}
			const err = toError(error, "Google Live send failed");
			events.push({ type: "error", error: err });
			shutdown("error", err.message);
		}
	};

	return {
		sendAudio(pcm: Uint8Array): void {
			if (pcm.byteLength === 0) return;
			dispatchOutbound({ kind: "audio", pcm });
		},
		endAudio(): void {
			dispatchOutbound({ kind: "audioEnd" });
		},
		sendText(text: string): void {
			dispatchOutbound({ kind: "text", text });
		},
		sendToolResult(id: string, content: string | (TextContent | ImageContent)[], isError = false): void {
			if (state === "closed") return;
			const name = pendingToolCalls.get(id);
			if (!name) {
				if (cancelledToolIds.has(id)) return;
				events.push({ type: "error", error: new Error(`Unknown tool call id: ${id}`) });
				return;
			}
			pendingToolCalls.delete(id);
			dispatchOutbound({ kind: "toolResult", id, name, content, isError });
		},
		close(): void {
			shutdown("closed");
		},
		[Symbol.asyncIterator](): AsyncIterator<RealtimeEvent> {
			return events[Symbol.asyncIterator]();
		},
	};
}
