import type { ProviderRealtime } from "../types.ts";

export const openAIRealtimeApi = (): ProviderRealtime => ({
	connectRealtime: async (model, context, options) =>
		(await import("./openai-realtime.ts")).connectRealtime(model, context, options),
});
