import { type ClientIdentity, PUNCH_ATTRIBUTION } from "@punch-bot/ai";
import { VERSION } from "../config.ts";

/**
 * How Punch's requests identify it to providers: the short `punch-agent` `User-Agent`, without host details, and
 * attribution to Punch as an agent framework.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "short",
		version: VERSION,
		client: "pi-coding-agent",
		attribution: PUNCH_ATTRIBUTION,
	};
}
