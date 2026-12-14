import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-test-catalog-models.mjs", import.meta.url));

async function runCheck(t, testSource) {
	const root = await mkdtemp(join(tmpdir(), "pi-test-catalog-models-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, "packages/ai/catalog/providers"), { recursive: true });
	await writeFile(join(root, "packages/ai/catalog/providers/openai.ts"), "export default {};\n");
	await writeFile(join(root, "packages/ai/catalog/providers/anthropic.ts"), "export default {};\n");
	await mkdir(join(root, "packages/ai/test"), { recursive: true });
	await writeFile(join(root, "packages/ai/test/sample.test.ts"), testSource);
	return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
}

test("rejects direct getModel and getBuiltinModel lookups in tests", async (t) => {
	const result = await runCheck(
		t,
		`import { getModel } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
const a = getModel("openai", "gpt-5.4");
const b = getBuiltinModel("anthropic", "claude-opus-5");
console.log(a, b);
`,
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /direct catalog lookup getModel\(\)/);
	assert.match(result.stderr, /direct catalog lookup getBuiltinModel\(\)/);
});

test("rejects direct model ID indexing into MODELS and per-provider *_MODELS maps", async (t) => {
	const result = await runCheck(
		t,
		`import { MODELS } from "../src/models.generated.ts";
import { XAI_MODELS } from "../src/providers/xai.models.ts";
import { getImageModel } from "../src/image-models.ts";
const m = MODELS.openai["gpt-5.4"];
const x = XAI_MODELS["grok-4.7"];
const img = getImageModel("openai", "gpt-image-1");
console.log(m, x, img);
`,
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /direct model ID lookup in MODELS/);
	assert.match(result.stderr, /direct model ID lookup in XAI_MODELS/);
	assert.match(result.stderr, /direct catalog lookup getImageModel\(\)/);
});

test("rejects hardcoded built-in provider lookups on builtinModels()", async (t) => {
	const result = await runCheck(
		t,
		`import { builtinModels } from "../src/providers/all.ts";
const models = builtinModels();
const m = models.getModel("openai", "gpt-5.4");
const provider = "openai" as const;
const id = "gpt-6-luna";
const c = models.getModelOfType("classifier", provider, id);
console.log(m, c);
`,
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /direct built-in catalog lookup \.getModel\("openai", "gpt-5\.4"\)/);
	assert.match(result.stderr, /direct built-in catalog lookup \.getModelOfType\("openai", "gpt-6-luna"\)/);
});

test("accepts type-only imports, provider iteration, fixtures, and unknown-provider checks", async (t) => {
	const result = await runCheck(
		t,
		`import type { getModel } from "../src/compat.ts";
import { MODELS } from "../src/models.generated.ts";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";
type Fn = typeof getModel;
const all = Object.values(MODELS.openai);
const list = getBuiltinModels("openai");
const unknownProvider = "not-a-provider" as never;
const missing = getBuiltinModel(unknownProvider, "x" as never);
console.log(all, list, missing);
`,
	);
	assert.equal(result.status, 0, result.stderr);
});
