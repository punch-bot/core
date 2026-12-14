import { getModels } from "../src/compat.ts";
import type { Api, KnownProvider, Model } from "../src/types.ts";

/**
 * Pick a model from the hydrated catalog for `provider` by capability predicate,
 * avoiding hardcoded catalog model IDs that break when models.dev retires models.
 */
export function pickLiveModel(
	provider: KnownProvider,
	predicate?: (model: Model<Api>) => boolean,
): Model<Api> | undefined {
	const models = getModels(provider);
	return predicate ? models.find(predicate) : models[0];
}

/** Pick a hydrated catalog model for `provider` restricted to a specific `api`. */
export function pickLiveModelForApi<TApi extends Api>(
	provider: KnownProvider,
	api: TApi,
	predicate?: (model: Model<TApi>) => boolean,
): Model<TApi> | undefined {
	const models = getModels(provider);
	for (const model of models) {
		if (model.api !== api) continue;
		const typed = model as Model<TApi>;
		if (!predicate || predicate(typed)) return typed;
	}
	return undefined;
}

/** Require a hydrated catalog model matching `predicate`, failing with a clear message if none fits. */
export function requireLiveModel(
	provider: KnownProvider,
	predicate?: (model: Model<Api>) => boolean,
	description?: string,
): Model<Api> {
	const model = pickLiveModel(provider, predicate);
	if (!model) {
		const detail = description ? ` matching ${description}` : "";
		throw new Error(`No hydrated catalog model found for provider "${provider}"${detail}`);
	}
	return model;
}
