/**
 * Opt-in live verification that the OpenCode Go gateway honors 1-hour prompt caching across a >5-minute gap.
 *
 * Skipped unless BOTH `PI_RUN_OPENCODE_GO_CACHE_CHECK=1` and `OPENCODE_API_KEY` are set in the environment.
 *
 * Run from `packages/ai`:
 *   PI_RUN_OPENCODE_GO_CACHE_CHECK=1 PI_CACHE_RETENTION=long \
 *     node ../../node_modules/vitest/dist/cli.js --run --maxWorkers=1 test/opencode-go-prompt-cache-e2e.test.ts
 *
 * Optional overrides:
 *   PI_OPENCODE_GO_CACHE_MODEL (defaults to the first cache-control-enabled OpenCode Go completions model)
 *   PI_OPENCODE_GO_CACHE_WAIT_MS (default: 310000, i.e. 5m 10s)
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createModels, hasApi } from "../src/models.ts";
import { opencodeGoProvider } from "../src/providers/opencode-go.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const runLiveCheck = process.env.PI_RUN_OPENCODE_GO_CACHE_CHECK === "1" && Boolean(process.env.OPENCODE_API_KEY);
const waitMs = Number(process.env.PI_OPENCODE_GO_CACHE_WAIT_MS ?? 310_000);
const explicitModelId = process.env.PI_OPENCODE_GO_CACHE_MODEL;

// Build a deterministic ~3k-token prefix so the request clears minimum cacheable prompt thresholds.
const LARGE_SYSTEM_PROMPT = [
	"You are a concise assistant answering factual verification prompts with a single word.",
	...Array.from(
		{ length: 240 },
		(_, index) =>
			`Reference note ${index + 1}: consistent prefix caching verification block for session continuity across turns.`,
	),
].join("\n");

describe.skipIf(!runLiveCheck)("OpenCode Go live 1h prompt cache check (>5 min)", () => {
	it(
		"reads from cache on a second turn sent more than 5 minutes after the first",
		async () => {
			expect(waitMs).toBeGreaterThan(5 * 60_000);
			const models = createModels();
			models.setProvider(opencodeGoProvider());
			const model = explicitModelId
				? models.getModel("opencode-go", explicitModelId)
				: models
						.getModels("opencode-go")
						.find((m) => hasApi(m, "openai-completions") && m.compat?.cacheControlFormat === "anthropic");
			expect(model).toBeDefined();

			const sessionId = `pi-ocgo-1h-check-${randomUUID()}`;
			const firstMessages = [{ role: "user" as const, content: "Reply with exactly: alpha", timestamp: Date.now() }];
			const turn1 = await models.completeSimple(
				model!,
				normalizeContext({ systemPrompt: LARGE_SYSTEM_PROMPT, messages: firstMessages }),
				{ sessionId, cacheRetention: "long", maxTokens: 32 },
			);
			expect(turn1.stopReason).toBe("stop");

			await new Promise((resolve) => setTimeout(resolve, waitMs));

			const turn2 = await models.completeSimple(
				model!,
				normalizeContext({
					systemPrompt: LARGE_SYSTEM_PROMPT,
					messages: [
						...firstMessages,
						turn1,
						{ role: "user" as const, content: "Reply with exactly: beta", timestamp: Date.now() },
					],
				}),
				{ sessionId, cacheRetention: "long", maxTokens: 32 },
			);
			expect(turn2.stopReason).toBe("stop");
			expect(turn2.usage.cacheRead).toBeGreaterThan(0);
		},
		waitMs + 120_000,
	);
});
