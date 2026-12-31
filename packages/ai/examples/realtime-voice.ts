#!/usr/bin/env node
/**
 * Runnable example: send a local 16 kHz PCM16 mono WAV or raw PCM file to Gemini Live
 * (`gemini-live-1`) and write the spoken reply to a 24 kHz PCM16 mono WAV file.
 *
 * Refuses to start unless `--api-key` is explicitly passed (never reads ambient env vars).
 * Not part of any test run.
 *
 * Usage:
 *   node --conditions=source packages/ai/examples/realtime-voice.ts \
 *     --api-key "$KEY" \
 *     --input prompt.wav \
 *     --output reply.wav \
 *     [--model gemini-live-1] \
 *     [--voice Kore]
 */

import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { builtinModels } from "../src/providers/all.ts";

interface CliArgs {
	apiKey?: string;
	input?: string;
	output?: string;
	modelId: string;
	voice?: string;
}

function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = { modelId: "gemini-live-1" };
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (flag === "--api-key" && value) {
			args.apiKey = value;
			i++;
		} else if (flag === "--input" && value) {
			args.input = value;
			i++;
		} else if (flag === "--output" && value) {
			args.output = value;
			i++;
		} else if (flag === "--model" && value) {
			args.modelId = value;
			i++;
		} else if (flag === "--voice" && value) {
			args.voice = value;
			i++;
		} else {
			throw new Error(`Unknown or incomplete argument: ${flag}`);
		}
	}
	return args;
}

function readPcm16Input(filePath: string, expectedSampleRate: number): Uint8Array {
	const raw = readFileSync(filePath);
	if (extname(filePath).toLowerCase() !== ".wav") {
		if (raw.byteLength % 2 !== 0) {
			throw new Error(`PCM16 input must have an even byte length: ${filePath}`);
		}
		return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	}
	if (raw.length < 44 || raw.toString("ascii", 0, 4) !== "RIFF" || raw.toString("ascii", 8, 12) !== "WAVE") {
		throw new Error(`Not a valid RIFF WAVE file: ${filePath}`);
	}
	let offset = 12;
	let format = 0;
	let channels = 0;
	let sampleRate = 0;
	let bitsPerSample = 0;
	while (offset + 8 <= raw.length) {
		const chunkId = raw.toString("ascii", offset, offset + 4);
		const chunkSize = raw.readUInt32LE(offset + 4);
		const dataStart = offset + 8;
		if (chunkId === "fmt ") {
			format = raw.readUInt16LE(dataStart);
			channels = raw.readUInt16LE(dataStart + 2);
			sampleRate = raw.readUInt32LE(dataStart + 4);
			bitsPerSample = raw.readUInt16LE(dataStart + 14);
		} else if (chunkId === "data") {
			if (format !== 1 || channels !== 1 || bitsPerSample !== 16 || sampleRate !== expectedSampleRate) {
				throw new Error(
					`WAV must be PCM16 mono at ${expectedSampleRate} Hz (got format=${format}, channels=${channels}, bits=${bitsPerSample}, rate=${sampleRate})`,
				);
			}
			if (dataStart + chunkSize > raw.length) {
				throw new Error(`WAV data chunk is truncated: expected ${chunkSize} bytes in ${filePath}`);
			}
			if (chunkSize % 2 !== 0) {
				throw new Error(`WAV PCM16 data chunk must have an even byte length: ${filePath}`);
			}
			return new Uint8Array(raw.buffer, raw.byteOffset + dataStart, chunkSize);
		}
		offset = dataStart + chunkSize + (chunkSize % 2);
	}
	throw new Error(`WAV file has no data chunk: ${filePath}`);
}

function encodeWavPcm16Mono(pcm: Uint8Array, sampleRate: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + pcm.byteLength, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // mono
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28); // byte rate
	header.writeUInt16LE(2, 32); // block align
	header.writeUInt16LE(16, 34); // bits per sample
	header.write("data", 36, "ascii");
	header.writeUInt32LE(pcm.byteLength, 40);
	return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.apiKey) {
		throw new Error("Refusing to start: pass --api-key <key> explicitly.");
	}
	if (!args.input || !args.output) {
		throw new Error("Usage: --api-key <key> --input <file.wav|file.pcm> --output <reply.wav>");
	}

	const models = builtinModels();
	const model = models.getModelOfType("realtime", "google", args.modelId);
	if (!model) {
		throw new Error(`Unknown Google realtime model: ${args.modelId}`);
	}

	const inputPcm = readPcm16Input(args.input, model.inputSampleRate);
	const session = await models.connectRealtime(
		model,
		{ systemPrompt: "You are a concise voice assistant." },
		{ apiKey: args.apiKey, voice: args.voice },
	);

	// Stream input PCM in ~100ms frames (3200 bytes at 16 kHz PCM16 mono).
	const chunkBytes = Math.max(2, Math.floor((model.inputSampleRate * 2) / 10));
	const outputChunks: Uint8Array[] = [];
	let lastError: string | undefined;
	let closedWithFailure: string | undefined;

	for await (const event of session) {
		if (event.type === "ready") {
			for (let offset = 0; offset < inputPcm.byteLength; offset += chunkBytes) {
				session.sendAudio(inputPcm.subarray(offset, offset + chunkBytes));
			}
			session.endAudio?.();
		} else if (event.type === "input_transcript") {
			process.stdout.write(`[user] ${event.delta}\n`);
		} else if (event.type === "output_transcript") {
			process.stdout.write(`[model] ${event.delta}\n`);
		} else if (event.type === "audio") {
			outputChunks.push(event.data);
		} else if (event.type === "turn_end") {
			console.log(`Turn complete. Cost: $${event.usage.cost.total.toFixed(6)}`);
			session.close();
		} else if (event.type === "error") {
			lastError = event.error.message;
			console.error("Realtime error:", event.error.message);
		} else if (event.type === "closed" && event.reason !== "closed") {
			closedWithFailure = event.message ?? `Session ended with reason: ${event.reason}`;
		}
	}

	if (closedWithFailure) {
		throw new Error(closedWithFailure);
	}
	if (outputChunks.length === 0) {
		throw new Error(lastError ?? "No audio received from realtime session.");
	}

	const totalBytes = outputChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of outputChunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	writeFileSync(args.output, encodeWavPcm16Mono(combined, model.outputSampleRate));
	console.log(`Wrote ${totalBytes} bytes of ${model.outputSampleRate} Hz PCM16 mono to ${args.output}`);
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
