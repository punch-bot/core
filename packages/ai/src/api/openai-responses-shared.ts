import type OpenAI from "openai";
import type {
	Tool as OpenAITool,
	Response,
	ResponseConfigurationUpdateItemParam,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputItem,
	ResponseInputText,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStreamEvent,
	ResponseToolSearchOutputItemParam,
} from "openai/resources/responses/responses.js";
import { calculateCost } from "../models.ts";
import type {
	Api,
	AssistantMessage,
	AudioContent,
	ImageContent,
	Model,
	StopReason,
	StreamOptions,
	SystemMessage,
	TextContent,
	TextSignatureV1,
	ThinkingContent,
	Tool,
	ToolCall,
	TranscriptContext,
	Usage,
	VideoContent,
} from "../types.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import { resolveTranscript, resolveTranscriptTools, type TranscriptToolSupport } from "../utils/transcript.ts";
import {
	appendGrammarToolInputJsonDelta,
	closeGrammarToolInputJson,
	type GrammarToolInputJsonBuffer,
	getGrammarToolInput,
	getJsonSchemaToolParameters,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaStrictSampling,
} from "./constrained-sampling.ts";
import { transformMessages, UNSUPPORTED_USER_VIDEO_PLACEHOLDER } from "./transform-messages.ts";

// =============================================================================
// Utilities
// =============================================================================

function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
					return { id: parsed.id, phase: parsed.phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

const OPENAI_MAX_INLINE_AUDIO_URL_BYTES = 50 * 1024 * 1024;
const OPENAI_PCM_MIN_SAMPLE_RATE = 8_000;
const OPENAI_PCM_MAX_SAMPLE_RATE = 48_000;

function parsePcmSampleRate(mimeType: string): { isPcm: boolean; sampleRate?: number } {
	if (!/^audio\/pcm(?:\s*;|$)/i.test(mimeType)) return { isPcm: false };
	const match = mimeType.match(/;\s*(?:sample_rate|rate)\s*=\s*(\d+)/i);
	if (!match) return { isPcm: true };
	const rate = Number.parseInt(match[1], 10);
	return { isPcm: true, sampleRate: Number.isFinite(rate) ? rate : undefined };
}

function convertResponsesAudio(item: AudioContent): ResponseInputContent {
	const pcm = parsePcmSampleRate(item.mimeType);
	const audioUrl = pcm.isPcm ? `data:audio/pcm;base64,${item.data}` : `data:${item.mimeType};base64,${item.data}`;
	if (audioUrl.length > OPENAI_MAX_INLINE_AUDIO_URL_BYTES) {
		throw new Error(`Inline audio data URL exceeds OpenAI's 50 MiB limit (${audioUrl.length} bytes)`);
	}
	if (pcm.isPcm) {
		if (
			pcm.sampleRate === undefined ||
			pcm.sampleRate < OPENAI_PCM_MIN_SAMPLE_RATE ||
			pcm.sampleRate > OPENAI_PCM_MAX_SAMPLE_RATE
		) {
			throw new Error(
				`OpenAI inline audio/pcm requires a sample rate between ${OPENAI_PCM_MIN_SAMPLE_RATE} and ${OPENAI_PCM_MAX_SAMPLE_RATE} Hz (got "${item.mimeType}")`,
			);
		}
		// openai SDK 7.59 does not type the Responses audio_url/format shape yet.
		return {
			type: "input_audio",
			audio_url: audioUrl,
			format: { type: "audio/pcm", sample_rate: pcm.sampleRate },
		} as unknown as ResponseInputContent;
	}
	// openai SDK 7.59 does not type the Responses audio_url shape yet.
	return {
		type: "input_audio",
		audio_url: audioUrl,
	} as unknown as ResponseInputContent;
}

type ToolResultOutputContent = Array<ResponseInputText | ResponseInputImage>;

function convertToolResultOutput<TApi extends Api>(
	model: Model<TApi>,
	content: readonly (TextContent | ImageContent)[],
): string | ToolResultOutputContent {
	const textResult = content
		.filter((c): c is TextContent => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	const images = content.filter((c): c is ImageContent => c.type === "image");
	const hasText = textResult.trim().length > 0;

	if (images.length === 0 || !model.input.includes("image")) {
		return sanitizeSurrogates(hasText ? textResult : images.length > 0 ? "(see attached image)" : "(no tool output)");
	}

	const output: ToolResultOutputContent = [];
	if (hasText) {
		output.push({ type: "input_text", text: sanitizeSurrogates(textResult) });
	}
	for (const image of images) {
		output.push({
			type: "input_image",
			detail: "auto",
			image_url: `data:${image.mimeType};base64,${image.data}`,
		});
	}
	return output;
}

export interface OpenAIResponsesStreamOptions {
	onProviderStreamEvent?: StreamOptions["onProviderStreamEvent"];
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	/** Maps uploaded video `file_id` -> content hash so server video items can remap file IDs after expiry/restart. */
	videoFileIdToHash?: ReadonlyMap<string, string>;
	inferLongCacheWrite1h?: boolean;
	resolveServiceTier?: (
		responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
		requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => ResponseCreateParamsStreaming["service_tier"] | undefined;
	applyServiceTierPricing?: (
		usage: Usage,
		serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => void;
}

export interface ConvertResponsesMessagesOptions {
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	/** Whether later system messages are sent in place; otherwise they are folded into the leading prompt. */
	supportsMidConvoSystemMessages?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
	toolOptions?: ConvertResponsesToolsOptions;
	/**
	 * Effort for the reply being generated. When set, the thinking level is sent as
	 * configuration_update items instead of a changing reasoning.effort, which would invalidate the
	 * prompt cache. Each item sets the effort from that point on: one goes before every earlier
	 * reply with the level recorded on it (`providerThinkingLevel`), and one with this effort goes
	 * at the end. Earlier input therefore never changes. OpenAI documents the item before user
	 * messages only. After tool results it was verified on gpt-6-luna (October 2026) to be accepted
	 * and to apply to the next reply.
	 */
	configurationUpdateEffort?: string;
	/**
	 * Uploaded Files API `file_id`s for user `VideoContent` blocks in the transcript.
	 * Present only when the caller uploaded videos for OpenAI's server-side `video_read` tool.
	 */
	videoFileIds?: ReadonlyMap<VideoContent, string>;
	/** Maps video content hash -> current request's uploaded `file_id` for remapping replayed video items. */
	videoHashToFileId?: ReadonlyMap<string, string>;
}

export interface ConvertResponsesToolsOptions {
	strict?: boolean | null;
	supportsStrictMode?: boolean;
	supportsOpenAIGrammarTools?: boolean;
	toolSearchResult?: boolean;
}

// =============================================================================
// Message conversion
// =============================================================================

/**
 * How a Responses transport expresses tool changes.
 *
 * `additional_tools` items accumulate: a later item adds tools and replaces same-name
 * definitions from earlier items, but it cannot replace a top-level tool and cannot remove any
 * tool (verified with strict schemas on the OpenAI, Codex, and Copilot backends, October 2026).
 * Like Codex, every tool is therefore declared in `additional_tools` items, starting with one
 * at the head of the input, and removals are announced as text. Synthetic tool search can
 * only add tools. Without mid-conversation system messages there is nothing to anchor.
 */
export function getResponsesToolSupport(options: {
	supportsMidConvoSystemMessages?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
}): TranscriptToolSupport {
	if (options.supportsMidConvoSystemMessages && options.supportsAdditionalTools) return "changes";
	return options.supportsToolSearch ? "additions" : "none";
}

/**
 * Precedes every additional_tools item after the first. Without it, models read the latest item as
 * the complete tool set once a removal was announced; Codex precedes its incremental tool batches
 * with the same guidance. Restating the tools that are still unavailable keeps smaller models
 * (gpt-5.6-luna, gpt-6-luna) from calling them again after later loads (verified October 2026).
 */
function renderIncrementalToolsNotice(unavailable: ReadonlySet<string>): string {
	const notice =
		"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.";
	return unavailable.size > 0 ? `${notice}\nStill unavailable: ${[...unavailable].join(", ")}.` : notice;
}

function renderToolRemovalNotice(names: readonly string[]): string {
	return `The following tools are no longer available. Do not call them:\n${names.map((name) => `- ${name}`).join("\n")}`;
}

/** Render input items for replay, as used by Codex WebSocket continuation. Use `prepareResponsesPrompt` to build a request. */
export function convertResponsesMessages<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions,
): ResponseInput {
	return renderResponsesTranscript(model, context, allowedToolCallProviders, options).input;
}

/** Place transcript-derived declarations and effort changes consistently in input and top-level request fields. */
export function prepareResponsesPrompt<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions & { effortBaseline?: "initial" },
) {
	const { input, requestTools, requestEffortBaseline } = renderResponsesTranscript(
		model,
		context,
		allowedToolCallProviders,
		options,
	);
	return { input, requestTools: convertResponsesTools(requestTools, options?.toolOptions), requestEffortBaseline };
}

function renderResponsesTranscript<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions & { effortBaseline?: "initial" },
) {
	const normalizedContext = resolveTranscript(context, options?.supportsMidConvoSystemMessages);
	const messages: ResponseInput = [];

	const normalizeIdPart = (part: string): string => {
		const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
		const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
		return normalized.replace(/_+$/, "");
	};

	const buildForeignResponsesItemId = (itemId: string): string => {
		const normalized = `fc_${shortHash(itemId)}`;
		return normalized.length > 64 ? normalized.slice(0, 64) : normalized;
	};

	const normalizeToolCallId = (id: string, _targetModel: Model<TApi>, source: AssistantMessage): string => {
		if (!allowedToolCallProviders.has(model.provider)) return normalizeIdPart(id);
		if (!id.includes("|")) return normalizeIdPart(id);
		const [callId, itemId] = id.split("|");
		const normalizedCallId = normalizeIdPart(callId);
		const isForeignToolCall = source.provider !== model.provider || source.api !== model.api;
		let normalizedItemId = isForeignToolCall ? buildForeignResponsesItemId(itemId) : normalizeIdPart(itemId);
		// OpenAI Responses API requires item id to start with "fc"
		if (!normalizedItemId.startsWith("fc_")) {
			normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
		}
		return `${normalizedCallId}|${normalizedItemId}`;
	};

	const transformedMessages = transformMessages(normalizedContext.messages, model, normalizeToolCallId);
	const toolSupport = getResponsesToolSupport(options ?? {});
	const transcriptTools = resolveTranscriptTools(normalizedContext.messages, toolSupport);
	let declaredAdditionalTools = false;
	/** Tools announced as removed and not declared again since. */
	const unavailableTools = new Set<string>();
	const appendSystemToolAdditions = (message: SystemMessage, seed: string): void => {
		const tools = message.toolsAdded ?? [];
		for (const tool of tools) unavailableTools.delete(tool.name);
		if (tools.length === 0) return;
		if (toolSupport === "changes") {
			if (declaredAdditionalTools) {
				messages.push({ role: instructionRole, content: renderIncrementalToolsNotice(unavailableTools) });
			}
			declaredAdditionalTools = true;
			messages.push({
				type: "additional_tools",
				role: "developer",
				tools: convertResponsesTools(tools, options?.toolOptions),
			} satisfies ResponseInputItem);
			return;
		}
		if (toolSupport !== "additions") return;
		const names = tools.map((tool) => tool.name);
		const callId = `pi_tool_load_${shortHash(`${seed}:${names.join(",")}`)}`;
		messages.push({
			type: "tool_search_call",
			call_id: callId,
			execution: "client",
			status: "completed",
			arguments: { query: names.join(" "), limit: names.length },
		} satisfies ResponseInputItem);
		messages.push({
			type: "tool_search_output",
			call_id: callId,
			execution: "client",
			status: "completed",
			tools: convertResponsesTools(tools, { ...options?.toolOptions, toolSearchResult: true }),
		} satisfies ResponseToolSearchOutputItemParam);
	};
	let requestEffortBaseline: string | undefined;
	let previousEffort: string | undefined;
	const pushConfigurationUpdate = (effort: string): void => {
		if (options?.effortBaseline === "initial") {
			if (previousEffort === effort) return;
			previousEffort = effort;
			if (requestEffortBaseline === undefined) {
				requestEffortBaseline = effort;
				return;
			}
		}
		messages.push({
			type: "configuration_update",
			reasoning: { effort: effort as NonNullable<ResponseConfigurationUpdateItemParam.Reasoning["effort"]> },
		} satisfies ResponseConfigurationUpdateItemParam);
	};
	const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
	const instructionRole = model.reasoning && compat?.supportsDeveloperRole !== false ? "developer" : "system";

	let msgIndex = 0;
	let sourceIndex = 0;
	let systemIndex = 0;
	for (const msg of transformedMessages) {
		const isLeadingSystemMessage = sourceIndex++ === 0 && msg.role === "system";
		if (msg.role === "system") {
			// transformMessages keeps system messages in order, so their position matches the transcript.
			const anchorsToolChanges = systemIndex++ >= transcriptTools.foldedSystemMessages;
			if (anchorsToolChanges) appendSystemToolAdditions(msg, `system:${msgIndex}`);
			const parts = [isLeadingSystemMessage ? getSystemMessageText(msg) : renderSystemMessageUpdate(msg)];
			if (anchorsToolChanges) {
				// A redefinition is a removal plus an addition of the same name; only true removals are announced.
				const added = new Set((msg.toolsAdded ?? []).map((tool) => tool.name));
				const removed = (msg.toolsRemoved ?? []).map((tool) => tool.name).filter((name) => !added.has(name));
				if (removed.length > 0) parts.push(renderToolRemovalNotice(removed));
				// Recorded after this message's additions, whose notice precedes this removal notice.
				for (const name of removed) unavailableTools.add(name);
			}
			const text = parts.filter((part) => part.length > 0).join("\n\n");
			if (text.length > 0) {
				messages.push({ role: instructionRole, content: sanitizeSurrogates(text) });
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				messages.push({
					role: "user",
					content: [{ type: "input_text", text: sanitizeSurrogates(msg.content) }],
				});
			} else {
				const content: ResponseInputContent[] = msg.content.map((item): ResponseInputContent => {
					if (item.type === "text") {
						return {
							type: "input_text",
							text: sanitizeSurrogates(item.text),
						} satisfies ResponseInputText;
					}
					if (item.type === "image") {
						return {
							type: "input_image",
							detail: "auto",
							image_url: `data:${item.mimeType};base64,${item.data}`,
						} satisfies ResponseInputImage;
					}
					if (item.type === "audio") {
						return convertResponsesAudio(item);
					}
					const videoFileId = options?.videoFileIds?.get(item);
					if (videoFileId) {
						// openai SDK 7.59 does not type input_video_reference yet.
						return {
							type: "input_video_reference",
							execution: "server",
							file_id: videoFileId,
						} as unknown as ResponseInputContent;
					}
					return {
						type: "input_text",
						text: UNSUPPORTED_USER_VIDEO_PLACEHOLDER,
					} satisfies ResponseInputText;
				});
				if (content.length === 0) continue;
				messages.push({
					role: "user",
					content,
				});
			}
		} else if (msg.role === "assistant") {
			const output: ResponseInput = [];
			const assistantMsg = msg as AssistantMessage;
			const isSameProviderAndApi = assistantMsg.provider === model.provider && assistantMsg.api === model.api;
			const isSameModel = isSameProviderAndApi && assistantMsg.model === model.id;
			const isDifferentModel = isSameProviderAndApi && assistantMsg.model !== model.id;
			let textBlockIndex = 0;

			const droppedVideoCallIds = new Set<string>();
			for (const block of msg.content) {
				if (block.type === "thinking") {
					if (block.thinkingSignature) {
						const replayedItem = decodeReplayItem(
							block.thinkingSignature,
							options?.videoHashToFileId,
							droppedVideoCallIds,
						);
						if (replayedItem) output.push(replayedItem);
					}
				} else if (block.type === "text") {
					const textBlock = block as TextContent;
					const parsedSignature = parseTextSignature(textBlock.textSignature);
					const fallbackMessageId =
						textBlockIndex === 0 ? `msg_pi_${msgIndex}` : `msg_pi_${msgIndex}_${textBlockIndex}`;
					textBlockIndex++;
					// OpenAI requires id to be max 64 characters
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = fallbackMessageId;
					} else if (msgId.length > 64) {
						msgId = `msg_${shortHash(msgId)}`;
					}
					output.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: sanitizeSurrogates(textBlock.text), annotations: [] }],
						status: "completed",
						id: msgId,
						phase: parsedSignature?.phase,
					} satisfies ResponseOutputMessage);
				} else if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					const [callId, itemIdRaw] = toolCall.id.split("|");
					const customInputProperty = options?.grammarToolInputProperties?.get(toolCall.name);
					let itemId: string | undefined = itemIdRaw;

					// For different-model messages, set id to undefined to avoid pairing validation.
					// OpenAI tracks which item IDs were paired with rs_xxx reasoning items.
					// By omitting the id, we avoid triggering that validation (like cross-provider does).
					// Also drop ids that do not match the replayed item type: function_call ids must be fc_*
					// and custom_tool_call ids must be ctc_*. Foreign tool call ids are normalized to fc_*, and
					// a call can switch between the two types when grammar tool support differs.
					const itemIdPrefix = customInputProperty === undefined ? "fc_" : "ctc_";
					if (isDifferentModel || !itemId?.startsWith(itemIdPrefix)) {
						itemId = undefined;
					}

					// OpenAI returns tool calls with status "completed", so replay them the same way. Over the Codex WebSocket,
					// OpenAI keeps the previous response's items itself, and later reasoning is generated after calls that have
					// the status. After 5 idle minutes the connection closes and pi sends the whole history again. If a call
					// lacks the status there, the history no longer matches, and from GPT-6.2 on OpenAI drops the reasoning
					// that follows it (`prefix_mismatch`, #12367).
					// Always "completed": a stream that ends with an unfinished tool call fails, and failed messages are not replayed.
					// `status` is spread in because the SDK declares it only on returned custom tool calls; the API accepts it on input too.
					const replayedCall = {
						id: itemId,
						call_id: callId,
						name: toolCall.name,
						status: "completed" as const,
						...(isSameModel && toolCall.namespace !== undefined ? { namespace: toolCall.namespace } : {}),
					};
					if (customInputProperty !== undefined) {
						output.push({
							type: "custom_tool_call",
							...replayedCall,
							input: sanitizeSurrogates(
								getGrammarToolInput(toolCall.name, toolCall.arguments, customInputProperty),
							),
						});
					} else {
						output.push({
							type: "function_call",
							...replayedCall,
							arguments: JSON.stringify(toolCall.arguments),
						});
					}
				}
			}
			if (output.length === 0) continue;
			if (
				options?.configurationUpdateEffort !== undefined &&
				isSameModel &&
				msg.providerThinkingLevel !== undefined
			) {
				pushConfigurationUpdate(msg.providerThinkingLevel);
			}
			messages.push(...output);
		} else if (msg.role === "toolResult") {
			const [callId] = msg.toolCallId.split("|");
			const output = convertToolResultOutput(model, msg.content);

			if (options?.grammarToolInputProperties?.has(msg.toolName)) {
				messages.push({
					type: "custom_tool_call_output",
					call_id: callId,
					output,
				});
			} else {
				messages.push({
					type: "function_call_output",
					call_id: callId,
					output,
				});
			}
		}
		if (!isLeadingSystemMessage) msgIndex++;
	}
	if (options?.configurationUpdateEffort !== undefined) pushConfigurationUpdate(options.configurationUpdateEffort);

	return { input: messages, requestTools: transcriptTools.requestTools, requestEffortBaseline };
}

// =============================================================================
// Tool conversion
// =============================================================================

export function convertResponsesTools(tools: readonly Tool[], options?: ConvertResponsesToolsOptions): OpenAITool[] {
	const defaultStrict = options?.strict === undefined ? false : options.strict;
	const supportsStrictMode = options?.supportsStrictMode ?? true;
	const supportsOpenAIGrammarTools = options?.supportsOpenAIGrammarTools ?? false;

	return tools.map((tool) => {
		const grammar = resolveGrammarConstrainedSampling(tool, supportsOpenAIGrammarTools);
		if (grammar) {
			return {
				type: "custom",
				name: tool.name,
				description: tool.description,
				format: {
					type: "grammar",
					syntax: grammar.format,
					definition: grammar.definition,
				},
				...(options?.toolSearchResult ? { defer_loading: true } : {}),
			} satisfies OpenAITool;
		}

		const constrainedStrict = resolveJsonSchemaStrictSampling(tool, supportsStrictMode);
		const strict = constrainedStrict ?? defaultStrict;
		const functionTool: Omit<Extract<OpenAITool, { type: "function" }>, "strict"> & {
			strict?: Extract<OpenAITool, { type: "function" }>["strict"];
		} = {
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters: getJsonSchemaToolParameters(tool, strict === true) as Record<string, unknown>,
			...(options?.toolSearchResult ? { defer_loading: true } : {}),
		};
		if (supportsStrictMode) {
			functionTool.strict = strict;
		}
		return functionTool as OpenAITool;
	});
}

// =============================================================================
// Stream processing
// =============================================================================

/**
 * Stream state of a tool call, kept in its output slot and never on the content block, so it never reaches partials:
 * the JSON arguments of a function call, or the input of a custom (grammar) tool call.
 */
type ToolCallInput =
	| { readonly kind: "json"; readonly arguments: ToolCallArgumentsStream }
	| {
			readonly kind: "custom";
			readonly property: string;
			readonly buffer: GrammarToolInputJsonBuffer;
			/** JSON text of the item's initial input, sent with the first delta. */
			unsent: string;
	  };

type ResponsesOutputSlot =
	| { type: "thinking"; block: ThinkingContent; contentIndex: number }
	| { type: "text"; block: TextContent; contentIndex: number }
	| { type: "toolCall"; block: ToolCall; contentIndex: number; input: ToolCallInput };

type ToolCallOutputSlot = Extract<ResponsesOutputSlot, { type: "toolCall" }>;

/**
 * Server-executed video_read items (`video_read_call`, `video_read_call_output`,
 * `video_metadata_call`, `video_metadata_call_output`, etc.) must be preserved verbatim
 * for stateless replay alongside reasoning items.
 */
function isServerVideoOutputItem(item: ResponseOutputItem): boolean {
	const type = (item as { type?: unknown }).type;
	return typeof type === "string" && type.startsWith("video_");
}

interface WrappedServerVideoItem {
	v: 1;
	piVideoItem: ResponseInputItem;
	fileIdHashes: Record<string, string>;
}

function collectReferencedFileIdHashes(
	value: unknown,
	fileIdToHash: ReadonlyMap<string, string>,
	result: Record<string, string>,
): void {
	if (Array.isArray(value)) {
		for (const entry of value) collectReferencedFileIdHashes(entry, fileIdToHash, result);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	for (const [key, entry] of Object.entries(value)) {
		if (key === "file_id" && typeof entry === "string") {
			const hash = fileIdToHash.get(entry);
			if (hash) result[entry] = hash;
		} else {
			collectReferencedFileIdHashes(entry, fileIdToHash, result);
		}
	}
}

function remapFileIds(value: unknown, replacements: ReadonlyMap<string, string>): unknown {
	if (Array.isArray(value)) {
		return value.map((entry) => remapFileIds(entry, replacements));
	}
	if (typeof value !== "object" || value === null) return value;
	const remapped: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key === "file_id" && typeof entry === "string" && replacements.has(entry)) {
			remapped[key] = replacements.get(entry);
		} else {
			remapped[key] = remapFileIds(entry, replacements);
		}
	}
	return remapped;
}

function encodeServerVideoItem(
	item: ResponseOutputItem,
	videoFileIdToHash: ReadonlyMap<string, string> | undefined,
): string {
	if (!videoFileIdToHash || videoFileIdToHash.size === 0) return JSON.stringify(item);
	const fileIdHashes: Record<string, string> = {};
	collectReferencedFileIdHashes(item, videoFileIdToHash, fileIdHashes);
	if (Object.keys(fileIdHashes).length === 0) return JSON.stringify(item);
	const wrapped: WrappedServerVideoItem = {
		v: 1,
		piVideoItem: item as unknown as ResponseInputItem,
		fileIdHashes,
	};
	return JSON.stringify(wrapped);
}

function decodeReplayItem(
	signature: string,
	videoHashToFileId: ReadonlyMap<string, string> | undefined,
	droppedVideoCallIds: Set<string>,
): ResponseInputItem | undefined {
	const parsed = JSON.parse(signature) as ResponseInputItem | WrappedServerVideoItem;
	if (
		typeof parsed === "object" &&
		parsed !== null &&
		"piVideoItem" in parsed &&
		parsed.v === 1 &&
		typeof parsed.fileIdHashes === "object" &&
		parsed.fileIdHashes !== null
	) {
		const replacements = new Map<string, string>();
		for (const [oldFileId, hash] of Object.entries(parsed.fileIdHashes)) {
			const currentFileId = videoHashToFileId?.get(hash);
			// If the originating user video was compacted/removed from the transcript, its file_id may be
			// expired or deleted; drop the call and record its call_id so its paired output is dropped too.
			if (!currentFileId) {
				const callId = (parsed.piVideoItem as { call_id?: unknown }).call_id;
				if (typeof callId === "string") droppedVideoCallIds.add(callId);
				return undefined;
			}
			if (currentFileId !== oldFileId) replacements.set(oldFileId, currentFileId);
		}
		if (replacements.size === 0) return parsed.piVideoItem;
		return remapFileIds(parsed.piVideoItem, replacements) as ResponseInputItem;
	}
	const callId = (parsed as { call_id?: unknown }).call_id;
	const itemType = (parsed as { type?: unknown }).type;
	if (typeof itemType === "string" && itemType.startsWith("video_") && typeof callId === "string") {
		if (droppedVideoCallIds.has(callId)) return undefined;
	}
	return parsed as ResponseReasoningItem;
}

export async function processResponsesStream<TApi extends Api>(
	openaiStream: AsyncIterable<ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<TApi>,
	options?: OpenAIResponsesStreamOptions,
): Promise<void> {
	let sawTerminalResponseEvent = false;
	const outputSlots = new Map<number, ResponsesOutputSlot>();
	// Tool calls whose output_item.done has not arrived yet.
	const unfinishedToolCalls = new Set<ToolCall>();
	const reasoningBlocksById = new Map<string, ThinkingContent>();
	const applyMessagePhaseStopReason = (item: ResponseOutputItem): void => {
		if (item.type === "message" && item.phase === "final_answer") {
			output.stopReason = "stop";
		}
	};
	const getSlot = <TType extends ResponsesOutputSlot["type"]>(
		outputIndex: number,
		type: TType,
	): Extract<ResponsesOutputSlot, { type: TType }> | undefined => {
		const slot = outputSlots.get(outputIndex);
		return slot?.type === type ? (slot as Extract<ResponsesOutputSlot, { type: TType }>) : undefined;
	};
	const pushToolCallDelta = (slot: ToolCallOutputSlot, delta: string | undefined): void => {
		if (delta === undefined) return;
		stream.push({
			type: "toolcall_delta",
			contentIndex: slot.contentIndex,
			delta,
			partial: output,
		});
	};
	const createSlot = (outputIndex: number, item: ResponseOutputItem): ResponsesOutputSlot | undefined => {
		if (item.type === "reasoning" || isServerVideoOutputItem(item)) {
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			output.content.push(block);
			const slot = {
				type: "thinking",
				block,
				contentIndex: output.content.length - 1,
			} satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "thinking_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "message") {
			applyMessagePhaseStopReason(item);
			const block: TextContent = { type: "text", text: "" };
			output.content.push(block);
			const slot = { type: "text", block, contentIndex: output.content.length - 1 } satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "text_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "function_call") {
			const args = new ToolCallArgumentsStream();
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: item.arguments ? args.append(item.arguments) : {},
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			output.content.push(block);
			unfinishedToolCalls.add(block);
			const slot = {
				type: "toolCall",
				block,
				contentIndex: output.content.length - 1,
				input: { kind: "json", arguments: args },
			} satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "toolcall_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "custom_tool_call") {
			const inputProperty = options?.grammarToolInputProperties?.get(item.name) ?? "input";
			const input = item.input || "";
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: { [inputProperty]: input },
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			output.content.push(block);
			unfinishedToolCalls.add(block);
			const slot = {
				type: "toolCall",
				block,
				contentIndex: output.content.length - 1,
				input: customInput(inputProperty, input),
			} satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "toolcall_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		return undefined;
	};
	const getOrCreateSlot = (outputIndex: number, item: ResponseOutputItem): ResponsesOutputSlot | undefined => {
		return outputSlots.get(outputIndex) ?? createSlot(outputIndex, item);
	};
	// Azure OpenAI can omit reasoning.encrypted_content from response.output_item.done
	// and provide it only in response.completed.response.output. Backfill the
	// persisted reasoning signature from the terminal response to keep store:false
	// multi-turn replay stateless. See https://github.com/earendil-works/pi/issues/6409.
	const backfillReasoningSignatures = (responseOutput: ResponseOutputItem[]): void => {
		for (const item of responseOutput) {
			if (item.type !== "reasoning" || !item.encrypted_content) continue;
			const block = reasoningBlocksById.get(item.id);
			if (!block?.thinkingSignature) continue;

			const storedItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
			if (storedItem.encrypted_content) continue;
			block.thinkingSignature = JSON.stringify({
				...storedItem,
				encrypted_content: item.encrypted_content,
			});
		}
	};
	const finalizeResponse = (
		response: Extract<ResponseStreamEvent, { type: "response.completed" | "response.incomplete" }>["response"],
	): void => {
		sawTerminalResponseEvent = true;
		backfillReasoningSignatures(response.output ?? []);
		appendReasoningRemovals(output, response.input_transformations);
		if (response?.id) {
			output.responseId = response.id;
		}
		if (response?.usage) {
			const inputDetails = response.usage.input_tokens_details as
				| { cached_tokens?: number; cache_write_tokens?: number }
				| undefined;
			const cachedTokens = inputDetails?.cached_tokens || 0;
			const hasExplicitCacheWrite = inputDetails?.cache_write_tokens != null;
			const cacheWriteTokens = inputDetails?.cache_write_tokens || 0;
			const input = Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens);
			const cacheWrite1h = options?.inferLongCacheWrite1h
				? hasExplicitCacheWrite
					? cacheWriteTokens
					: input
				: undefined;
			output.usage = {
				// OpenAI includes cached and cache-write tokens in input_tokens, so subtract both.
				input,
				output: response.usage.output_tokens || 0,
				cacheRead: cachedTokens,
				cacheWrite: cacheWriteTokens,
				...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
				reasoning: response.usage.output_tokens_details?.reasoning_tokens || 0,
				totalTokens: response.usage.total_tokens || 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
		}
		calculateCost(model, output.usage);
		if (options?.applyServiceTierPricing) {
			const serviceTier = options.resolveServiceTier
				? options.resolveServiceTier(response?.service_tier, options.serviceTier)
				: (response?.service_tier ?? options.serviceTier);
			options.applyServiceTierPricing(output.usage, serviceTier);
		}
		// Map status to stop reason. For incomplete responses, retain the provider's
		// specific reason so max-output truncation and content filtering stay distinct.
		const status = response?.status;
		const incompleteDetails = response?.incomplete_details as { reason?: unknown } | null | undefined;
		const incompleteReason = typeof incompleteDetails?.reason === "string" ? incompleteDetails.reason : undefined;
		output.rawStopReason = incompleteReason ? `${status}.${incompleteReason}` : status;
		const mappedStop = mapStopReason(status, incompleteReason);
		output.stopReason = mappedStop.stopReason;
		if (mappedStop.errorMessage === undefined) delete output.errorMessage;
		else output.errorMessage = mappedStop.errorMessage;
		if (output.content.some((b) => b.type === "toolCall") && output.stopReason === "stop") {
			output.stopReason = "toolUse";
		}
	};

	for await (const event of openaiStream) {
		await options?.onProviderStreamEvent?.(event, model);
		if (event.type === "response.created") {
			output.responseId = event.response.id;
		} else if (event.type === "response.output_item.added") {
			createSlot(event.output_index, event.item);
		} else if (event.type === "response.reasoning_summary_text.delta") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += event.delta;
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.reasoning_summary_part.done") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += "\n\n";
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: "\n\n",
				partial: output,
			});
		} else if (event.type === "response.reasoning_text.delta") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += event.delta;
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.output_text.delta") {
			const slot = getSlot(event.output_index, "text");
			if (!slot) continue;
			slot.block.text += event.delta;
			stream.push({
				type: "text_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.refusal.delta") {
			const slot = getSlot(event.output_index, "text");
			if (!slot) continue;
			slot.block.text += event.delta;
			stream.push({
				type: "text_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.function_call_arguments.delta") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "json") continue;
			slot.block.arguments = slot.input.arguments.append(event.delta);
			pushToolCallDelta(slot, event.delta);
		} else if (event.type === "response.function_call_arguments.done") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "json") continue;
			const replaced = slot.input.arguments.replace(event.arguments);
			slot.block.arguments = replaced.arguments;
			if (replaced.delta) pushToolCallDelta(slot, replaced.delta);
		} else if (event.type === "response.custom_tool_call_input.delta") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "custom") continue;
			pushToolCallDelta(slot, appendCustomInput(slot.block, slot.input, event.delta));
		} else if (event.type === "response.custom_tool_call_input.done") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "custom") continue;
			pushToolCallDelta(slot, closeCustomInput(slot.block, slot.input, event.input));
		} else if (event.type === "response.output_item.done") {
			const item = event.item;
			applyMessagePhaseStopReason(item);
			const slot = getOrCreateSlot(event.output_index, item);

			if (item.type === "reasoning" && slot?.type === "thinking") {
				const summaryText = item.summary?.map((s) => s.text).join("\n\n") || "";
				const contentText = item.content?.map((c) => c.text).join("\n\n") || "";
				slot.block.thinking = summaryText || contentText || slot.block.thinking;
				slot.block.thinkingSignature = JSON.stringify(item);
				reasoningBlocksById.set(item.id, slot.block);
				stream.push({
					type: "thinking_end",
					contentIndex: slot.contentIndex,
					content: slot.block.thinking,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (isServerVideoOutputItem(item) && slot?.type === "thinking") {
				slot.block.thinkingSignature = encodeServerVideoItem(item, options?.videoFileIdToHash);
				stream.push({
					type: "thinking_end",
					contentIndex: slot.contentIndex,
					content: slot.block.thinking,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "message" && slot?.type === "text") {
				slot.block.text = item.content?.map((c) => (c.type === "output_text" ? c.text : c.refusal)).join("") || "";
				slot.block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
				stream.push({
					type: "text_end",
					contentIndex: slot.contentIndex,
					content: slot.block.text,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "function_call" && slot?.type === "toolCall" && slot.input.kind === "json") {
				if (item.arguments) slot.input.arguments.replace(item.arguments);
				Object.assign(slot.block, slot.input.arguments.finish());
				if (item.namespace !== undefined) slot.block.namespace = item.namespace;
				unfinishedToolCalls.delete(slot.block);
				stream.push({
					type: "toolcall_end",
					contentIndex: slot.contentIndex,
					toolCall: slot.block,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "custom_tool_call" && slot?.type === "toolCall" && slot.input.kind === "custom") {
				pushToolCallDelta(slot, closeCustomInput(slot.block, slot.input, item.input));
				if (item.namespace !== undefined) slot.block.namespace = item.namespace;
				unfinishedToolCalls.delete(slot.block);
				stream.push({
					type: "toolcall_end",
					contentIndex: slot.contentIndex,
					toolCall: slot.block,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			}
		} else if (event.type === "response.completed" || event.type === "response.incomplete") {
			finalizeResponse(event.response);
		} else if (event.type === "error") {
			throw new Error(`Error Code ${event.code}: ${event.message}` || "Unknown error");
		} else if (event.type === "response.failed") {
			sawTerminalResponseEvent = true;
			output.rawStopReason = event.response?.status;
			const error = event.response?.error;
			const details = event.response?.incomplete_details;
			const msg = error
				? `${error.code || "unknown"}: ${error.message || "no message"}`
				: details?.reason
					? `incomplete: ${details.reason}`
					: "Unknown error (no error details in response)";
			throw new Error(msg);
		}
	}
	if (!sawTerminalResponseEvent) {
		throw new Error("OpenAI Responses stream ended before a terminal response event");
	}
	// The agent runs every tool call in the final message. Refuse to hand over calls whose
	// output_item.done never arrived: their arguments may be cut off or mixed up, e.g. when a
	// non-compliant server omits output_index.
	if (output.stopReason === "toolUse") {
		for (const toolCall of unfinishedToolCalls) {
			throw new Error(
				`OpenAI Responses stream completed with an unfinished tool call: ${toolCall.name} (${toolCall.id})`,
			);
		}
	}
}

/**
 * Record the replayed reasoning items the API withheld from the model, with the reason for each.
 * From GPT-6.2 on, OpenAI removes reasoning that follows an edit of earlier input (`prefix_mismatch`)
 * and reasoning created under another organization, end user, or model. A removal is reported again
 * on every later request that replays the item.
 *
 * `turn_boundary` removals are left out: models that use only current-turn reasoning (all models
 * before GPT-5.6) report every earlier turn's reasoning item on every request. That is their normal
 * behavior, and storing it would grow the session quadratically with the conversation.
 */
function appendReasoningRemovals(output: AssistantMessage, transformations: Response["input_transformations"]): void {
	// Wire input: older servers and proxies omit the field, and Codex tolerates malformed entries too.
	if (!Array.isArray(transformations)) return;
	const removals = transformations.filter(
		(transformation) =>
			transformation?.type === "reasoning" &&
			transformation.action === "removed" &&
			transformation.reason !== "turn_boundary",
	);
	if (removals.length === 0) return;
	appendAssistantMessageDiagnostic(output, {
		type: "openai_input_transformations",
		timestamp: Date.now(),
		details: {
			transformations: removals.map(({ type, id, action, reason }) => ({ type, id, action, reason })),
		},
	});
}

type CustomInput = Extract<ToolCallInput, { kind: "custom" }>;

/** Stream state of a custom tool call that starts with `initialInput`. */
function customInput(property: string, initialInput: string): CustomInput {
	const buffer = { input: "", started: false, closed: false };
	return {
		kind: "custom",
		property,
		buffer,
		unsent: appendGrammarToolInputJsonDelta(buffer, property, initialInput) ?? "",
	};
}

/** Append to a streaming custom tool input; returns the matching piece of its JSON arguments text. */
function appendCustomInput(block: ToolCall, input: CustomInput, delta: string): string | undefined {
	return sendCustomInput(block, input, appendGrammarToolInputJsonDelta(input.buffer, input.property, delta));
}

/** Close a custom tool input with the provider's complete input, if it sent one. */
function closeCustomInput(block: ToolCall, input: CustomInput, finalInput: string | undefined): string | undefined {
	return sendCustomInput(block, input, closeGrammarToolInputJson(input.buffer, input.property, finalInput));
}

function sendCustomInput(block: ToolCall, input: CustomInput, jsonDelta: string | undefined): string | undefined {
	block.arguments = { [input.property]: input.buffer.input };
	if (input.unsent === "") return jsonDelta;
	const sent = input.unsent + (jsonDelta ?? "");
	input.unsent = "";
	return sent;
}

function mapStopReason(
	status: OpenAI.Responses.ResponseStatus | undefined,
	incompleteReason?: string,
): { stopReason: StopReason; errorMessage?: string } {
	if (!status) return { stopReason: "stop" };
	switch (status) {
		case "completed":
			return { stopReason: "stop" };
		case "incomplete":
			if (incompleteReason === "max_output_tokens") {
				return { stopReason: "length" };
			}
			return {
				stopReason: "error",
				errorMessage: incompleteReason
					? `Response incomplete: ${incompleteReason}`
					: "Response incomplete without a provider reason",
			};
		case "failed":
		case "cancelled":
			return { stopReason: "error" };
		// These two are wonky ...
		case "in_progress":
		case "queued":
			return { stopReason: "stop" };
		default: {
			const _exhaustive: never = status;
			throw new Error(`Unhandled stop reason: ${_exhaustive}`);
		}
	}
}
