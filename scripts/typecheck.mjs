// Runs `tsc --noEmit` with an incremental cache in node_modules/.cache/typecheck, from the repository root.
// tsc 7.0.2 re-checks a changed file and the files that import it. It does not re-check files that a change reaches
// in other ways: imported JSON, ambient declarations, module or global augmentations, and compiler options such as
// "lib" and "paths". Two rules start a full check for those: the cache is keyed by the content of all such files, and
// a run whose program gained, lost or changed a declaration or JSON file is repeated without the cache.
// Not covered: a "declare module" for another package whose types come from an imported .ts file. An edit to that file
// is not seen by files that use the augmented type only through relative imports inside the augmented package.
// Usage: node scripts/typecheck.mjs [-p <tsconfig>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";

const cacheDirectory = "node_modules/.cache/typecheck";
const args = process.argv.slice(2);

/** Whether a change to this file can affect files that do not import it, or is otherwise missed by tsc. */
function needsFullCheck(path, content) {
	return (
		/\.(?:json|d\.[cm]?ts)$/.test(path) ||
		// Augmentations.
		/\bdeclare\b.*\b(?:global|module|namespace)\b/.test(content) ||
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

function cacheKey() {
	const hash = createHash("sha256");
	for (const file of ["tsconfig.json", "tsconfig.base.json", "package.json"]) {
		hash.update(readFileSync(file)).update("\0");
	}
	// The directories that tsconfig.json includes files from.
	hashFiles(hash, "packages");
	hashFiles(hash, "scripts");
	return hash.digest("hex").slice(0, 16);
}

/** The declaration and JSON files of the program in a cache, with their versions, or undefined without a usable cache. */
function globalInputs(file) {
	try {
		const { fileNames, fileInfos } = JSON.parse(readFileSync(file, "utf8"));
		return fileNames
			.map((name, index) => ({ name, info: fileInfos[index] }))
			.filter(({ name, info }) => /\.(?:json|d\.[cm]?ts)$/.test(name) || info.affectsGlobalScope)
			.map(({ name, info }) => `${name} ${info.version ?? info}`)
			.sort()
			.join("\n");
	} catch {
		return undefined;
	}
}

const project = args.join(" ").replace(/\W+/g, "-") || "root";
const key = cacheKey();
const cacheFile = `${project}.${key}.tsbuildinfo`;
// tsc works on a copy, so an interrupted or simultaneous run cannot leave a result that was not accepted below. The
// copy always has the same file name, because tsc does more work when the name differs from the one in the cache.
const workDirectory = `${cacheDirectory}/run-${process.pid}`;
const workFile = `${workDirectory}/work.tsbuildinfo`;

function runTsc() {
	const { status, error } = spawnSync(
		process.execPath,
		["node_modules/typescript/bin/tsc", "--noEmit", ...args, "--incremental", "--tsBuildInfoFile", workFile],
		{ stdio: "inherit" },
	);
	if (error) throw error;
	return status ?? 1;
}

let status;
mkdirSync(workDirectory, { recursive: true });
try {
	try {
		copyFileSync(`${cacheDirectory}/${cacheFile}`, workFile);
	} catch {
		rmSync(workFile, { force: true }); // No cache yet.
	}
	const before = globalInputs(workFile);
	status = runTsc();
	if (before !== undefined && globalInputs(workFile) !== before) {
		console.log("The declaration files in the program changed. Ignore any errors above; checking all files again.");
		rmSync(workFile, { force: true });
		status = runTsc();
	}
	// Keep the result unless a file in the key was edited while tsc ran.
	if (globalInputs(workFile) !== undefined && cacheKey() === key) {
		renameSync(workFile, `${cacheDirectory}/${cacheFile}`);
		for (const file of readdirSync(cacheDirectory)) {
			if (file.startsWith(`${project}.`) && file !== cacheFile) rmSync(`${cacheDirectory}/${file}`, { force: true });
		}
	}
} finally {
	rmSync(workDirectory, { recursive: true, force: true });
}
process.exit(status);
