import { getModels } from "../src/compat.ts";
import type { Api, KnownProvider, Model } from "../src/types.ts";

export interface LiveModelCriteria<TApi extends Api = Api> {
	api?: TApi;
	reasoning?: boolean;
	image?: boolean;
	/** Optional case-insensitive prefix/vendor filter for multi-vendor gateways (e.g. "anthropic/", "openai/", "claude-"). */
	idPrefix?: string;
	predicate?: (model: Model<TApi>) => boolean;
}

function matchesCriteria<TApi extends Api>(
	model: Model<Api>,
	criteria?: LiveModelCriteria<TApi>,
): model is Model<TApi> {
	if (!criteria) return true;
	if (criteria.api !== undefined && model.api !== criteria.api) return false;
	if (criteria.reasoning !== undefined && model.reasoning !== criteria.reasoning) return false;
	if (criteria.image !== undefined && model.input.includes("image") !== criteria.image) return false;
	if (criteria.idPrefix !== undefined && !model.id.toLowerCase().includes(criteria.idPrefix.toLowerCase())) {
		return false;
	}
	if (criteria.predicate && !criteria.predicate(model as Model<TApi>)) return false;
	return true;
}

function describeCriteria<TApi extends Api>(criteria?: LiveModelCriteria<TApi>): string {
	if (!criteria) return "";
	const parts: string[] = [];
	if (criteria.api) parts.push(`api=${criteria.api}`);
	if (criteria.reasoning !== undefined) parts.push(`reasoning=${criteria.reasoning}`);
	if (criteria.image !== undefined) parts.push(`image=${criteria.image}`);
	if (criteria.idPrefix) parts.push(`id~=${criteria.idPrefix}`);
	return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/**
 * Pick a model from the hydrated catalog for `provider` by capability,
 * avoiding hardcoded catalog model IDs that break when models.dev retires models.
 */
export function pickLiveModel<TApi extends Api = Api>(
	provider: KnownProvider,
	criteriaOrPredicate?: LiveModelCriteria<TApi> | ((model: Model<Api>) => boolean),
): Model<TApi> | undefined {
	const models = getModels(provider);
	if (typeof criteriaOrPredicate === "function") {
		return models.find(criteriaOrPredicate) as Model<TApi> | undefined;
	}
	return models.find((model) => matchesCriteria(model, criteriaOrPredicate)) as Model<TApi> | undefined;
}

/** Pick a hydrated catalog model for `provider` restricted to a specific `api`. */
export function pickLiveModelForApi<TApi extends Api>(
	provider: KnownProvider,
	api: TApi,
	predicate?: (model: Model<TApi>) => boolean,
): Model<TApi> | undefined {
	return pickLiveModel<TApi>(provider, { api, predicate });
}

/** Require a hydrated catalog model matching criteria, failing with a clear message if none fits. */
export function requireLiveModel<TApi extends Api = Api>(
	provider: KnownProvider,
	criteriaOrPredicate?: LiveModelCriteria<TApi> | ((model: Model<Api>) => boolean),
	description?: string,
): Model<TApi> {
	const model = pickLiveModel<TApi>(provider, criteriaOrPredicate);
	if (!model) {
		const detail =
			description ?? (typeof criteriaOrPredicate === "object" ? describeCriteria(criteriaOrPredicate) : "");
		throw new Error(
			`No hydrated catalog model found for provider "${provider}"${detail ? ` matching ${detail}` : ""}`,
		);
	}
	return model;
}

/** Require a hydrated catalog model for `provider` and `api`, failing with a clear message if none fits. */
export function requireLiveModelForApi<TApi extends Api>(
	provider: KnownProvider,
	api: TApi,
	predicate?: (model: Model<TApi>) => boolean,
	description?: string,
): Model<TApi> {
	const model = pickLiveModelForApi(provider, api, predicate);
	if (!model) {
		const detail = description ? ` matching ${description}` : "";
		throw new Error(`No hydrated catalog model found for provider "${provider}" (${api})${detail}`);
	}
	return model;
}
