import { afterEach, describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-responses.ts";
import { AZURE_MODELS } from "../src/providers/azure.models.ts";
import { OPENAI_MODELS } from "../src/providers/openai.models.ts";
import { OPENAI_CODEX_MODELS } from "../src/providers/openai-codex.models.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { FetchFunction, VideoContent } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { fixtureModel } from "./test-models.ts";

const videoModel = fixtureModel<"openai-responses">({
	api: "openai-responses",
	provider: "openai",
	id: "gpt-6.3-astra",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text", "image", "audio", "video"],
});

const sampleVideo: VideoContent = {
	type: "video",
	data: Buffer.from("fake-mp4-bytes").toString("base64"),
	mimeType: "video/mp4",
};

function sse(events: unknown[]): Response {
	const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("openai-responses video upload and replay", () => {
	afterEach(() => {
		cleanupSessionResources();
	});

	it("uploads once per session with expiry, sends input_video_reference + video_read, replays video items, and deletes on cleanup", async () => {
		const uploads: Array<{ purpose: string; anchor: string; seconds: string; filename: string }> = [];
		const deletedIds: string[] = [];
		const responsePayloads: Array<{ input: unknown[]; tools?: unknown[]; include?: unknown[] }> = [];

		const videoReadCall = {
			type: "video_read_call",
			id: "vrc_1",
			call_id: "call_vid_1",
			execution: "server",
			status: "completed",
			file_id: "file_vid_1",
			arguments: { start_time: 0, end_time: 5 },
		};
		const videoReadOutput = {
			type: "video_read_call_output",
			id: "vro_1",
			call_id: "call_vid_1",
			execution: "server",
			status: "completed",
		};

		const fetch: FetchFunction = async (url, init) => {
			const urlStr = String(url);
			const method = (init?.method ?? "GET").toUpperCase();

			if (urlStr.endsWith("/files") && method === "POST") {
				const form = await new Response(init?.body, { headers: init?.headers }).formData();
				const file = form.get("file") as File;
				uploads.push({
					purpose: String(form.get("purpose")),
					anchor: String(form.get("expires_after[anchor]")),
					seconds: String(form.get("expires_after[seconds]")),
					filename: file.name,
				});
				return Response.json({ id: `file_vid_${uploads.length}`, object: "file", purpose: "user_data" });
			}

			if (urlStr.includes("/files/") && method === "DELETE") {
				deletedIds.push(urlStr.split("/files/")[1]!);
				return Response.json({ id: deletedIds.at(-1), deleted: true, object: "file" });
			}

			if (urlStr.endsWith("/responses") && method === "POST") {
				const payload = JSON.parse(String(init?.body)) as {
					input: unknown[];
					tools?: unknown[];
					include?: unknown[];
				};
				responsePayloads.push(payload);
				const turn = responsePayloads.length;
				if (turn === 1) {
					return sse([
						{ type: "response.created", response: { id: "resp_1" } },
						{ type: "response.output_item.added", output_index: 0, item: videoReadCall },
						{ type: "response.output_item.done", output_index: 0, item: videoReadCall },
						{ type: "response.output_item.added", output_index: 1, item: videoReadOutput },
						{ type: "response.output_item.done", output_index: 1, item: videoReadOutput },
						{
							type: "response.output_item.added",
							output_index: 2,
							item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
						},
						{
							type: "response.output_text.delta",
							output_index: 2,
							content_index: 0,
							delta: "Ball bounced at 2s.",
						},
						{
							type: "response.output_item.done",
							output_index: 2,
							item: {
								type: "message",
								id: "msg_1",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "Ball bounced at 2s.", annotations: [] }],
							},
						},
						{
							type: "response.completed",
							response: {
								id: "resp_1",
								status: "completed",
								output: [videoReadCall, videoReadOutput],
								usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
							},
						},
					]);
				}
				return sse([
					{ type: "response.created", response: { id: "resp_2" } },
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] },
					},
					{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "On the left." },
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "message",
							id: "msg_2",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "On the left.", annotations: [] }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: "resp_2",
							status: "completed",
							output: [],
							usage: { input_tokens: 120, output_tokens: 5, total_tokens: 125 },
						},
					},
				]);
			}

			return new Response("not found", { status: 404 });
		};

		const userTurn1 = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "When did the ball bounce?" }, sampleVideo],
			timestamp: 1,
		};
		const firstReply = await stream(videoModel, normalizeContext({ messages: [userTurn1] }), {
			apiKey: "sk-test",
			sessionId: "sess-video-1",
			fetch,
			maxRetries: 0,
		}).result();

		expect(firstReply.stopReason).toBe("stop");
		expect(uploads).toEqual([
			{ purpose: "user_data", anchor: "created_at", seconds: "86400", filename: "video.mp4" },
		]);
		expect(responsePayloads[0]?.tools).toContainEqual({ type: "video_read", execution: "server" });
		expect(responsePayloads[0]?.include).toContain("reasoning.encrypted_content");
		expect(responsePayloads[0]?.input).toEqual([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "When did the ball bounce?" },
					{ type: "input_video_reference", execution: "server", file_id: "file_vid_1" },
				],
			},
		]);

		// Second turn in the same session reuses file_vid_1 and replays server video items verbatim.
		const secondReply = await stream(
			videoModel,
			normalizeContext({
				messages: [userTurn1, firstReply, { role: "user", content: "Where did it land?", timestamp: 2 }],
			}),
			{
				apiKey: "sk-test",
				sessionId: "sess-video-1",
				fetch,
				maxRetries: 0,
			},
		).result();

		expect(secondReply.stopReason).toBe("stop");
		expect(uploads).toHaveLength(1);
		expect(responsePayloads[1]?.input).toContainEqual(videoReadCall);
		expect(responsePayloads[1]?.input).toContainEqual(videoReadOutput);
		expect(deletedIds).toEqual([]);

		// Session cleanup deletes the uploaded file.
		cleanupSessionResources("sess-video-1");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(deletedIds).toEqual(["file_vid_1"]);

		// A third turn after session cleanup/restart re-uploads as file_vid_2 and remaps file_id on replayed video_read_call.
		const thirdReply = await stream(
			videoModel,
			normalizeContext({
				messages: [
					userTurn1,
					firstReply,
					{ role: "user", content: "Where did it land?", timestamp: 2 },
					secondReply,
					{ role: "user", content: "Check again.", timestamp: 3 },
				],
			}),
			{
				apiKey: "sk-test",
				sessionId: "sess-video-1",
				fetch,
				maxRetries: 0,
			},
		).result();

		expect(thirdReply.stopReason).toBe("stop");
		expect(uploads).toHaveLength(2);
		expect(responsePayloads[2]?.input).toContainEqual({ ...videoReadCall, file_id: "file_vid_2" });
		expect(responsePayloads[2]?.input).toContainEqual(videoReadOutput);

		// If compaction drops the originating user video, unresolved video call + paired output are omitted.
		const fourthReply = await stream(
			videoModel,
			normalizeContext({
				messages: [
					{ role: "user", content: "Summary of earlier clip.", timestamp: 1 },
					firstReply,
					{ role: "user", content: "Continue without the clip.", timestamp: 4 },
				],
			}),
			{
				apiKey: "sk-test",
				sessionId: "sess-video-2",
				fetch,
				maxRetries: 0,
			},
		).result();

		expect(fourthReply.stopReason).toBe("stop");
		expect(responsePayloads[3]?.input.some((item) => (item as { type?: string }).type?.startsWith("video_"))).toBe(
			false,
		);
	});

	it("cleans up ephemeral video uploads immediately when no sessionId is provided", async () => {
		const deletedIds: string[] = [];
		let uploadedSeconds = "";

		const fetch: FetchFunction = async (url, init) => {
			const urlStr = String(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (urlStr.endsWith("/files") && method === "POST") {
				const form = await new Response(init?.body, { headers: init?.headers }).formData();
				uploadedSeconds = String(form.get("expires_after[seconds]"));
				return Response.json({ id: "file_ephemeral_1", object: "file", purpose: "user_data" });
			}
			if (urlStr.includes("/files/") && method === "DELETE") {
				deletedIds.push(urlStr.split("/files/")[1]!);
				return Response.json({ id: deletedIds.at(-1), deleted: true, object: "file" });
			}
			return sse([
				{ type: "response.created", response: { id: "resp_1" } },
				{
					type: "response.completed",
					response: {
						id: "resp_1",
						status: "completed",
						output: [],
						usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
					},
				},
			]);
		};

		const reply = await stream(
			videoModel,
			normalizeContext({ messages: [{ role: "user", content: [sampleVideo], timestamp: 1 }] }),
			{ apiKey: "sk-test", fetch, maxRetries: 0 },
		).result();

		expect(reply.stopReason).toBe("stop");
		expect(uploadedSeconds).toBe("3600");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(deletedIds).toEqual(["file_ephemeral_1"]);
	});

	it("keeps per-session video cache intact when an unrelated session cleans up during hashing", async () => {
		let uploadCount = 0;
		const deletedIds: string[] = [];
		const fetch: FetchFunction = async (url, init) => {
			const urlStr = String(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (urlStr.endsWith("/files") && method === "POST") {
				uploadCount++;
				return Response.json({ id: `file_iso_${uploadCount}`, object: "file", purpose: "user_data" });
			}
			if (urlStr.includes("/files/") && method === "DELETE") {
				deletedIds.push(urlStr.split("/files/")[1]!);
				return Response.json({ id: deletedIds.at(-1), deleted: true, object: "file" });
			}
			return sse([
				{ type: "response.created", response: { id: "resp_iso" } },
				{
					type: "response.completed",
					response: {
						id: "resp_iso",
						status: "completed",
						output: [],
						usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
					},
				},
			]);
		};

		const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		let cleanupTarget: string | undefined = "sess-other";
		globalThis.crypto.subtle.digest = (async (...args: Parameters<SubtleCrypto["digest"]>) => {
			const result = await originalDigest(...args);
			if (cleanupTarget) {
				const target = cleanupTarget;
				cleanupTarget = undefined;
				cleanupSessionResources(target);
			}
			return result;
		}) as SubtleCrypto["digest"];

		try {
			const userMsg = { role: "user" as const, content: [sampleVideo], timestamp: 1 };
			// Turn 1: unrelated sess-other cleans up mid-hash; sess-active must still cache file_iso_1.
			await stream(videoModel, normalizeContext({ messages: [userMsg] }), {
				apiKey: "sk-test",
				sessionId: "sess-active",
				fetch,
				maxRetries: 0,
			}).result();

			// Turn 2: reuses file_iso_1 without re-uploading or deleting.
			await stream(videoModel, normalizeContext({ messages: [userMsg] }), {
				apiKey: "sk-test",
				sessionId: "sess-active",
				fetch,
				maxRetries: 0,
			}).result();
			expect(uploadCount).toBe(1);
			expect(deletedIds).toEqual([]);

			// Turn 3: cleaning up sess-target itself mid-hash makes that upload ephemeral and deletes it.
			cleanupTarget = "sess-target";
			await stream(videoModel, normalizeContext({ messages: [userMsg] }), {
				apiKey: "sk-test",
				sessionId: "sess-target",
				fetch,
				maxRetries: 0,
			}).result();
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(uploadCount).toBe(2);
			expect(deletedIds).toEqual(["file_iso_2"]);
		} finally {
			globalThis.crypto.subtle.digest = originalDigest;
			cleanupSessionResources("sess-active");
			cleanupSessionResources("sess-target");
		}
	});

	it("marks video only on OpenAI models and not on Azure or OpenAI Codex", () => {
		expect(Object.values(OPENAI_MODELS).some((model) => model.input.includes("video"))).toBe(true);
		for (const model of Object.values(AZURE_MODELS)) {
			expect(model.input).not.toContain("video");
		}
		for (const model of Object.values(OPENAI_CODEX_MODELS)) {
			expect(model.input).not.toContain("video");
		}
	});
});
