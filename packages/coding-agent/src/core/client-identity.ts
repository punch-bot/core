import { type ClientIdentity, PI_ATTRIBUTION } from "@punch-bot/ai";
import { VERSION } from "../config.ts";

/**
 * How pi's requests identify it to providers: the short `punch-agent` `User-Agent`, without host details, and
 * attribution to pi as a CLI agent.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "short",
		version: VERSION,
		attribution: PI_ATTRIBUTION,
	};
}
