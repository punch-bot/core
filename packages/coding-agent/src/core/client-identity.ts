import { type ClientIdentity, PI_ATTRIBUTION } from "@punch-bot/ai";
import type { GoogleAiUltraClient } from "@punch-bot/ai/providers/google-ai-ultra";
import { VERSION } from "../config.ts";

/**
 * pi's Google `Desktop app` OAuth client for the Google AI Ultra plan, approved by Google for pi only. Forks and other
 * apps must register their own client. The secret is public by design: an installed app's secret cannot be kept
 * secret (RFC 8252 8.5), and Google treats it as non-confidential. Loopback redirect, PKCE and DPoP protect the
 * user's sign-in.
 */
export const PI_GOOGLE_AI_ULTRA_CLIENT: GoogleAiUltraClient = {
	clientId: "1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om.apps.googleusercontent.com",
	clientSecret: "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",
};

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
