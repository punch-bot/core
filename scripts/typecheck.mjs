// Runs `tsc --noEmit` with an incremental cache in node_modules/.cache/typecheck, from the repository root.
// tsc 7.0.2 re-checks a changed file and the files that import it. It does not re-check files that a change reaches
// in other ways: imported JSON, ambient declarations, module or global augmentations, reference directives, and compiler
// options such as "lib" and "paths". The cache is therefore keyed by the content of all such files, and a change to any
// of them starts a full check. Ambient declarations in node_modules are covered only when npm changes them.
// Usage: node scripts/typecheck.mjs [-p <tsconfig>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";

const cacheDirectory = "node_modules/.cache/typecheck";
const args = process.argv.slice(2);

/** Whether a change to this file can affect files that do not import it, or is otherwise missed by tsc. */
function needsFullCheck(path, content) {
	return (
		/\.(?:json|d\.[cm]?ts)$/.test(path) ||
		// Augmentations.
		/\bdeclare\b.*\b(?:global|module|namespace)\b/.test(content) ||
		// `/// <reference lib="dom" />` adds globals for every file.
		/^\s*\/\/\/\s*<reference\b/m.test(content) ||
		// A file without imports and exports declares globals.
		!/^\s*(?:import|export)\b/m.test(content)
	);
}

function hashFiles(hash, directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = `${directory}/${entry.name}`;
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules" && entry.name !== "dist") hashFiles(hash, path);
		} else if (/\.(?:[cm]?tsx?|json)$/.test(entry.name)) {
			const content = readFileSync(path, "utf8");
			if (needsFullCheck(path, content)) hash.update(`${path}\0${content}\0`);
		}
	}
}

const hash = createHash("sha256");
// npm rewrites node_modules/.package-lock.json whenever it changes the installed packages.
for (const file of ["tsconfig.json", "tsconfig.base.json", "package.json", "node_modules/.package-lock.json"]) {
	hash.update(readFileSync(file)).update("\0");
}
// The directories that tsconfig.json includes files from.
hashFiles(hash, "packages");
hashFiles(hash, "scripts");

const project = args.join(" ").replace(/\W+/g, "-") || "root";
const cacheFile = `${project}.${hash.digest("hex").slice(0, 16)}.tsbuildinfo`;
const { status, error } = spawnSync(
	process.execPath,
	["node_modules/typescript/bin/tsc", "--noEmit", ...args, "--incremental", "--tsBuildInfoFile", `${cacheDirectory}/${cacheFile}`],
	{ stdio: "inherit" },
);
if (error) throw error;

// Remove this project's caches for other keys.
if (status === 0) {
	for (const file of readdirSync(cacheDirectory)) {
		if (file.startsWith(`${project}.`) && file !== cacheFile) rmSync(`${cacheDirectory}/${file}`, { force: true });
	}
}
process.exit(status ?? 1);
