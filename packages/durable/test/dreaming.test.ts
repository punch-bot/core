import { createModels, createProvider, fauxAssistantMessage, type Model } from "@punch-bot/ai";
import { openAICompletionsApi } from "@punch-bot/ai/api/openai-completions.lazy";
import { withOpenCodeSessionHeader } from "@punch-bot/ai/providers/opencode-headers";
import { type Conversation, compactionCap, GenerationTask, MemoryStorage, startDreaming } from "@punch-bot/durable";
import { afterEach, expect, it, vi } from "vitest";
import { parseSummary } from "../src/harness/dreaming.ts";
import { chatSetup, openChat, textOf } from "./chat-support.ts";
import { addHooks } from "./harness-support.ts";
import { context } from "./session-support.ts";

it("caps background context at 40% of the resolved model window with a 64k fallback", () => {
	expect([1_000_000, 128_000, 0, undefined].map(compactionCap)).toEqual([400_000, 51_200, 64_000, 64_000]);
});

it("keeps the summary separate from at most five complete facts under 160 characters", () => {
	const facts = [
		null,
		"",
		"x".repeat(160),
		"a\nb",
		"Ada runs. Bo reads.",
		"x".repeat(159),
		"Ada runs.",
		"Bo reads.",
		"Cy skis.",
		"Di sings.",
		"Eve writes.",
	];
	expect(parseSummary(`Goals\n<memories>${JSON.stringify(facts)}`)).toEqual({
		summary: "Goals",
		candidates: facts.slice(5, 10),
	});
	for (const text of ["Goals", "Goals\n<memories>oops", "Goals\n<memories>{}"]) {
		expect(parseSummary(text)).toEqual({ summary: "Goals", candidates: [] });
	}
});

const minute = 60_000;
afterEach(() => {
	vi.useRealTimers();
});

async function turn(chat: Conversation) {
	const input = await chat.submit({ type: "input", content: "Ada prefers green tea." }, context);
	expect((await input.wait(context)).status).toBe("done");
}

async function setup(provider = "faux") {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const base = chatSetup({ provider, models: [{ id: "faux-1", contextWindow: 1_000_000 }] });
	base.settings.compaction = { keepRecentTokens: 1 };
	const usage = { totalTokens: 200_001, cacheWrite1h: 50 };
	addHooks(base.registry, GenerationTask, {
		afterResponse(message) {
			Object.assign(message.usage, usage);
		},
	});
	const { harness, root } = await openChat(new MemoryStorage(), base);
	if (provider !== "faux") await root.configure({ model: { provider, modelId: "faux-1" } }, context);
	const remember = vi.fn(() => {
		throw new Error("offline");
	});
	const report = vi.fn();
	let subscription = false;
	await startDreaming(
		harness,
		base.registry,
		{
			credential: () => (subscription ? { kind: "subscription" } : { kind: "key", id: "key-1" }),
			remember,
			report,
		},
		context,
	);
	return {
		harness,
		root,
		usage,
		remember,
		report,
		faux: base.faux,
		subscribe: () => {
			subscription = true;
		},
	};
}

it("uses the last request on a shared key, reuses the folded prefix and completes despite a memory failure", async () => {
	const { harness, root, usage, faux, remember, report } = await setup();
	const other = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
		context,
	);
	faux.setResponses([
		fauxAssistantMessage("Thanks."),
		async () => {
			await vi.advanceTimersByTimeAsync(minute);
			return fauxAssistantMessage("Other.");
		},
		({ messages }, options) => {
			expect(options?.cacheRetention).toBe("long");
			expect(textOf(messages[0])).toBe("Ada prefers green tea.");
			expect(messages.some((m) => textOf(m) === "Thanks.")).toBe(false);
			return fauxAssistantMessage('Summary\n<memories>["Ada prefers green tea."]');
		},
	]);
	await turn(root);
	await vi.advanceTimersByTimeAsync(10 * minute);
	usage.cacheWrite1h = 0;
	await turn(other);
	await vi.advanceTimersByTimeAsync(54 * minute - 1);
	expect(faux.state.callCount).toBe(2);
	await vi.advanceTimersByTimeAsync(1);
	await harness.waitForIdle(context);
	expect((await root.context(context)).head?.kind).toBe("pi.compaction");
	expect(remember).toHaveBeenCalledWith(root.id, ["Ada prefers green tea."]);
	expect(report).toHaveBeenCalledWith(new Error("offline"));
	await vi.advanceTimersByTimeAsync(60 * minute);
	expect(faux.state.callCount).toBe(3);
	await harness.close(context);
});

it("ignores short writes, exactly 200k tokens, OpenAI subscriptions and already compacted histories", async () => {
	const { harness, root, usage, faux, subscribe } = await setup("openai");
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("Answer.")));
	usage.cacheWrite1h = 0;
	await turn(root);
	await vi.advanceTimersByTimeAsync(55 * minute);
	usage.cacheWrite1h = 50;
	usage.totalTokens = 200_000;
	await turn(root);
	await vi.advanceTimersByTimeAsync(55 * minute);
	usage.totalTokens++;
	await turn(root);
	await harness.waitForTask(await root.compact(undefined, context), context);
	await vi.advanceTimersByTimeAsync(55 * minute);
	subscribe();
	await turn(root);
	await vi.advanceTimersByTimeAsync(55 * minute);
	expect(faux.state.callCount).toBe(5);
	await harness.close(context);
});

it("compacts every idle conversation due on the same key together", async () => {
	const { harness, root, faux } = await setup();
	const other = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
		context,
	);
	faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Answer.")));
	await turn(root);
	await vi.advanceTimersByTimeAsync(minute);
	await turn(other);
	await vi.advanceTimersByTimeAsync(55 * minute);
	await harness.waitForIdle(context);
	for (const chat of [root, other]) expect((await chat.context(context)).head?.kind).toBe("pi.compaction");
	await harness.close(context);
});

it("fires dreaming end-to-end for OpenCode Go chats over 200k under PI_CACHE_RETENTION=long", async () => {
	const originalRetention = process.env.PI_CACHE_RETENTION;
	process.env.PI_CACHE_RETENTION = "long";
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	try {
		const captured: Array<{ body: Record<string, unknown>; sessionHeader: string | null }> = [];
		const sse = (text: string) =>
			new Response(
				[
					`data: ${JSON.stringify({ id: "chatcmpl-ocgo", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
					`data: ${JSON.stringify({ id: "chatcmpl-ocgo", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 210_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 180_000 } } })}\n\n`,
					"data: [DONE]\n\n",
				].join(""),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		const fakeFetch: typeof fetch = async (_input, init) => {
			const headers = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			captured.push({ body, sessionHeader: headers.get("x-opencode-session") });
			return sse(captured.length === 1 ? "OpenCode Go reply." : "Compacted summary.\n<memories>[]");
		};
		const ocgoModel: Model<"openai-completions"> = {
			id: "kimi-k3.1-pro",
			name: "Kimi K3.1 Pro",
			api: "openai-completions",
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/inference/go/openai/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
			contextWindow: 1_000_000,
			maxTokens: 16_384,
		};
		const api = withOpenCodeSessionHeader(openAICompletionsApi());
		const withFakeFetch = {
			stream: (
				m: Model<"openai-completions">,
				c: Parameters<typeof api.stream>[1],
				o?: Parameters<typeof api.stream>[2],
			) => api.stream(m, c, { ...o, apiKey: "test-ocgo-key", fetch: fakeFetch }),
			streamSimple: (
				m: Model<"openai-completions">,
				c: Parameters<typeof api.streamSimple>[1],
				o?: Parameters<typeof api.streamSimple>[2],
			) => api.streamSimple(m, c, { ...o, apiKey: "test-ocgo-key", fetch: fakeFetch }),
		};
		const base = chatSetup();
		base.settings.compaction = { keepRecentTokens: 1 };
		const models = createModels();
		models.setProvider(base.faux.provider);
		models.setProvider(
			createProvider({
				id: "opencode-go",
				name: "OpenCode Go",
				auth: { apiKey: { name: "OpenCode Test", resolve: async () => ({ auth: { apiKey: "test-ocgo-key" } }) } },
				models: [ocgoModel],
				api: { "openai-completions": withFakeFetch },
			}),
		);
		const { harness, root } = await openChat(new MemoryStorage(), { ...base, models });
		await root.configure({ model: { provider: "opencode-go", modelId: "kimi-k3.1-pro" } }, context);
		await startDreaming(
			harness,
			base.registry,
			{ credential: () => ({ kind: "key", id: "ocgo-key" }), remember: vi.fn(), report: vi.fn() },
			context,
		);

		await turn(root);
		expect(captured).toHaveLength(1);
		expect(captured[0]?.body.prompt_cache_retention).toBe("24h");
		expect(captured[0]?.body.prompt_cache_key).toBeTruthy();
		expect(captured[0]?.sessionHeader).toBe(captured[0]?.body.prompt_cache_key);

		await vi.advanceTimersByTimeAsync(55 * minute);
		await harness.waitForIdle(context);
		expect(captured).toHaveLength(2);
		expect(captured[1]?.body.prompt_cache_retention).toBe("24h");
		expect(captured[1]?.body.prompt_cache_key).toBe(captured[0]?.body.prompt_cache_key);
		expect((await root.context(context)).head?.kind).toBe("pi.compaction");
		await harness.close(context);
	} finally {
		if (originalRetention === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = originalRetention;
	}
});
