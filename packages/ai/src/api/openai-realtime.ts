import { calculateCost } from "../models.ts";
import type {
	ImageContent,
	JsonObject,
	Message,
	OpenAIRealtimeCompat,
	ProviderEnv,
	RealtimeApi,
	RealtimeCloseReason,
	RealtimeContext,
	RealtimeEvent,
	RealtimeModel,
	RealtimeOptions,
	RealtimeSession,
	TextContent,
	Tool,
	ToolCall,
	Usage,
} from "../types.ts";
import { providerHeadersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { resolveHttpProxyUrlForTarget } from "../utils/node-http-proxy.ts";
import { emptyRealtimeUsage, RealtimeEventQueue } from "../utils/realtime-queue.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_TRACKED_TRANSCRIPT_ITEMS = 256;
const MAX_TRACKED_FUNCTION_ITEMS = 256;

interface ResolvedOpenAIRealtimeCompat {
	sessionFormat: "openai-ga" | "flat";
	turnDetection: "server_vad" | "semantic_vad";
	authHeader: "bearer" | "xi-api-key";
	modelSelection: "query" | "session";
	inputTranscriptionModel: string | null;
}

export interface OpenAIRealtimeUsagePayload {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	input_token_details?: {
		text_tokens?: number;
		audio_tokens?: number;
		image_tokens?: number;
		cached_tokens?: number;
		cached_tokens_details?: {
			text_tokens?: number;
			audio_tokens?: number;
			image_tokens?: number;
		};
	};
	output_token_details?: {
		text_tokens?: number;
		audio_tokens?: number;
	};
}

type WebSocketEventType = "open" | "message" | "error" | "close";
type WebSocketListener = (event: unknown) => void;

interface WebSocketLike {
	readonly readyState?: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
	removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

type WebSocketConstructor = new (
	url: string,
	options?: string | string[] | { headers?: Record<string, string>; proxy?: string },
) => WebSocketLike;

const textDecoder = new TextDecoder();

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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toError(value: unknown, fallback: string): Error {
	if (value instanceof Error) return value;
	if (isRecord(value)) {
		if (value.error instanceof Error) return value.error;
		if (typeof value.message === "string" && value.message.length > 0) return new Error(value.message);
		if (isRecord(value.error) && typeof value.error.message === "string" && value.error.message.length > 0) {
			return new Error(value.error.message);
		}
	}
	return new Error(typeof value === "string" && value.length > 0 ? value : fallback);
}

function hostnameOf(rawUrl: string): string | undefined {
	try {
		return new URL(rawUrl).hostname.toLowerCase();
	} catch {
		return undefined;
	}
}

/** Resolve dialect compatibility settings from explicit `model.compat` or provider/baseUrl defaults. */
export function resolveOpenAIRealtimeCompat(model: RealtimeModel<RealtimeApi>): ResolvedOpenAIRealtimeCompat {
	const host = hostnameOf(model.baseUrl);
	const explicit: OpenAIRealtimeCompat | undefined =
		model.api === "openai-realtime" ? (model as RealtimeModel<"openai-realtime">).compat : undefined;

	let defaults: ResolvedOpenAIRealtimeCompat;
	if (model.provider === "xai" || host === "api.x.ai" || host === "api.grok.com") {
		defaults = {
			sessionFormat: "flat",
			turnDetection: "server_vad",
			authHeader: "bearer",
			modelSelection: "query",
			inputTranscriptionModel: null,
		};
	} else if (model.provider === "elevenlabs" || host === "api.elevenlabs.io") {
		defaults = {
			sessionFormat: "openai-ga",
			turnDetection: "semantic_vad",
			authHeader: "xi-api-key",
			modelSelection: "session",
			inputTranscriptionModel: null,
		};
	} else {
		defaults = {
			sessionFormat: "openai-ga",
			turnDetection: "server_vad",
			authHeader: "bearer",
			modelSelection: "query",
			inputTranscriptionModel: "gpt-transcribe",
		};
	}

	return {
		sessionFormat: explicit?.sessionFormat ?? defaults.sessionFormat,
		turnDetection: explicit?.turnDetection ?? defaults.turnDetection,
		authHeader: explicit?.authHeader ?? defaults.authHeader,
		modelSelection: explicit?.modelSelection ?? defaults.modelSelection,
		inputTranscriptionModel:
			explicit?.inputTranscriptionModel !== undefined
				? explicit.inputTranscriptionModel
				: defaults.inputTranscriptionModel,
	};
}

/** Build the WebSocket endpoint URL for an OpenAI Realtime-compatible model. */
export function resolveRealtimeWebSocketUrl(
	model: RealtimeModel<RealtimeApi>,
	compat: ResolvedOpenAIRealtimeCompat,
): string {
	const raw = model.baseUrl.trim() || "https://api.openai.com/v1";
	const url = new URL(raw);
	if (url.protocol === "https:") url.protocol = "wss:";
	else if (url.protocol === "http:") url.protocol = "ws:";
	const trimmedPath = url.pathname.replace(/\/+$/u, "");
	url.pathname = trimmedPath.endsWith("/realtime") ? trimmedPath : `${trimmedPath}/realtime`;
	if (compat.modelSelection === "query") {
		url.searchParams.set("model", model.id);
	}
	return url.toString();
}

function convertTools(tools: readonly Tool[] | undefined): Record<string, unknown>[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	return tools.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));
}

function buildSessionUpdate(
	model: RealtimeModel<RealtimeApi>,
	context: RealtimeContext,
	options: RealtimeOptions | undefined,
	compat: ResolvedOpenAIRealtimeCompat,
): Record<string, unknown> {
	const tools = convertTools(context.tools);
	const instructions = context.systemPrompt ? sanitizeSurrogates(context.systemPrompt) : undefined;
	const inputFormat = { type: "audio/pcm", rate: model.inputSampleRate };
	const outputFormat = { type: "audio/pcm", rate: model.outputSampleRate };

	if (compat.sessionFormat === "flat") {
		const session: Record<string, unknown> = {
			...(compat.modelSelection === "session" ? { model: model.id } : {}),
			...(instructions ? { instructions } : {}),
			...(options?.voice ? { voice: options.voice } : {}),
			...(tools ? { tools } : {}),
			turn_detection: { type: compat.turnDetection },
			audio: {
				input: { format: inputFormat },
				output: { format: outputFormat },
			},
		};
		return { type: "session.update", session };
	}

	const inputAudio: Record<string, unknown> = {
		format: inputFormat,
		turn_detection: { type: compat.turnDetection },
	};
	if (options?.inputAudioTranscription !== false && compat.inputTranscriptionModel) {
		inputAudio.transcription = { model: compat.inputTranscriptionModel };
	}
	const outputAudio: Record<string, unknown> = {
		format: outputFormat,
		...(options?.voice ? { voice: options.voice } : {}),
	};
	const session: Record<string, unknown> = {
		type: "realtime",
		...(compat.modelSelection === "session" ? { model: model.id } : {}),
		output_modalities: ["audio"],
		...(instructions ? { instructions } : {}),
		...(tools ? { tools } : {}),
		audio: { input: inputAudio, output: outputAudio },
	};
	return { type: "session.update", session };
}

function formatToolResultOutput(content: string | (TextContent | ImageContent)[], isError: boolean): string {
	const text =
		typeof content === "string"
			? sanitizeSurrogates(content)
			: content
					.filter((block): block is TextContent => block.type === "text")
					.map((block) => sanitizeSurrogates(block.text))
					.join("\n");
	if (isError) {
		return JSON.stringify({ error: text || "Tool execution failed" });
	}
	return text;
}

function convertInitialMessages(messages: readonly Message[], supportsImageInput: boolean): Record<string, unknown>[] {
	const events: Record<string, unknown>[] = [];
	for (const msg of messages) {
		if (msg.role === "user") {
			const content: Record<string, unknown>[] = [];
			if (typeof msg.content === "string") {
				const text = sanitizeSurrogates(msg.content);
				if (text) content.push({ type: "input_text", text });
			} else {
				for (const item of msg.content) {
					if (item.type === "text") {
						const text = sanitizeSurrogates(item.text);
						if (text) content.push({ type: "input_text", text });
					} else if (item.type === "image" && supportsImageInput) {
						content.push({
							type: "input_image",
							image_url: `data:${item.mimeType};base64,${item.data}`,
						});
					} else {
						content.push({ type: "input_text", text: `[${item.type}: ${item.mimeType}]` });
					}
				}
			}
			if (content.length > 0) {
				events.push({
					type: "conversation.item.create",
					item: { type: "message", role: "user", content },
				});
			}
		} else if (msg.role === "assistant") {
			const textParts: Record<string, unknown>[] = [];
			for (const block of msg.content) {
				if (block.type === "text" && block.text) {
					textParts.push({ type: "output_text", text: sanitizeSurrogates(block.text) });
				} else if (block.type === "toolCall") {
					if (textParts.length > 0) {
						events.push({
							type: "conversation.item.create",
							item: { type: "message", role: "assistant", content: textParts.splice(0, textParts.length) },
						});
					}
					events.push({
						type: "conversation.item.create",
						item: {
							type: "function_call",
							call_id: block.id,
							name: block.name,
							arguments: JSON.stringify(block.arguments),
						},
					});
				}
			}
			if (textParts.length > 0) {
				events.push({
					type: "conversation.item.create",
					item: { type: "message", role: "assistant", content: textParts },
				});
			}
		} else if (msg.role === "toolResult") {
			events.push({
				type: "conversation.item.create",
				item: {
					type: "function_call_output",
					call_id: msg.toolCallId,
					output: formatToolResultOutput(msg.content, msg.isError),
				},
			});
		}
	}
	return events;
}

/** Convert OpenAI Realtime `response.done` usage into `Usage` with per-modality audio token breakdown and cost. */
export function extractOpenAIRealtimeUsage(
	model: RealtimeModel<RealtimeApi>,
	raw: OpenAIRealtimeUsagePayload | undefined,
): Usage {
	if (!raw) return emptyRealtimeUsage();
	const inputDetails = raw.input_token_details;
	const outputDetails = raw.output_token_details;
	const cacheRead = inputDetails?.cached_tokens ?? 0;
	const input = Math.max(0, (raw.input_tokens ?? 0) - cacheRead);
	const output = raw.output_tokens ?? 0;
	const audioCacheRead = Math.min(cacheRead, inputDetails?.cached_tokens_details?.audio_tokens ?? 0);
	const rawAudioInput = inputDetails?.audio_tokens ?? 0;
	const audioInput = Math.min(input, Math.max(0, rawAudioInput - audioCacheRead));
	const audioOutput = Math.min(output, outputDetails?.audio_tokens ?? 0);

	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		...(audioInput > 0 ? { audioInput } : {}),
		...(audioOutput > 0 ? { audioOutput } : {}),
		...(audioCacheRead > 0 ? { audioCacheRead } : {}),
		totalTokens: raw.total_tokens ?? input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

function parseToolArguments(raw: string): { arguments: JsonObject; argumentsError?: string } {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return { arguments: {} };
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (isRecord(parsed)) {
			return { arguments: parsed as JsonObject };
		}
		return {
			arguments: {},
			argumentsError: `Tool arguments must be a JSON object, received: ${trimmed}`,
		};
	} catch (error) {
		return {
			arguments: {},
			argumentsError: `Invalid tool arguments JSON (${toError(error, "parse error").message}): ${trimmed}`,
		};
	}
}

function decodeMessageData(data: unknown): string | Promise<string | null> | null {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return textDecoder.decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) {
		return textDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}
	if (typeof Blob !== "undefined" && data instanceof Blob) {
		return data.text();
	}
	return null;
}

function createWebSocket(url: string, headers: Record<string, string>, env?: ProviderEnv): WebSocketLike {
	const Ctor = (globalThis as { WebSocket?: unknown }).WebSocket as WebSocketConstructor | undefined;
	if (typeof Ctor !== "function") {
		throw new Error("WebSocket transport is not available in this runtime");
	}
	const isBun = typeof process !== "undefined" && Boolean(process.versions?.bun);
	if (isBun) {
		const proxyUrl = resolveHttpProxyUrlForTarget(url.replace(/^wss:/u, "https:").replace(/^ws:/u, "http:"), env);
		return new Ctor(url, { headers, ...(proxyUrl ? { proxy: proxyUrl.toString() } : {}) });
	}
	return new Ctor(url, { headers });
}

function closeSocketSilently(socket: WebSocketLike | undefined, code?: number, reason?: string): void {
	if (!socket) return;
	try {
		if (code !== undefined) socket.close(code, reason);
		else socket.close();
	} catch {
		// Ignore close errors on already-closed sockets.
	}
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
	if (map.has(key)) map.delete(key);
	map.set(key, value);
	if (map.size > maxSize) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
}

function formatServerError(rawError: unknown): { message: string; code?: string } {
	if (!isRecord(rawError)) return { message: "OpenAI Realtime server error" };
	const code = typeof rawError.code === "string" ? rawError.code : undefined;
	const type = typeof rawError.type === "string" ? rawError.type : undefined;
	const baseMessage = typeof rawError.message === "string" ? rawError.message : "OpenAI Realtime server error";
	const prefix = [type, code].filter(Boolean).join("/");
	return { message: prefix ? `${prefix}: ${baseMessage}` : baseMessage, code };
}

/**
 * Connect to an OpenAI Realtime API-compatible WebSocket session (OpenAI GA Realtime,
 * xAI Grok Voice Agent, ElevenLabs Realtime, or custom compatible endpoints).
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

	const compat = resolveOpenAIRealtimeCompat(model);
	const wsUrl = resolveRealtimeWebSocketUrl(model, compat);
	const authHeaders: Record<string, string> =
		compat.authHeader === "xi-api-key" ? { "xi-api-key": apiKey } : { Authorization: `Bearer ${apiKey}` };
	const headers =
		providerHeadersToRecord(
			getIdentityHeaders(model, options?.identity),
			authHeaders,
			model.headers,
			options?.headers,
		) ?? {};

	let sessionUpdatePayload: unknown = buildSessionUpdate(model, context, options, compat);
	if (options?.onPayload) {
		const replaced = await options.onPayload(sessionUpdatePayload, model);
		if (replaced !== undefined) sessionUpdatePayload = replaced;
		if (options.signal?.aborted) {
			throw new Error("Realtime session aborted before connect");
		}
	}

	let closed = false;
	let activeSocket: WebSocketLike | undefined;
	let removeAbortListener: (() => void) | undefined;
	let removeSocketListeners: (() => void) | undefined;

	let hasActiveResponse = false;
	let interruptedCurrentResponse = false;
	let hasUncommittedAudio = false;
	let pendingToolResponseCreate = false;
	let toolCallCounter = 0;

	const pendingToolCalls = new Set<string>();
	const functionItemNames = new Map<string, string>();
	// Tracks input transcription items that already emitted incremental deltas or snapshots.
	const inputTranscriptProgress = new Map<string, { mode: "delta" | "snapshot"; text: string }>();
	let messageChain: Promise<void> = Promise.resolve();

	const shutdown = (reason: RealtimeCloseReason, message?: string): void => {
		if (closed) return;
		closed = true;
		removeAbortListener?.();
		removeAbortListener = undefined;
		removeSocketListeners?.();
		removeSocketListeners = undefined;
		const socket = activeSocket;
		activeSocket = undefined;
		closeSocketSilently(socket, 1000, reason);
		events.close(reason, message);
	};

	const events = new RealtimeEventQueue(() => shutdown("closed"));

	const sendJson = (payload: unknown): void => {
		if (closed || !activeSocket) return;
		try {
			activeSocket.send(JSON.stringify(payload));
		} catch (error) {
			const err = toError(error, "OpenAI Realtime send failed");
			events.push({ type: "error", error: err });
			shutdown("error", err.message);
		}
	};

	const handleServerEvent = (msg: Record<string, unknown>): void => {
		if (closed) return;
		const type = typeof msg.type === "string" ? msg.type : "";
		switch (type) {
			case "response.created":
				hasActiveResponse = true;
				interruptedCurrentResponse = false;
				return;

			case "response.output_audio.delta":
			case "response.audio.delta": {
				if (typeof msg.delta === "string" && msg.delta.length > 0) {
					events.push({ type: "audio", data: decodeBase64(msg.delta) });
				}
				return;
			}

			case "response.output_audio_transcript.delta":
			case "response.audio_transcript.delta": {
				if (options?.outputAudioTranscription !== false && typeof msg.delta === "string" && msg.delta.length > 0) {
					events.push({ type: "output_transcript", delta: msg.delta });
				}
				return;
			}

			case "response.output_text.delta":
			case "response.text.delta": {
				if (typeof msg.delta === "string" && msg.delta.length > 0) {
					events.push({ type: "output_transcript", delta: msg.delta });
				}
				return;
			}

			case "conversation.item.input_audio_transcription.delta": {
				if (options?.inputAudioTranscription === false) return;
				const delta = typeof msg.delta === "string" ? msg.delta : "";
				const itemId = typeof msg.item_id === "string" ? msg.item_id : undefined;
				if (delta.length > 0) {
					if (itemId)
						setBoundedMap(
							inputTranscriptProgress,
							itemId,
							{ mode: "delta", text: "" },
							MAX_TRACKED_TRANSCRIPT_ITEMS,
						);
					events.push({ type: "input_transcript", delta });
				}
				return;
			}

			case "conversation.item.input_audio_transcription.updated": {
				// xAI Grok Voice streams cumulative snapshots rather than incremental deltas.
				if (options?.inputAudioTranscription === false) return;
				const transcript = typeof msg.transcript === "string" ? msg.transcript : "";
				const itemId = typeof msg.item_id === "string" ? msg.item_id : "__default__";
				const previous = inputTranscriptProgress.get(itemId);
				const prevText = previous?.mode === "snapshot" ? previous.text : "";
				const delta = transcript.startsWith(prevText) ? transcript.slice(prevText.length) : transcript;
				setBoundedMap(
					inputTranscriptProgress,
					itemId,
					{ mode: "snapshot", text: transcript },
					MAX_TRACKED_TRANSCRIPT_ITEMS,
				);
				if (delta.length > 0) {
					events.push({ type: "input_transcript", delta });
				}
				return;
			}

			case "conversation.item.input_audio_transcription.completed": {
				if (options?.inputAudioTranscription === false) return;
				const transcript = typeof msg.transcript === "string" ? msg.transcript : "";
				const itemId = typeof msg.item_id === "string" ? msg.item_id : undefined;
				const previous = itemId ? inputTranscriptProgress.get(itemId) : undefined;
				if (itemId) inputTranscriptProgress.delete(itemId);
				if (previous?.mode === "delta") return;
				if (previous?.mode === "snapshot") {
					if (transcript.startsWith(previous.text) && transcript.length > previous.text.length) {
						events.push({ type: "input_transcript", delta: transcript.slice(previous.text.length) });
					}
					return;
				}
				if (transcript.length > 0) {
					events.push({ type: "input_transcript", delta: transcript });
				}
				return;
			}

			case "conversation.item.input_audio_transcription.failed": {
				if (options?.inputAudioTranscription === false) return;
				const { message } = formatServerError(msg.error);
				events.push({ type: "error", error: new Error(`Input audio transcription failed: ${message}`) });
				return;
			}

			case "input_audio_buffer.speech_started": {
				if (hasActiveResponse && !interruptedCurrentResponse) {
					interruptedCurrentResponse = true;
					events.push({ type: "interrupted" });
				}
				return;
			}

			case "input_audio_buffer.committed":
			case "input_audio_buffer.cleared": {
				hasUncommittedAudio = false;
				return;
			}

			case "response.output_item.added": {
				if (isRecord(msg.item) && msg.item.type === "function_call") {
					const itemId = typeof msg.item.id === "string" ? msg.item.id : undefined;
					const callId = typeof msg.item.call_id === "string" ? msg.item.call_id : undefined;
					const name = typeof msg.item.name === "string" ? msg.item.name : undefined;
					if (name) {
						if (itemId) setBoundedMap(functionItemNames, itemId, name, MAX_TRACKED_FUNCTION_ITEMS);
						if (callId) setBoundedMap(functionItemNames, callId, name, MAX_TRACKED_FUNCTION_ITEMS);
					}
				}
				return;
			}

			case "response.function_call_arguments.done": {
				const itemId = typeof msg.item_id === "string" ? msg.item_id : undefined;
				const callId =
					(typeof msg.call_id === "string" && msg.call_id.length > 0 ? msg.call_id : undefined) ??
					itemId ??
					`call_${++toolCallCounter}`;
				const name =
					(typeof msg.name === "string" && msg.name.length > 0 ? msg.name : undefined) ??
					functionItemNames.get(callId) ??
					(itemId ? functionItemNames.get(itemId) : undefined) ??
					"";
				const rawArgs = typeof msg.arguments === "string" ? msg.arguments : "";
				const { arguments: parsedArgs, argumentsError } = parseToolArguments(rawArgs);
				pendingToolCalls.add(callId);
				const toolCall: ToolCall = {
					type: "toolCall",
					id: callId,
					name,
					arguments: parsedArgs,
					...(argumentsError ? { argumentsError } : {}),
				};
				events.push({ type: "tool_call", toolCall });
				return;
			}

			case "response.done": {
				hasActiveResponse = false;
				const response = isRecord(msg.response) ? msg.response : undefined;
				const status = typeof response?.status === "string" ? response.status : undefined;
				if (status === "cancelled" && !interruptedCurrentResponse) {
					events.push({ type: "interrupted" });
				}
				if (status === "failed") {
					const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
					const { message } = formatServerError(statusDetails?.error ?? { message: "Realtime response failed" });
					events.push({ type: "error", error: new Error(message) });
				}
				interruptedCurrentResponse = false;
				const rawUsage = isRecord(response?.usage) ? (response.usage as OpenAIRealtimeUsagePayload) : undefined;
				events.push({ type: "turn_end", usage: extractOpenAIRealtimeUsage(model, rawUsage) });
				if (pendingToolResponseCreate && pendingToolCalls.size === 0) {
					pendingToolResponseCreate = false;
					sendJson({ type: "response.create" });
				}
				return;
			}

			case "error": {
				const { message, code } = formatServerError(msg.error);
				if (code === "response_cancel_not_active") return;
				events.push({ type: "error", error: new Error(message) });
				return;
			}

			default:
				return;
		}
	};

	// Open WebSocket and complete the session.update -> session.updated handshake before resolving.
	const connectTimeoutMs =
		options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? options.timeoutMs
			: DEFAULT_CONNECT_TIMEOUT_MS;

	const socket = createWebSocket(wsUrl, headers, options?.env);
	const earlyMessages: Record<string, unknown>[] = [];
	let phase: "handshake" | "live" = "handshake";
	let readyForLiveDispatch = false;
	let settleHandshake: { resolve: () => void; reject: (error: Error) => void } | undefined;
	let connectTimeout: ReturnType<typeof setTimeout> | undefined;

	const clearHandshakeTimers = () => {
		if (connectTimeout !== undefined) {
			clearTimeout(connectTimeout);
			connectTimeout = undefined;
		}
		socket.removeEventListener("open", onOpen);
		options?.signal?.removeEventListener("abort", onConnectAbort);
	};

	const failHandshake = (error: Error) => {
		if (phase !== "handshake" || !settleHandshake) return;
		const { reject } = settleHandshake;
		settleHandshake = undefined;
		clearHandshakeTimers();
		removeSocketListeners?.();
		removeSocketListeners = undefined;
		closeSocketSilently(socket, 1000, "connect_failed");
		reject(error);
	};

	const succeedHandshake = () => {
		if (phase !== "handshake" || !settleHandshake) return;
		const { resolve } = settleHandshake;
		settleHandshake = undefined;
		phase = "live";
		clearHandshakeTimers();
		resolve();
	};

	const onOpen: WebSocketListener = () => {
		try {
			socket.send(JSON.stringify(sessionUpdatePayload));
		} catch (error) {
			failHandshake(toError(error, "Failed to send initial session.update"));
		}
	};

	const onConnectAbort = () => {
		failHandshake(new Error("Realtime session aborted during connect"));
	};

	const processTextFrame = (text: string | null) => {
		if (closed || text === null) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			const parseError = new Error(`Invalid OpenAI Realtime JSON: ${toError(error, "parse error").message}`);
			if (phase === "handshake") {
				failHandshake(parseError);
			} else {
				events.push({ type: "error", error: parseError });
			}
			return;
		}
		if (!isRecord(parsed)) return;
		if (phase === "handshake") {
			if (parsed.type === "session.updated") {
				succeedHandshake();
				return;
			}
			if (parsed.type === "error") {
				const { message } = formatServerError(parsed.error);
				failHandshake(new Error(message));
				return;
			}
			if (parsed.type !== "session.created") {
				earlyMessages.push(parsed);
			}
			return;
		}
		if (!readyForLiveDispatch) {
			earlyMessages.push(parsed);
			return;
		}
		handleServerEvent(parsed);
	};

	const onMessage: WebSocketListener = (event) => {
		const data = isRecord(event) ? event.data : undefined;
		const decoded = decodeMessageData(data);
		if (typeof decoded === "string" || decoded === null) {
			processTextFrame(decoded);
			return;
		}
		messageChain = messageChain.then(async () => {
			processTextFrame(await decoded);
		});
	};

	const onError: WebSocketListener = (event) => {
		if (phase === "handshake") {
			failHandshake(toError(event, "OpenAI Realtime WebSocket connection error"));
			return;
		}
		if (closed) return;
		events.push({ type: "error", error: toError(event, "OpenAI Realtime WebSocket error") });
	};

	const onClose: WebSocketListener = (event) => {
		const code = isRecord(event) && typeof event.code === "number" ? event.code : undefined;
		const reason = isRecord(event) && typeof event.reason === "string" && event.reason ? event.reason : undefined;
		if (phase === "handshake") {
			const detail =
				reason ?? (code !== undefined ? `WebSocket closed (${code})` : "WebSocket closed during connect");
			failHandshake(new Error(detail));
			return;
		}
		if (closed) return;
		if (code !== undefined && code !== 1000 && code !== 1001) {
			const detail = reason ?? `WebSocket closed (${code})`;
			events.push({ type: "error", error: new Error(detail) });
			shutdown("error", detail);
		} else {
			shutdown("closed", reason);
		}
	};

	// Keep a single set of socket listeners from connect through close so frames arriving in the
	// microtask after `session.updated` are buffered instead of dropped.
	socket.addEventListener("open", onOpen);
	socket.addEventListener("message", onMessage);
	socket.addEventListener("error", onError);
	socket.addEventListener("close", onClose);
	removeSocketListeners = () => {
		socket.removeEventListener("open", onOpen);
		socket.removeEventListener("message", onMessage);
		socket.removeEventListener("error", onError);
		socket.removeEventListener("close", onClose);
	};

	await new Promise<void>((resolve, reject) => {
		settleHandshake = { resolve, reject };
		options?.signal?.addEventListener("abort", onConnectAbort, { once: true });
		connectTimeout = setTimeout(() => {
			failHandshake(new Error(`OpenAI Realtime connect timeout after ${connectTimeoutMs}ms`));
		}, connectTimeoutMs);
		if (options?.signal?.aborted) {
			onConnectAbort();
		}
	});

	if (options?.signal?.aborted) {
		removeSocketListeners?.();
		removeSocketListeners = undefined;
		closeSocketSilently(socket, 1000, "aborted");
		throw new Error("Realtime session aborted during connect");
	}

	activeSocket = socket;

	if (options?.signal) {
		const onAbort = () => shutdown("aborted", "Session aborted");
		options.signal.addEventListener("abort", onAbort, { once: true });
		removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
	}

	if (!closed && context.messages?.length) {
		const initialItems = convertInitialMessages(context.messages, model.input.includes("image"));
		for (const itemEvent of initialItems) {
			sendJson(itemEvent);
		}
	}

	if (!closed) {
		events.push({ type: "ready" });
		readyForLiveDispatch = true;
		for (const early of earlyMessages) {
			handleServerEvent(early);
		}
		earlyMessages.length = 0;
	}

	return {
		sendAudio(pcm: Uint8Array): void {
			if (closed || pcm.byteLength === 0) return;
			hasUncommittedAudio = true;
			sendJson({ type: "input_audio_buffer.append", audio: encodeBase64(pcm) });
		},
		endAudio(): void {
			if (closed || !hasUncommittedAudio) return;
			hasUncommittedAudio = false;
			sendJson({ type: "input_audio_buffer.commit" });
			if (!hasActiveResponse) {
				sendJson({ type: "response.create" });
			}
		},
		sendText(text: string): void {
			if (closed) return;
			sendJson({
				type: "conversation.item.create",
				item: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: sanitizeSurrogates(text) }],
				},
			});
			sendJson({ type: "response.create" });
		},
		sendToolResult(id: string, content: string | (TextContent | ImageContent)[], isError = false): void {
			if (closed) return;
			if (!pendingToolCalls.has(id)) {
				events.push({ type: "error", error: new Error(`Unknown tool call id: ${id}`) });
				return;
			}
			pendingToolCalls.delete(id);
			sendJson({
				type: "conversation.item.create",
				item: {
					type: "function_call_output",
					call_id: id,
					output: formatToolResultOutput(content, isError),
				},
			});
			if (pendingToolCalls.size === 0) {
				if (hasActiveResponse) {
					pendingToolResponseCreate = true;
				} else {
					pendingToolResponseCreate = false;
					sendJson({ type: "response.create" });
				}
			}
		},
		interrupt(): void {
			if (closed) return;
			sendJson({ type: "response.cancel" });
		},
		close(): void {
			shutdown("closed");
		},
		[Symbol.asyncIterator](): AsyncIterator<RealtimeEvent> {
			return events[Symbol.asyncIterator]();
		},
	};
}
