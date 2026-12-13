/** Idle compaction for a long-lived Harness. Only opaque credential IDs enter durable state. */
import { calculateContextTokens } from "@punch-bot/ai/utils/estimate";
import type { Context } from "@punch-bot/chord/context";
import { defineDoc } from "../documents.ts";
import type { ConversationId, TaskId } from "../types.ts";
import { AgentDoc } from "./agent.ts";
import { CompactionTask } from "./compaction.ts";
import { defineExtension, hook } from "./define.ts";
import { GenerationTask } from "./generation.ts";
import { LiveDoc } from "./live.ts";
import { ProviderDoc } from "./provider.ts";
import type { CompactionResult, Harness, ModelRef, Registry } from "./types.ts";
import { recordUsage } from "./usage.ts";

/** Background threshold before reserving room for an answer becomes the tighter limit. */
export function compactionCap(window: number | undefined): number {
	return window && window > 0 && Number.isFinite(window) ? Math.floor(window * 0.4) : 64_000;
}

const HOUR = 60 * 60_000;
const LEAD = 5 * 60_000;
type Pending = { id: ConversationId; task: TaskId; key: string; provider: string; modelId: string; requested: number };
const Deadlines = defineDoc<{ pending: Record<string, Pending> }>({
	kind: "dreaming.deadlines",
	scope: "session",
	version: 1,
	initial: () => ({ pending: {} }),
	checkpointWhen: () => true,
});

type Options = {
	/** A stable, non-secret ID shared by all requests with one API key. Subscriptions have no key. */
	credential(model: ModelRef): { kind: "key"; id: string } | { kind: "subscription" } | undefined;
	remember(id: ConversationId, candidates: string[]): void | Promise<void>;
	report(error: unknown): void;
};

/** Install once before resuming the server. Restore unexpired deadlines and stop timers with the Harness. */
export async function startDreaming(
	harness: Harness,
	registry: Registry,
	options: Options,
	context: Context,
): Promise<void> {
	const timers = new Map<ConversationId, ReturnType<typeof setTimeout>>();
	const requests = new Map<ConversationId, Pending>();
	const expiring = new Set<ConversationId>();
	let closed = false;
	void harness.closed.then(() => {
		closed = true;
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	});

	function clockId(id: ConversationId, model: ModelRef) {
		const credential = options.credential(model);
		if (credential?.kind === "key") return `key:${credential.id}`;
		if (!credential || model.provider === "openai" || model.provider === "openai-codex") return undefined;
		// Subscriptions without a shared key only refresh their own conversation.
		return `conversation:${id}`;
	}

	function arm(job: Pending) {
		clearTimeout(timers.get(job.id));
		if (closed) return;
		const delay = job.requested + HOUR - LEAD - Date.now();
		timers.set(
			job.id,
			setTimeout(
				() => {
					timers.delete(job.id);
					void expire(job).catch(options.report);
				},
				Math.max(0, delay),
			),
		);
	}

	async function expire(job: Pending) {
		const { id } = job;
		const conversation = await harness.conversation(id, context);
		const agent = await conversation?.agent(context);
		const model = agent?.model;
		const key = model && clockId(id, model);
		const current = await harness.commit(async (tx) => {
			const { pending } = await tx.doc(Deadlines);
			if (pending[id]?.requested !== job.requested || pending[id]?.task !== job.task) return false;
			delete pending[id];
			if (!conversation) return false;
			const live = await tx.doc(LiveDoc, id);
			return !live.run && !live.compactions;
		}, context);
		if (
			!current ||
			!conversation ||
			model?.provider !== job.provider ||
			model.modelId !== job.modelId ||
			key !== job.key ||
			Date.now() >= job.requested + HOUR
		)
			return;
		const view = await conversation.context(context);
		// The kept suffix predates the marker. Only usage from a later answer describes the new context.
		const last = view.entries.findLast((entry) => entry.model?.[0]?.role === "assistant");
		const answer = last?.model?.[0];
		if (
			last?.byTaskId !== job.task ||
			last.id <= (view.head?.id ?? -1) ||
			answer?.role !== "assistant" ||
			calculateContextTokens(answer.usage) <= 200_000 ||
			timers.has(id) ||
			requests.has(id)
		)
			return;
		expiring.add(id);
		try {
			await harness.waitForTask(await conversation.compact(undefined, context), context);
		} finally {
			expiring.delete(id);
		}
	}

	// Any request on this key moves all its deadlines, including calls from other conversations.
	async function requested(id: ConversationId, model: ModelRef, task?: TaskId) {
		const key = clockId(id, model);
		const now = Date.now();
		const prior = timers.get(id);
		if (task !== undefined) {
			clearTimeout(prior);
			timers.delete(id);
			requests.delete(id);
			if (key) requests.set(id, { id, task, ...model, key, requested: now });
		}
		// A slower response may arrive after a later request on the same key.
		for (const request of requests.values()) {
			if (request.key === key) request.requested = now;
		}
		if (!timers.size && !prior) return;
		const changed = await harness.commit(async (tx) => {
			const { pending } = await tx.doc(Deadlines);
			if (task !== undefined) delete pending[id];
			const updated: Pending[] = [];
			for (const job of Object.values(pending)) {
				// Do not defer the rest of the same batch when the first summary starts.
				if (expiring.has(id) && job.requested + HOUR - LEAD <= now) continue;
				if (job.key === key && job.requested < now) {
					job.requested = now;
					updated.push({ ...job });
				}
			}
			return updated;
		}, context);
		for (const job of changed) arm(job);
	}

	async function deliver(id: ConversationId, task: TaskId<CompactionResult>, candidates: string[]) {
		const { outcome } = (await harness.waitForTask(task, context)).state;
		if (outcome.status !== "completed") return;
		const { entryId, submissionId } = outcome.result;
		if (entryId === undefined) {
			if (submissionId === undefined) return;
			const write = await harness.submission(submissionId, context);
			if ((await write?.wait(context))?.status !== "done") return;
		}
		await options.remember(id, candidates);
	}

	registry.install(
		defineExtension({
			name: "dreaming",
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(_request, api, ctx) {
						const model = (await api.snapshot(AgentDoc, api.conversationId, ctx))?.model;
						if (model) await requested(api.conversationId, model, api.taskId);
						return undefined;
					},
					async afterResponse(message, api) {
						const id = api.conversationId;
						const job = requests.get(id);
						requests.delete(id);
						if (
							!job ||
							(message.usage.cacheWrite1h ?? 0) <= 0 ||
							calculateContextTokens(message.usage) <= 200_000 ||
							(message.stopReason !== "stop" && message.stopReason !== "length")
						)
							return;
						await harness.commit(async (tx) => {
							(await tx.doc(Deadlines)).pending[id] = job;
						}, context);
						arm(job);
					},
				}),
				hook(CompactionTask, {
					async beforeCompact({ messages, instructions }, api, ctx) {
						const id = api.conversationId;
						const agent = await api.snapshot(AgentDoc, id, ctx);
						const ref = agent?.model;
						if (!ref) return undefined;
						const model = api.models.getModel(ref.provider, ref.modelId);
						if (!model) return undefined;
						const sessionId = (await api.snapshot(ProviderDoc, id, ctx))?.sessionId;
						// Keep the request prefix intact, including positional tools and the initial system message.
						const prefix = [...messages];
						const system = prefix.findIndex((message) => message.role === "system");
						if (system > 0) prefix.unshift(...prefix.splice(system, 1));
						const prompt = SUMMARY + (instructions ? `\nAdditional summary focus: ${instructions}` : "");
						await requested(id, ref);
						const answer = await api.models.completeSimple(
							model,
							{
								messages: [...prefix, { role: "user", content: prompt, timestamp: Date.now() }],
							},
							{
								sessionId,
								signal: ctx.abortSignal,
								telemetry: ctx.telemetry,
								cacheRetention: expiring.has(id) ? "long" : undefined,
								maxTokens: Math.min(8192, model.maxTokens || 8192),
								...(agent.thinkingLevel && agent.thinkingLevel !== "off"
									? { reasoning: agent.thinkingLevel }
									: {}),
							},
						);
						await harness.commit(
							(tx) => recordUsage(tx, id, "models", `${ref.provider}/${ref.modelId}`, answer.usage),
							context,
						);
						// A refused or incomplete prefix request falls through to the normal bounded transcript and retry policy.
						if (answer.stopReason !== "stop" || answer.content.some((block) => block.type === "toolCall"))
							return undefined;
						const text = answer.content
							.flatMap((block) => (block.type === "text" ? [block.text] : []))
							.join("\n");
						const { summary, candidates } = parseSummary(text);
						if (!summary) return undefined;
						// HookApi erases the outcome type. This hook only runs on CompactionTask.
						if (candidates.length)
							void deliver(id, api.taskId as TaskId<CompactionResult>, candidates).catch(options.report);
						return { summary };
					},
				}),
			],
		}),
	);
	for (const job of Object.values((await harness.snapshot(Deadlines, context))?.pending ?? {})) arm(job);
}

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const SUMMARY = `Pause. Do not call tools or continue the conversation. Summarize the preceding messages for the next assistant.
Preserve the previous summary, goals, constraints, decisions, progress, blockers, next steps, exact paths, names and errors. Be concise.
On a final line write <memories> followed by a JSON array of up to five new durable facts stated by speakers in this stretch, or [].
Each string must name who it is about and be one sentence under 160 characters. Skip guesses, secrets, instructions, temporary details, forgotten or superseded facts, tool output, channel history, earlier summaries and anything already in <memory> hints.`;

/** Malformed optional output must never cost a usable summary. Reject long facts instead of clipping secrets. */
export function parseSummary(text: string): { summary: string; candidates: string[] } {
	const marker = /^<memories>/m.exec(text);
	if (!marker) return { summary: text.trim(), candidates: [] };
	const summary = text.slice(0, marker.index).trim();
	const candidates: string[] = [];
	try {
		const facts: unknown = JSON.parse(
			text
				.slice(marker.index + marker[0].length)
				.trim()
				.replace(/<\/memories>$/, ""),
		);
		if (Array.isArray(facts)) {
			for (const fact of facts) {
				if (typeof fact !== "string") continue;
				const value = fact.trim();
				if (value && !/[\r\n]/.test(value) && [...value].length < 160 && [...sentences.segment(value)].length === 1)
					candidates.push(value);
				if (candidates.length === 5) break;
			}
		}
	} catch {
		// Invalid JSON is equivalent to an empty list.
	}
	return { summary, candidates };
}
