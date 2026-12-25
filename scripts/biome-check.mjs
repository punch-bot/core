// Runs `biome check --error-on-warnings` for the biome.json in the current directory.
// Native Biome has no Android (Termux) binary. There, fall back to Biome's
// Node WASM bindings, which check one file at a time.
// A GritQL plugin costs far more than all built-in rules together, so plugins
// with a prefilter below run only on files that can contain a match.
// Usage: node scripts/biome-check.mjs [--write]
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { matchesGlob, posix, resolve } from "node:path";
import { MemoryFileSystem, main, Workspace } from "@biomejs/wasm-nodejs";

const write = process.argv.includes("--write");

// Whitespace and comments. Every text splits into these in one way only, which avoids exponential backtracking.
// Biome also reads U+200B as whitespace.
const trivia = String.raw`(?:[\s\u200b]|/\*(?:[^*]|\*(?!/))*\*/|//[^\n\r\u2028\u2029]*[\n\r\u2028\u2029])*`;
// The backslashes cover "c\hat", which --write turns into "chat" before the plugin runs.
const chat = String.raw`["']\\?c\\?h\\?a\\?t["']`;

// Text that every match of a plugin contains, by its path in biome.json. It may accept too much, never too little:
// the plugin still decides what to report. Plugins without an entry run on all files.
const pluginPrefilters = new Map([
	// "chat" right after or before an equality operator.
	["./scripts/biome/model-type-comparison.grit", new RegExp(`[!=]=${trivia}${chat}|${chat}${trivia}[!=]=`)],
]);

/** The JavaScript and TypeScript files below `path`, without node_modules, which biome.json excludes. */
function scriptFiles(path) {
	let entries;
	try {
		entries = readdirSync(path, { withFileTypes: true });
	} catch (error) {
		// Unreadable directories, and those a build deleted since they were listed, are left to Biome.
		return error.code === "ENOTDIR" ? [path] : [];
	}
	return entries.flatMap((entry) => {
		const child = `${path}/${entry.name}`;
		if (entry.isDirectory()) return entry.name === "node_modules" ? [] : scriptFiles(child);
		return /\.[cm]?[jt]sx?$/i.test(entry.name) ? [child] : [];
	});
}

/** The text of a file, or undefined when it cannot be read. Biome decides whether that matters. */
function readText(path) {
	try {
		// Reading a named pipe would block.
		return statSync(path).isFile() ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

/** biome.json with each prefiltered plugin moved to an override that names only its candidate files. */
function narrowPlugins(configuration) {
	const { plugins = [], ...rest } = configuration;
	// The part of each include pattern before its first segment with glob syntax.
	const roots = (configuration.files?.includes ?? ["**"])
		.filter((pattern) => !pattern.startsWith("!"))
		.map((pattern) => pattern.replace(/(^|\/)[^/]*[*?{[\\].*$/, "") || ".");
	const contents = [...new Set(roots)].flatMap(scriptFiles).map((path) => [path, readText(path)]);
	const overrides = [...(configuration.overrides ?? [])];
	for (const plugin of plugins) {
		const prefilter = pluginPrefilters.get(plugin);
		if (!prefilter) continue;
		// "*" stands in for characters that are special in a glob.
		const includes = contents
			.filter(([, content]) => content === undefined || prefilter.test(content))
			.map(([path]) => path.replace(/[^\w\-./ ]+/g, "*"));
		if (includes.length > 0) overrides.push({ includes, plugins: [plugin] });
	}
	return { ...rest, plugins: plugins.filter((plugin) => !pluginPrefilters.has(plugin)), overrides };
}

const configuration = narrowPlugins(JSON.parse(readFileSync("biome.json", "utf8")));

// Same platform table as @biomejs/biome/bin/biome.
const hasNativeBinary = ["win32", "darwin", "linux"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);

if (hasNativeBinary) {
	const biomeBin = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
	// Biome resolves the patterns in a configuration file from the directory the file is in. The path must be
	// absolute: with a relative one, Biome also loads biome.json and rejects it as a second root configuration.
	const configPath = resolve(`.biome-check-${process.pid}.json`);
	const args = ["check", `--config-path=${configPath}`, "--error-on-warnings", ...(write ? ["--write"] : []), "."];
	let result;
	try {
		writeFileSync(configPath, JSON.stringify(configuration));
		result = spawnSync(process.execPath, [biomeBin, ...args], { stdio: "inherit" });
	} finally {
		rmSync(configPath, { force: true });
	}
	if (result.error) throw result.error;
	process.exit(result.status ?? 1);
}

// The WASM API has no CLI file scanner. Git supplies tracked and untracked
// files while respecting .gitignore; biome.json supplies the include patterns.
// A negated pattern also excludes everything below a matching directory.
const patterns = configuration.files?.includes ?? ["**"];
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
	encoding: "utf8",
})
	.split("\0")
	.filter(Boolean)
	.filter((path) => {
		let included = false;
		for (const pattern of patterns) {
			if (pattern.startsWith("!")) {
				const glob = pattern.replace(/^!+/, "");
				if (matchesGlob(path, glob) || matchesGlob(path, `${glob}/**`)) included = false;
			} else if (matchesGlob(path, pattern)) {
				included = true;
			}
		}
		return included;
	});

// The WASM workspace cannot read the disk. GritQL plugins referenced by
// biome.json must be preloaded into its in-memory file system, keyed by the
// configured path relative to the project ("./a.grit" becomes "a.grit").
main();
const fileSystem = new MemoryFileSystem();
for (const plugin of [configuration, ...configuration.overrides].flatMap(({ plugins = [] }) => plugins)) {
	fileSystem.insert(posix.normalize(plugin), readFileSync(plugin));
}
const workspace = Workspace.withFileSystem(fileSystem);
const { projectKey } = workspace.openProject({ path: process.cwd(), openUninitialized: true });
workspace.updateSettings({ projectKey, configuration, workspaceDirectory: "./" });

function withFile(path, content, run) {
	workspace.openFile({ projectKey, path, content: { type: "fromClient", content, version: 0 } });
	try {
		return run();
	} finally {
		workspace.closeFile({ projectKey, path });
	}
}

/**
 * Whether Biome handles `path` at all. The CLI skips files it does not know (a Dockerfile, a shell script); the WASM
 * workspace instead throws "The file does not exist in the workspace" when asked for their diagnostics.
 */
function supported(path) {
	const { featuresSupported } = workspace.fileFeatures({ projectKey, path, features: ["lint", "format"] });
	return featuresSupported.lint === "supported" || featuresSupported.format === "supported";
}

let failures = 0;
let checked = 0;
try {
	for (const path of files) {
		if (!supported(path)) continue;
		const original = readFileSync(path, "utf8");
		const fixed = write
			? withFile(
					path,
					original,
					() =>
						workspace.fixFile({
							projectKey,
							path,
							fixFileMode: "safeFixes",
							shouldFormat: false,
							ruleCategories: ["syntax", "lint", "action"],
						}).code,
				)
			: original;
		const { diagnostics, formatted } = withFile(path, fixed, () => {
			const { diagnostics } = workspace.pullDiagnostics({
				projectKey,
				path,
				categories: ["syntax", "lint", "action"],
				pullCodeActions: false,
			});
			// Like the CLI with formatWithErrors: false, skip formatting files with syntax errors.
			const syntax = workspace.pullDiagnostics({ projectKey, path, categories: ["syntax"], pullCodeActions: false });
			const formatted = syntax.errors === 0 ? workspace.formatFile({ projectKey, path }).code : fixed;
			return { diagnostics, formatted };
		});
		if (write && formatted !== original) writeFileSync(path, formatted);
		for (const diagnostic of diagnostics) {
			if (diagnostic.severity === "hint") continue;
			// Biome's WASM build reports its version as 0.0.0. Keep the real
			// schema URL for editors, but ignore only this spurious mismatch.
			if (
				path === "biome.json" &&
				diagnostic.category === "deserialize" &&
				diagnostic.description === "The configuration schema version does not match the CLI version 0.0.0"
			)
				continue;
			console.error(`${path}: ${diagnostic.severity} ${diagnostic.category ?? ""}: ${diagnostic.description}`);
			failures++;
		}
		if (!write && formatted !== original) {
			console.error(`${path}: formatting differs (run with --write)`);
			failures++;
		}
		checked++;
	}
} finally {
	workspace.free();
}
console.log(`Biome WASM: checked ${checked} files; ${failures} diagnostics.`);
if (failures > 0) process.exitCode = 1;
