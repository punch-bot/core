import { afterEach, describe, expect, it } from "vitest";
import basetenProviderDef from "../catalog/providers/baseten.ts";
import { streamSimple } from "../src/api/openai-completions.ts";
import { findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { buildSyntheticCatalog, syntheticSourceModel } from "./test-models.ts";

const basetenCatalog = buildSyntheticCatalog([basetenProviderDef], {
	baseten: {
		models: {
			"zai-org/GLM-5.2": syntheticSourceModel("zai-org/GLM-5.2", {
				modalities: { input: ["text", "image"], output: ["text"] },
				capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true } },
			}),
		},
	},
});

function getBasetenModel(id: string): Model<"openai-completions"> {
	const model = basetenCatalog.baseten.chat.find((m) => m.id === id);
	if (!model) throw new Error(`Missing synthetic baseten model ${id}`);
	return model as Model<"openai-completions">;
}

const originalBasetenApiKey = process.env.BASETEN_API_KEY;

afterEach(() => {
	if (originalBasetenApiKey === undefined) {
		delete process.env.BASETEN_API_KEY;
	} else {
		process.env.BASETEN_API_KEY = originalBasetenApiKey;
	}
});

describe("Baseten models", () => {
	it("keeps GLM 5.2 text-only", () => {
		expect(getBasetenModel("zai-org/GLM-5.2").input).toEqual(["text"]);
	});

	it("sends Baseten chat_template_args with reasoning effort", async () => {
		const model = getBasetenModel("zai-org/GLM-5.2");
		let payload: Record<string, unknown> | undefined;

		await streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }), {
			apiKey: "test-baseten-key",
			reasoning: "high",
			onPayload: (value) => {
				payload = value as Record<string, unknown>;
				throw new Error("payload captured");
			},
		}).result();

		expect(payload?.chat_template_args).toEqual({ enable_thinking: true });
		expect(payload?.reasoning_effort).toBe("high");
	});

	it("disables Baseten opt-in reasoning when thinking is off", async () => {
		const model = getBasetenModel("zai-org/GLM-5.2");
		let payload: Record<string, unknown> | undefined;

		await streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] }), {
			apiKey: "test-baseten-key",
			onPayload: (value) => {
				payload = value as Record<string, unknown>;
				throw new Error("payload captured");
			},
		}).result();

		expect(payload?.chat_template_args).toEqual({ enable_thinking: false });
		expect(payload?.reasoning_effort).toBe("none");
	});

	it("resolves BASETEN_API_KEY from the environment", () => {
		process.env.BASETEN_API_KEY = "test-baseten-key";

		expect(findEnvKeys("baseten")).toEqual(["BASETEN_API_KEY"]);
		expect(getEnvApiKey("baseten")).toBe("test-baseten-key");
	});
});
