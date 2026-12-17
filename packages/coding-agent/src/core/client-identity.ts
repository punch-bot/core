import type { ClientAttribution, ClientIdentity } from "@punch-bot/ai";
import { VERSION } from "../config.ts";

/**
 * Punch's attribution. The URL is Punch's identity in OpenRouter's app rankings; the site serves Punch's icon and
 * redirects to the repository.
 */
export const PUNCH_ATTRIBUTION: ClientAttribution = {
	name: "Punch",
	url: "https://punch-bot.pages.dev",
	categories: ["agent-framework"],
};

/**
 * How Punch's requests identify it to providers: the short `punch-agent` `User-Agent`, without host details, and
 * attribution to Punch as an agent framework.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "short",
		version: VERSION,
		attribution: PUNCH_ATTRIBUTION,
	};
}
