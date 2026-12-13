import { fauxAssistantMessage } from "@punch-bot/ai";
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
