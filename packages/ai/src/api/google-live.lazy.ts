import type { ProviderRealtime } from "../types.ts";

export const googleLiveApi = (): ProviderRealtime => ({
	connectRealtime: async (model, context, options) =>
		(await import("./google-live.ts")).connectRealtime(model, context, options),
});
