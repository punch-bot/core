import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export const workspaceSourcePaths = {
	chordIndex: fileURLToPath(new URL("./packages/chord/src/index.ts", import.meta.url)),
	chordContext: fileURLToPath(new URL("./packages/chord/src/context/index.ts", import.meta.url)),
	chordDelta: fileURLToPath(new URL("./packages/chord/src/delta/index.ts", import.meta.url)),
	chordJson: fileURLToPath(new URL("./packages/chord/src/json.ts", import.meta.url)),
	chordWatch: fileURLToPath(new URL("./packages/chord/src/watch.ts", import.meta.url)),
	chordOutput: fileURLToPath(new URL("./packages/chord/src/output.ts", import.meta.url)),
	chordSqlite: fileURLToPath(new URL("./packages/chord/src/sqlite/index.ts", import.meta.url)),
	chordSqliteNode: fileURLToPath(new URL("./packages/chord/src/sqlite/node.ts", import.meta.url)),
	chordSqliteCloudflare: fileURLToPath(new URL("./packages/chord/src/sqlite/cloudflare.ts", import.meta.url)),
	chordTelemetrySqlite: fileURLToPath(new URL("./packages/chord/src/telemetry-sqlite/index.ts", import.meta.url)),
	chordHttp: fileURLToPath(new URL("./packages/chord/src/node/http/index.ts", import.meta.url)),
	chordFiles: fileURLToPath(new URL("./packages/chord/src/node/files/index.ts", import.meta.url)),
	chordWorkers: fileURLToPath(new URL("./packages/chord/src/node/workers/index.ts", import.meta.url)),
	chordPlugins: fileURLToPath(new URL("./packages/chord/src/node/plugins/index.ts", import.meta.url)),
	chordPluginsRuntime: fileURLToPath(new URL("./packages/chord/src/node/plugins/runtime.ts", import.meta.url)),
	chordWeb: fileURLToPath(new URL("./packages/chord/src/web/index.ts", import.meta.url)),
	chordSurfaces: fileURLToPath(new URL("./packages/chord/src/node/surfaces/index.ts", import.meta.url)),
	chordReact: fileURLToPath(new URL("./packages/chord/src/react/index.ts", import.meta.url)),
	chordTui: fileURLToPath(new URL("./packages/chord/src/tui/index.ts", import.meta.url)),
	chordTuiLauncher: fileURLToPath(new URL("./packages/chord/src/node/tui/index.ts", import.meta.url)),
	telemetryIndex: fileURLToPath(new URL("./packages/telemetry/src/index.ts", import.meta.url)),
	telemetryTesting: fileURLToPath(new URL("./packages/telemetry/src/testing/index.ts", import.meta.url)),
	mcpIndex: fileURLToPath(new URL("./packages/mcp/src/index.ts", import.meta.url)),
	mcpConfigSchema: fileURLToPath(new URL("./packages/mcp/src/config-schema.ts", import.meta.url)),
	mcpOAuth: fileURLToPath(new URL("./packages/mcp/src/oauth/index.ts", import.meta.url)),
	mcpTesting: fileURLToPath(new URL("./packages/mcp/src/testing/index.ts", import.meta.url)),
	aiIndex: fileURLToPath(new URL("./packages/ai/src/index.ts", import.meta.url)),
	aiCompat: fileURLToPath(new URL("./packages/ai/src/compat.ts", import.meta.url)),
	aiModels: fileURLToPath(new URL("./packages/ai/src/models.ts", import.meta.url)),
	aiOAuth: fileURLToPath(new URL("./packages/ai/src/oauth.ts", import.meta.url)),
	aiApi: fileURLToPath(new URL("./packages/ai/src/api", import.meta.url)),
	aiProviders: fileURLToPath(new URL("./packages/ai/src/providers", import.meta.url)),
	aiUtils: fileURLToPath(new URL("./packages/ai/src/utils", import.meta.url)),
	agentIndex: fileURLToPath(new URL("./packages/agent/src/index.ts", import.meta.url)),
	codemodeIndex: fileURLToPath(new URL("./packages/codemode/src/index.ts", import.meta.url)),
	codemodeDeclarations: fileURLToPath(new URL("./packages/codemode/src/declarations.ts", import.meta.url)),
	codemodeDiscovery: fileURLToPath(new URL("./packages/codemode/src/discovery.ts", import.meta.url)),
	codemodeSource: fileURLToPath(new URL("./packages/codemode/src/source.ts", import.meta.url)),
	codingAgentIndex: fileURLToPath(new URL("./packages/coding-agent/src/index.ts", import.meta.url)),
	a2aIndex: fileURLToPath(new URL("./packages/a2a/src/index.ts", import.meta.url)),
} as const;

/**
 * The test files under `root` matching `include` that need a fresh module graph: those that mock modules
 * (`vi.mock`, `vi.doMock`), whose mocks a worker shared by several files (`isolate: false`) would keep for the files
 * after them, and those that say so in a line `// vitest: isolated (<why>)` (they rely on module state no other file
 * touched). They run isolated in a project of their own and the rest share workers; a file moves by itself.
 */
export function isolatedTestFiles(root: string, include: readonly string[]): string[] {
	return globSync([...include], { cwd: root, exclude: (file) => file.includes("node_modules") }).filter((file) =>
		/\bvi\.(?:mock|doMock)\(|^\/\/ vitest: isolated\b/m.test(readFileSync(`${root}/${file}`, "utf8")),
	);
}

/** The setup file that resets the process between test files sharing a worker (`vitest.shared-setup.ts`). */
export const SHARED_WORKER_SETUP = fileURLToPath(new URL("./vitest.shared-setup.ts", import.meta.url));

export default defineConfig({
	resolve: {
		conditions: ["source"],
		alias: [
			{ find: /^@punch-bot\/cli$/, replacement: workspaceSourcePaths.codingAgentIndex },
			{ find: /^@punch-bot\/a2a$/, replacement: workspaceSourcePaths.a2aIndex },
			{ find: /^@punch-bot\/chord$/, replacement: workspaceSourcePaths.chordIndex },
			{ find: /^@punch-bot\/chord\/context$/, replacement: workspaceSourcePaths.chordContext },
			{ find: /^@punch-bot\/chord\/delta$/, replacement: workspaceSourcePaths.chordDelta },
			{ find: /^@punch-bot\/chord\/json$/, replacement: workspaceSourcePaths.chordJson },
			{ find: /^@punch-bot\/chord\/watch$/, replacement: workspaceSourcePaths.chordWatch },
			{ find: /^@punch-bot\/chord\/output$/, replacement: workspaceSourcePaths.chordOutput },
			{ find: /^@punch-bot\/chord\/sqlite$/, replacement: workspaceSourcePaths.chordSqlite },
			{ find: /^@punch-bot\/chord\/sqlite\/node$/, replacement: workspaceSourcePaths.chordSqliteNode },
			{ find: /^@punch-bot\/chord\/sqlite\/cloudflare$/, replacement: workspaceSourcePaths.chordSqliteCloudflare },
			{ find: /^@punch-bot\/chord\/telemetry-sqlite$/, replacement: workspaceSourcePaths.chordTelemetrySqlite },
			{ find: /^@punch-bot\/chord\/http$/, replacement: workspaceSourcePaths.chordHttp },
			{ find: /^@punch-bot\/chord\/files$/, replacement: workspaceSourcePaths.chordFiles },
			{ find: /^@punch-bot\/chord\/workers$/, replacement: workspaceSourcePaths.chordWorkers },
			{ find: /^@punch-bot\/chord\/plugins$/, replacement: workspaceSourcePaths.chordPlugins },
			{ find: /^@punch-bot\/chord\/plugins\/runtime$/, replacement: workspaceSourcePaths.chordPluginsRuntime },
			{ find: /^@punch-bot\/chord\/web$/, replacement: workspaceSourcePaths.chordWeb },
			{ find: /^@punch-bot\/chord\/surfaces$/, replacement: workspaceSourcePaths.chordSurfaces },
			{ find: /^@punch-bot\/chord\/react$/, replacement: workspaceSourcePaths.chordReact },
			{ find: /^@punch-bot\/chord\/tui$/, replacement: workspaceSourcePaths.chordTui },
			{ find: /^@punch-bot\/chord\/tui\/launcher$/, replacement: workspaceSourcePaths.chordTuiLauncher },
			{ find: /^@punch-bot\/telemetry$/, replacement: workspaceSourcePaths.telemetryIndex },
			{ find: /^@punch-bot\/telemetry\/testing$/, replacement: workspaceSourcePaths.telemetryTesting },
			{ find: /^@punch-bot\/mcp$/, replacement: workspaceSourcePaths.mcpIndex },
			{ find: /^@punch-bot\/mcp\/config-schema$/, replacement: workspaceSourcePaths.mcpConfigSchema },
			{ find: /^@punch-bot\/mcp\/oauth$/, replacement: workspaceSourcePaths.mcpOAuth },
			{ find: /^@punch-bot\/mcp\/testing$/, replacement: workspaceSourcePaths.mcpTesting },
			{ find: /^@punch-bot\/ai$/, replacement: workspaceSourcePaths.aiIndex },
			{ find: /^@punch-bot\/ai\/compat$/, replacement: workspaceSourcePaths.aiCompat },
			{ find: /^@punch-bot\/ai\/models$/, replacement: workspaceSourcePaths.aiModels },
			{ find: /^@punch-bot\/ai\/oauth$/, replacement: workspaceSourcePaths.aiOAuth },
			{
				find: /^@punch-bot\/ai\/utils\/(.+)$/,
				replacement: `${workspaceSourcePaths.aiUtils}/$1.ts`,
			},
			{
				find: /^@punch-bot\/ai\/api\/(.+)$/,
				replacement: `${workspaceSourcePaths.aiApi}/$1.ts`,
			},
			{
				find: /^@punch-bot\/ai\/providers\/(.+)$/,
				replacement: `${workspaceSourcePaths.aiProviders}/$1.ts`,
			},
			{
				find: /^@punch-bot\/ai\/(.+)$/,
				replacement: fileURLToPath(new URL("./packages/ai/src/$1.ts", import.meta.url)),
			},
			{ find: /^@punch-bot\/agent$/, replacement: workspaceSourcePaths.agentIndex },
			{ find: /^@punch-bot\/codemode$/, replacement: workspaceSourcePaths.codemodeIndex },
			{ find: /^@punch-bot\/codemode\/declarations$/, replacement: workspaceSourcePaths.codemodeDeclarations },
			{ find: /^@punch-bot\/codemode\/discovery$/, replacement: workspaceSourcePaths.codemodeDiscovery },
			{ find: /^@punch-bot\/codemode\/source$/, replacement: workspaceSourcePaths.codemodeSource },
		],
	},
	ssr: { resolve: { conditions: ["source"] } },
});
