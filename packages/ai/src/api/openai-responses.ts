import OpenAI, { toFile } from "openai";
import type { Tool as OpenAITool, ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { clampThinkingLevel } from "../models.ts";
import { isOpenCodeGoModel } from "../providers/opencode-headers.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Model,
	OpenAIResponsesCompat,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TranscriptContext,
	Usage,
	VideoContent,
} from "../types.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { headersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { getDeclaredTools, resolveTranscript } from "../utils/transcript.ts";
import { createGrammarToolInputProperties } from "./constrained-sampling.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import { prepareResponsesPrompt, processResponsesStream } from "./openai-responses-shared.ts";
import { buildBaseOptions, resolveSamplingParams } from "./simple-options.ts";

const OPENAI_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
// OpenAI Responses rejects max_output_tokens below 16: https://github.com/earendil-works/pi/issues/6265
const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;
const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const CHATGPT_WORKSPACE_LIMIT_HINT =
	"You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.";
// Fixed reasoning.effort while configuration_update items carry the thinking level.
const CONFIGURATION_UPDATE_REQUEST_EFFORT = "medium";
const MAX_VIDEO_UPLOAD_SESSIONS = 10_000;
// OpenAI Files API accepts expires_after.seconds in [3600, 2592000].
const SESSION_VIDEO_UPLOAD_EXPIRY_SECONDS = 86_400;
const EPHEMERAL_VIDEO_UPLOAD_EXPIRY_SECONDS = 3_600;
// Re-upload shortly before the server-side file expires so a request never sends a dead file_id.
const VIDEO_UPLOAD_EXPIRY_BUFFER_MS = 60_000;

interface UploadedVideoEntry {
	fileIdPromise: Promise<string>;
	expiresAt: number;
	deleteFile?: () => Promise<void>;
	cleanedUp: boolean;
	deleted: boolean;
}

const sessionVideoUploads = new Map<string, Map<string, UploadedVideoEntry>>();
const hashingVideoSessions = new Map<string, Set<{ cleaned: boolean }>>();

function deleteUploadedVideoOnce(entry: UploadedVideoEntry): void {
	if (entry.deleted || !entry.deleteFile) return;
	entry.deleted = true;
	void entry.deleteFile().catch(() => {});
}

function deleteUploadedVideoEntry(entry: UploadedVideoEntry): void {
	entry.cleanedUp = true;
	deleteUploadedVideoOnce(entry);
}

function cleanupSessionVideoUploads(sessionId?: string): void {
	if (sessionId) {
		for (const token of hashingVideoSessions.get(sessionId) ?? []) token.cleaned = true;
		const entries = sessionVideoUploads.get(sessionId);
		sessionVideoUploads.delete(sessionId);
		for (const entry of entries?.values() ?? []) deleteUploadedVideoEntry(entry);
		return;
	}
	for (const tokens of hashingVideoSessions.values()) {
		for (const token of tokens) token.cleaned = true;
	}
	for (const entries of sessionVideoUploads.values()) {
		for (const entry of entries.values()) deleteUploadedVideoEntry(entry);
	}
	sessionVideoUploads.clear();
}

registerSessionResourceCleanup(cleanupSessionVideoUploads);

function getOrCreateSessionVideoMap(sessionId: string): Map<string, UploadedVideoEntry> {
	let entries = sessionVideoUploads.get(sessionId);
	if (entries) {
		// Re-insert so Map order stays oldest-first for the cap.
		sessionVideoUploads.delete(sessionId);
		sessionVideoUploads.set(sessionId, entries);
		return entries;
	}
	entries = new Map<string, UploadedVideoEntry>();
	sessionVideoUploads.set(sessionId, entries);
	if (sessionVideoUploads.size > MAX_VIDEO_UPLOAD_SESSIONS) {
		const oldestKey = sessionVideoUploads.keys().next().value;
		if (oldestKey !== undefined) cleanupSessionVideoUploads(oldestKey);
	}
	return entries;
}

function decodeBase64(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function videoFilenameForMimeType(mimeType: string): string {
	const normalized = mimeType.split(";")[0]?.trim().toLowerCase();
	switch (normalized) {
		case "video/mp4":
			return "video.mp4";
		case "video/webm":
			return "video.webm";
		case "video/quicktime":
		case "video/mov":
			return "video.mov";
		case "video/mpeg":
		case "video/mpg":
			return "video.mpeg";
		case "video/avi":
		case "video/x-msvideo":
			return "video.avi";
		case "video/x-flv":
			return "video.flv";
		case "video/3gpp":
			return "video.3gp";
		default:
			return "video.mp4";
	}
}

async function hashVideoContent(baseUrl: string, apiKey: string, video: VideoContent): Promise<string> {
	const encoded = new TextEncoder().encode(`${baseUrl}\0${apiKey}\0${video.mimeType}\0${video.data}`);
	const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function collectUserVideos(context: TranscriptContext): VideoContent[] {
	const videos: VideoContent[] = [];
	for (const message of context.messages) {
		if (message.role !== "user" || typeof message.content === "string") continue;
		for (const item of message.content) {
			if (item.type === "video") videos.push(item);
		}
	}
	return videos;
}

async function uploadVideosForRequest(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	client: OpenAI,
	apiKey: string,
	cacheSessionId: string | undefined,
	options: OpenAIResponsesOptions | undefined,
	requestOptions: { signal?: AbortSignal; timeout?: number; maxRetries: number },
): Promise<{
	videoFileIds: Map<VideoContent, string>;
	videoHashToFileId: Map<string, string>;
	videoFileIdToHash: Map<string, string>;
	cleanupEphemeral: () => void;
}> {
	const videoFileIds = new Map<VideoContent, string>();
	const videoHashToFileId = new Map<string, string>();
	const videoFileIdToHash = new Map<string, string>();
	if (!model.input.includes("video")) {
		return { videoFileIds, videoHashToFileId, videoFileIdToHash, cleanupEphemeral: () => {} };
	}
	const videos = collectUserVideos(context);
	if (videos.length === 0) {
		return { videoFileIds, videoHashToFileId, videoFileIdToHash, cleanupEphemeral: () => {} };
	}

	const hashingToken = cacheSessionId ? { cleaned: false } : undefined;
	if (cacheSessionId && hashingToken) {
		let tokens = hashingVideoSessions.get(cacheSessionId);
		if (!tokens) {
			tokens = new Set();
			hashingVideoSessions.set(cacheSessionId, tokens);
		}
		tokens.add(hashingToken);
	}
	let hashedVideos: Array<{ video: VideoContent; cacheKey: string }>;
	try {
		// Hash all videos before touching sessionVideoUploads so a concurrent cleanupSessionResources()
		// during hashing cannot detach the map before upload entries are registered.
		hashedVideos = await Promise.all(
			videos.map(async (video) => ({ video, cacheKey: await hashVideoContent(model.baseUrl, apiKey, video) })),
		);
	} finally {
		if (cacheSessionId && hashingToken) {
			const tokens = hashingVideoSessions.get(cacheSessionId);
			tokens?.delete(hashingToken);
			if (tokens && tokens.size === 0) hashingVideoSessions.delete(cacheSessionId);
		}
	}
	if (options?.signal?.aborted) {
		throw new Error("Request was aborted");
	}

	// If cleanup ran for this session (or globally) while hashing was in flight, treat uploads as
	// ephemeral so they are cleaned up when this request finishes instead of leaking in the cache.
	const sessionId = hashingToken?.cleaned ? undefined : cacheSessionId;
	const cache = sessionId ? getOrCreateSessionVideoMap(sessionId) : new Map<string, UploadedVideoEntry>();
	const expirySeconds = sessionId ? SESSION_VIDEO_UPLOAD_EXPIRY_SECONDS : EPHEMERAL_VIDEO_UPLOAD_EXPIRY_SECONDS;
	const cleanupEphemeral = () => {
		if (sessionId) return;
		for (const entry of cache.values()) deleteUploadedVideoEntry(entry);
		cache.clear();
	};

	const startUpload = (cacheKey: string, video: VideoContent): UploadedVideoEntry => {
		const entry: UploadedVideoEntry = {
			cleanedUp: false,
			deleted: false,
			expiresAt: Date.now() + expirySeconds * 1000,
			fileIdPromise: Promise.resolve(""),
		};
		entry.fileIdPromise = (async () => {
			const bytes = decodeBase64(video.data);
			const filename = videoFilenameForMimeType(video.mimeType);
			const uploaded = await retryProviderRequest(
				async () =>
					client.files.create(
						{
							file: await toFile(bytes, filename, { type: video.mimeType }),
							purpose: "user_data",
							expires_after: {
								anchor: "created_at",
								seconds: expirySeconds,
							},
						},
						requestOptions,
					),
				{
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
					onErrorResponse: (errorResponse) => options?.onResponse?.(errorResponse, model),
				},
			);
			entry.expiresAt = Date.now() + expirySeconds * 1000;
			entry.deleteFile = () => client.files.delete(uploaded.id).then(() => undefined);
			if (entry.cleanedUp) deleteUploadedVideoOnce(entry);
			return uploaded.id;
		})();
		entry.fileIdPromise.catch(() => {
			if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
		});
		cache.set(cacheKey, entry);
		return entry;
	};

	const now = Date.now();
	const pending = hashedVideos.map(({ video, cacheKey }) => {
		const existing = cache.get(cacheKey);
		if (existing && now < existing.expiresAt - VIDEO_UPLOAD_EXPIRY_BUFFER_MS) {
			return { video, cacheKey, entry: existing };
		}
		if (existing) {
			cache.delete(cacheKey);
			deleteUploadedVideoEntry(existing);
		}
		return { video, cacheKey, entry: startUpload(cacheKey, video) };
	});

	const settled = await Promise.allSettled(
		pending.map(async ({ video, cacheKey, entry }) => {
			const fileId = await entry.fileIdPromise;
			videoFileIds.set(video, fileId);
			videoHashToFileId.set(cacheKey, fileId);
			videoFileIdToHash.set(fileId, cacheKey);
		}),
	);
	const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
	if (rejected) {
		cleanupEphemeral();
		throw rejected.reason;
	}

	return { videoFileIds, videoHashToFileId, videoFileIdToHash, cleanupEphemeral };
}

/**
 * OpenAI API keys start with `sk-`; a different credential sent directly to OpenAI
 * is a Sign in with ChatGPT access token.
 */
function isChatGPTSignIn(model: Model<"openai-responses">, apiKey: string | undefined): boolean {
	return (
		model.provider === "openai" &&
		model.baseUrl === "https://api.openai.com/v1" &&
		apiKey !== undefined &&
		!apiKey.startsWith("sk-")
	);
}

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== null && value.trim().length > 0) return true;
	}
	return false;
}

function getClientApiKey(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): string {
	if (apiKey) return apiKey;
	if (hasHeader(headers, "authorization") || hasHeader(headers, "cf-aig-authorization")) return "unused";
	throw new Error(`No API key for provider: ${provider}`);
}

function detectSessionAffinityFormat(model: Pick<Model<"openai-responses">, "provider" | "baseUrl">) {
	return model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai") ? "openrouter" : "openai";
}

/**
 * Resolve cache retention preference.
 * Defaults to "short" and uses PI_CACHE_RETENTION for backward compatibility.
 */
function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	if (getProviderEnvValue("PI_CACHE_RETENTION", env) === "long") {
		return "long";
	}
	return "short";
}

function getCompat(model: Model<"openai-responses">): Required<OpenAIResponsesCompat> {
	return {
		supportsDeveloperRole: model.compat?.supportsDeveloperRole ?? true,
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? detectSessionAffinityFormat(model),
		promptCacheKeyMode: model.compat?.promptCacheKeyMode ?? "auto",
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
		supportsStrictMode: model.compat?.supportsStrictMode ?? false,
		supportsOpenAIGrammarTools: model.compat?.supportsOpenAIGrammarTools ?? false,
		supportsAdditionalTools: model.compat?.supportsAdditionalTools ?? false,
		supportsToolSearch: model.compat?.supportsToolSearch ?? false,
		supportsExplicitPromptCacheMode: model.compat?.supportsExplicitPromptCacheMode ?? false,
		supportsMaxOutputTokens: model.compat?.supportsMaxOutputTokens ?? true,
		supportsMidConvoEffort: model.compat?.supportsMidConvoEffort ?? false,
	};
}

/** Effort to send in configuration_update items, or undefined to send it as reasoning.effort. */
function getConfigurationUpdateEffort(
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
	compat: Required<OpenAIResponsesCompat>,
): string | undefined {
	if (
		!compat.supportsMidConvoEffort ||
		!options?.reasoningEffort ||
		// Sign in with ChatGPT rejects configuration_update items.
		isChatGPTSignIn(model, options.apiKey)
	) {
		return undefined;
	}
	return model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
}

function getPromptCacheRetention(
	compat: Required<OpenAIResponsesCompat>,
	cacheRetention: CacheRetention,
): "24h" | undefined {
	return cacheRetention === "long" && compat.supportsLongCacheRetention && !compat.supportsExplicitPromptCacheMode
		? "24h"
		: undefined;
}

function getPromptCacheOptions(
	compat: Required<OpenAIResponsesCompat>,
	cacheRetention: CacheRetention,
): ResponseCreateParamsStreaming["prompt_cache_options"] {
	if (!compat.supportsExplicitPromptCacheMode) return undefined;
	if (cacheRetention === "none") return { mode: "explicit" };
	if (cacheRetention === "long" && compat.supportsLongCacheRetention) return { ttl: "30m" };
	return undefined;
}

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions {
	reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "detailed" | "concise" | null;
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	toolChoice?: ResponseCreateParamsStreaming["tool_choice"];
}

/**
 * Generate function for OpenAI Responses API
 */
export const stream: StreamFunction<"openai-responses", OpenAIResponsesOptions> = (
	model: Model<"openai-responses">,
	context: TranscriptContext,
	options?: OpenAIResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const normalizedContext = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);

	// Start async processing
	(async () => {
		const compat = getCompat(model);
		const configurationUpdateEffort = getConfigurationUpdateEffort(model, options, compat);
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api as Api,
			provider: model.provider,
			model: model.id,
			...(configurationUpdateEffort === undefined ? {} : { providerThinkingLevel: configurationUpdateEffort }),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};

		let cleanupEphemeralVideos: (() => void) | undefined;
		try {
			// Create OpenAI client
			const apiKey = getClientApiKey(model.provider, options?.apiKey, options?.headers);
			const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			const grammarToolInputProperties = createGrammarToolInputProperties(
				getDeclaredTools(normalizedContext.messages),
				compat.supportsOpenAIGrammarTools,
			);
			const client = createClient(
				model,
				normalizedContext,
				apiKey,
				options?.headers,
				options?.identity,
				options?.fetch,
				cacheSessionId,
			);
			const requestOptions = {
				...(options?.signal ? { signal: options.signal } : {}),
				...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
				maxRetries: 0,
			};
			const { videoFileIds, videoHashToFileId, videoFileIdToHash, cleanupEphemeral } = await uploadVideosForRequest(
				model,
				normalizedContext,
				client,
				apiKey,
				cacheSessionId,
				options,
				requestOptions,
			);
			cleanupEphemeralVideos = cleanupEphemeral;
			let params = buildParams(
				model,
				normalizedContext,
				options,
				compat,
				grammarToolInputProperties,
				configurationUpdateEffort,
				videoFileIds,
				videoHashToFileId,
			);
			const nextParams = await options?.onPayload?.(params, model);
			if (nextParams !== undefined) {
				params = nextParams as ResponseCreateParamsStreaming;
			}
			const { data: openaiStream, response } = await retryProviderRequest(
				() => client.responses.create(params, requestOptions).withResponse(),
				{
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
					onErrorResponse: (errorResponse) => options?.onResponse?.(errorResponse, model),
				},
			);
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			stream.push({ type: "start", partial: output });

			await processResponsesStream(openaiStream, output, stream, model, {
				onProviderStreamEvent: options?.onProviderStreamEvent,
				serviceTier: options?.serviceTier,
				grammarToolInputProperties,
				videoFileIdToHash,
				inferLongCacheWrite1h: isOpenCodeGoModel(model) && params.prompt_cache_retention === "24h",
				applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
			});

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("OpenAI Responses stream ended without a stop reason");
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			const errorMessage = formatProviderError(
				normalizeProviderError(error),
				`${model.provider === "openai" ? "OpenAI" : model.provider} API error`,
			);
			// Sign in with ChatGPT shares the subscription's usage limit with other apps.
			// On ChatGPT Business plans, the workspace admin also sets a per-user limit.
			if (errorMessage.includes("subscription_sharing_usage_limit_exceeded")) {
				output.errorMessage = `${errorMessage}\nCheck your ChatGPT usage: ${CHATGPT_USAGE_URL}`;
			} else if (errorMessage.includes("subscription_sharing_workplace_individual_usage_limit_exceeded")) {
				output.errorMessage = `${errorMessage}\n${CHATGPT_WORKSPACE_LIMIT_HINT}`;
			} else {
				output.errorMessage = errorMessage;
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			cleanupEphemeralVideos?.();
		}
	})();

	return stream;
};

export const streamSimple: StreamFunction<"openai-responses", SimpleStreamOptions> = (
	model: Model<"openai-responses">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	getClientApiKey(model.provider, options?.apiKey, options?.headers);

	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
	} satisfies OpenAIResponsesOptions;
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;

	return stream(model, context, {
		...base,
		reasoningEffort,
	} satisfies OpenAIResponsesOptions);
};

function createClient(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	apiKey: string,
	optionsHeaders?: ProviderHeaders,
	identity?: ClientIdentity,
	fetch?: typeof globalThis.fetch,
	sessionId?: string,
) {
	const compat = getCompat(model);
	const headers: ProviderHeaders = { ...getIdentityHeaders(model, identity), ...model.headers };
	if (model.provider === "github-copilot") {
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilotHeaders = buildCopilotDynamicHeaders({
			messages: context.messages,
			hasImages,
		});
		Object.assign(headers, copilotHeaders);
	}

	if (sessionId) {
		if (compat.sessionAffinityFormat === "openrouter") {
			headers["x-session-id"] = sessionId;
		} else {
			if (compat.sessionAffinityFormat === "openai") {
				headers["session-id"] = sessionId;
			}
			headers["x-client-request-id"] = sessionId;
		}
	}

	// Merge options headers last so they can override defaults
	if (optionsHeaders) {
		Object.assign(headers, optionsHeaders);
	}

	return new OpenAI({
		apiKey,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders: headers,
	});
}

function buildParams(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	options: OpenAIResponsesOptions | undefined,
	compat: Required<OpenAIResponsesCompat>,
	grammarToolInputProperties: ReadonlyMap<string, string>,
	configurationUpdateEffort: string | undefined,
	videoFileIds?: ReadonlyMap<VideoContent, string>,
	videoHashToFileId?: ReadonlyMap<string, string>,
) {
	const { input, requestTools } = prepareResponsesPrompt(model, context, OPENAI_TOOL_CALL_PROVIDERS, {
		grammarToolInputProperties,
		supportsMidConvoSystemMessages: compat.supportsMidConvoSystemMessages,
		supportsAdditionalTools: compat.supportsAdditionalTools,
		supportsToolSearch: compat.supportsToolSearch,
		toolOptions: {
			supportsStrictMode: compat.supportsStrictMode,
			supportsOpenAIGrammarTools: compat.supportsOpenAIGrammarTools,
		},
		configurationUpdateEffort,
		videoFileIds,
		videoHashToFileId,
	});

	const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
	const sendPromptCacheKey = cacheRetention !== "none" && compat.promptCacheKeyMode !== "disabled";
	// Sign in with ChatGPT rejects these request fields.
	const omitUnsupportedFields = isChatGPTSignIn(model, options?.apiKey);
	const params: ResponseCreateParamsStreaming = {
		model: model.id,
		input,
		stream: true,
		prompt_cache_key: sendPromptCacheKey ? clampOpenAIPromptCacheKey(options?.sessionId) : undefined,
		prompt_cache_retention: omitUnsupportedFields ? undefined : getPromptCacheRetention(compat, cacheRetention),
		prompt_cache_options: omitUnsupportedFields ? undefined : getPromptCacheOptions(compat, cacheRetention),
		store: false,
	};

	if (options?.maxTokens && compat.supportsMaxOutputTokens && !omitUnsupportedFields) {
		params.max_output_tokens = Math.max(options.maxTokens, OPENAI_RESPONSES_MIN_OUTPUT_TOKENS);
	}

	if (options?.temperature !== undefined && !omitUnsupportedFields) {
		params.temperature = options?.temperature;
	}

	if (options?.serviceTier !== undefined) {
		params.service_tier = options.serviceTier;
	}

	const tools: OpenAITool[] = [...requestTools];
	if (videoFileIds && videoFileIds.size > 0) {
		// openai SDK 7.59 does not type the video_read server tool yet.
		tools.push({ type: "video_read", execution: "server" } as unknown as OpenAITool);
	}
	if (tools.length > 0) params.tools = tools;

	if (options?.toolChoice !== undefined) {
		params.tool_choice = options.toolChoice;
	}

	const reasoningEffort = options?.reasoningEffort ?? (options?.reasoningSummary ? "medium" : undefined);
	if (model.reasoning) {
		if (reasoningEffort) {
			const requestedEffort = options?.reasoningEffort
				? (model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort)
				: reasoningEffort;
			const effort = configurationUpdateEffort === undefined ? requestedEffort : CONFIGURATION_UPDATE_REQUEST_EFFORT;
			params.reasoning = {
				effort: effort as NonNullable<typeof params.reasoning>["effort"],
				summary: options?.reasoningSummary || "auto",
			};
			params.include = ["reasoning.encrypted_content"];
		} else if (model.provider !== "github-copilot" && model.thinkingLevelMap?.off !== null) {
			params.reasoning = {
				effort: (model.thinkingLevelMap?.off ?? "none") as NonNullable<typeof params.reasoning>["effort"],
			};
		}
		if (model.provider === "xai") params.include = ["reasoning.encrypted_content"];
		// Stateless (`store: false`) video requests require encrypted reasoning from the first turn
		// so follow-up turns can replay reasoning items alongside video_read items.
		if (videoFileIds && videoFileIds.size > 0 && !params.include?.includes("reasoning.encrypted_content")) {
			params.include = [...(params.include ?? []), "reasoning.encrypted_content"];
		}
	}

	// Last so model and request sampling parameters override named request fields.
	const samplingParams = resolveSamplingParams(model, reasoningEffort ?? "off", options?.samplingParams);
	if (samplingParams) {
		Object.assign(params, samplingParams);
	}

	return params;
}

function getServiceTierCostMultiplier(
	model: Pick<Model<"openai-responses">, "id">,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
): number {
	switch (serviceTier) {
		case "flex":
			return 0.5;
		case "priority":
		case "fast":
			return model.id === "gpt-5.5" ? 2.5 : 2;
		default:
			return 1;
	}
}

function applyServiceTierPricing(
	usage: Usage,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	model: Pick<Model<"openai-responses">, "id">,
) {
	const multiplier = getServiceTierCostMultiplier(model, serviceTier);
	if (multiplier === 1) return;

	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}
