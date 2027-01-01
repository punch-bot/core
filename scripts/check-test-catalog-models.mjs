import { existsSync, readdirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import {
	isCallExpression,
	isElementAccessExpression,
	isIdentifier,
	isImportDeclaration,
	isNamedImports,
	isNamespaceImport,
	isNoSubstitutionTemplateLiteral,
	isPropertyAccessExpression,
	isStringLiteral,
	isVariableDeclaration,
	skipOuterExpressions,
} from "typescript/ast/is";
import { serverFS } from "typescript/fs";
import { API } from "typescript/sync";

const OS_FILE_SYSTEM = {
	directoryExists: serverFS.useOS,
	getAccessibleEntries: serverFS.useOS,
	realpath: serverFS.useOS,
	stat: serverFS.useOS,
	writeFile: serverFS.useOS,
	removeFile: serverFS.useOS,
};

const IGNORED_DIRS = new Set([".git", "coverage", "dist", "fixtures", "node_modules"]);
const DIRECT_LOOKUP_NAMES = new Set([
	"getModel",
	"getImageModel",
	"getClassifierModel",
	"getBuiltinModel",
	"getBuiltinImageModel",
	"getBuiltinClassifierModel",
]);
const CATALOG_MAP_NAMES = new Set(["MODELS", "IMAGE_MODELS", "CLASSIFIER_MODELS"]);

function isCatalogModuleSpecifier(specifier) {
	if (
		specifier === "@punch-bot/ai" ||
		specifier === "@punch-bot/ai/compat" ||
		specifier === "@punch-bot/ai/providers/all"
	) {
		return true;
	}
	return /(?:^|\/)src\/(?:index|compat|image-models|models\.generated|providers\/all)\.(?:ts|js)$/.test(specifier);
}

function isProviderModelsSpecifier(specifier) {
	return /(?:^|\/)src\/providers\/[^/]+\.models\.(?:ts|js)$/.test(specifier);
}

function getStringLiteralValue(node) {
	if (!node) return undefined;
	const inner = skipOuterExpressions(node);
	if (isStringLiteral(inner) || isNoSubstitutionTemplateLiteral(inner)) {
		return inner.text;
	}
	return undefined;
}

function collectBuiltinProviders(rootDir) {
	const providersDir = join(rootDir, "packages/ai/catalog/providers");
	const providers = new Set();
	if (!existsSync(providersDir)) return providers;
	for (const entry of readdirSync(providersDir, { withFileTypes: true })) {
		if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && entry.name !== "index.ts") {
			providers.add(basename(entry.name, ".ts"));
		}
	}
	return providers;
}

function collectTestFiles(rootDir) {
	const packagesDir = join(rootDir, "packages");
	if (!existsSync(packagesDir)) return [];
	const files = [];

	function walk(directory) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (!IGNORED_DIRS.has(entry.name)) {
					walk(join(directory, entry.name));
				}
				continue;
			}
			if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
				files.push(join(directory, entry.name));
			}
		}
	}

	for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!pkg.isDirectory()) continue;
		const testDir = join(packagesDir, pkg.name, "test");
		if (existsSync(testDir)) walk(testDir);
	}
	return files.sort();
}

function resolveString(arg, constStrings) {
	if (!arg) return undefined;
	const inner = skipOuterExpressions(arg);
	return isIdentifier(inner) ? constStrings.get(inner.text) : getStringLiteralValue(inner);
}

function isNonBuiltinProviderArg(arg, constStrings, builtinProviders) {
	const provider = resolveString(arg, constStrings);
	return provider !== undefined && !builtinProviders.has(provider);
}

function isCatalogMapAccess(node, catalogMaps, catalogNamespaces) {
	const inner = skipOuterExpressions(node);
	if (isIdentifier(inner)) {
		return catalogMaps.has(inner.text);
	}
	if (isPropertyAccessExpression(inner) && isIdentifier(inner.expression)) {
		return catalogNamespaces.has(inner.expression.text) && CATALOG_MAP_NAMES.has(inner.name.text);
	}
	return false;
}

function isOneLevelCatalogMapAccess(node, catalogMaps, catalogNamespaces) {
	const inner = skipOuterExpressions(node);
	if (isPropertyAccessExpression(inner) || isElementAccessExpression(inner)) {
		return isCatalogMapAccess(inner.expression, catalogMaps, catalogNamespaces);
	}
	return false;
}

function isExpectToBeUndefinedArg(node) {
	const parent = node.parent;
	if (!parent || !isCallExpression(parent) || !isIdentifier(parent.expression) || parent.expression.text !== "expect") {
		return false;
	}
	const grandParent = parent.parent;
	if (
		!grandParent ||
		!isPropertyAccessExpression(grandParent) ||
		grandParent.name.text !== "toBeUndefined"
	) {
		return false;
	}
	return Boolean(grandParent.parent && isCallExpression(grandParent.parent));
}

const rootDir = process.cwd();
const builtinProviders = collectBuiltinProviders(rootDir);
const files = collectTestFiles(rootDir);
const failures = [];

if (files.length > 0) {
	const configPath = resolve(rootDir, "tsconfig.check-test-catalog-models.json");
	const config = JSON.stringify({
		compilerOptions: { noResolve: true, noLib: true, types: [] },
		files: files.map((file) => resolve(file)),
	});
	const api = new API({
		cwd: rootDir,
		fs: {
			...OS_FILE_SYSTEM,
			fileExists: (fileName) => (resolve(fileName) === configPath ? true : serverFS.useOS),
			readFile: (fileName) => (resolve(fileName) === configPath ? config : serverFS.useOS),
		},
	});

	try {
		const program = api.createSnapshot({ openProjects: [configPath] }).getConfiguredProject(configPath).program;
		for (const file of files) {
			const sourceFile = program.getSourceFile(resolve(file));
			const directLookupFns = new Map();
			const catalogMaps = new Set();
			const providerModelMaps = new Set();
			const catalogNamespaces = new Set();
			const constStrings = new Map();
			let usesBuiltinRegistry = false;

			function report(node, message) {
				const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
				failures.push(`${relative(rootDir, file)}:${line + 1}:${character + 1}: ${message}`);
			}

			for (const statement of sourceFile.statements) {
				if (!isImportDeclaration(statement) || !statement.importClause) continue;
				if (statement.importClause.isTypeOnly) continue;
				const specifier = getStringLiteralValue(statement.moduleSpecifier);
				if (!specifier) continue;
				const isCatalogSpecifier = isCatalogModuleSpecifier(specifier);
				const isProviderModels = isProviderModelsSpecifier(specifier);
				const isModelRuntimeSpecifier = /(?:^|\/)model-runtime\.(?:ts|js)$/.test(specifier);
				if (!isCatalogSpecifier && !isProviderModels && !isModelRuntimeSpecifier) continue;

				const bindings = statement.importClause.namedBindings;
				if (!bindings) continue;
				if (isNamedImports(bindings)) {
					for (const element of bindings.elements) {
						if (element.isTypeOnly) continue;
						const importedName = element.propertyName ? element.propertyName.text : element.name.text;
						const localName = element.name.text;
						if (isCatalogSpecifier) {
							if (DIRECT_LOOKUP_NAMES.has(importedName)) {
								directLookupFns.set(localName, importedName);
							} else if (CATALOG_MAP_NAMES.has(importedName)) {
								catalogMaps.add(localName);
							} else if (importedName === "builtinModels") {
								usesBuiltinRegistry = true;
							}
						}
						if (isProviderModels && importedName.endsWith("_MODELS")) {
							providerModelMaps.add(localName);
						}
						if (isModelRuntimeSpecifier && importedName === "ModelRuntime") {
							usesBuiltinRegistry = true;
						}
					}
				} else if (isCatalogSpecifier && isNamespaceImport(bindings)) {
					catalogNamespaces.add(bindings.name.text);
					usesBuiltinRegistry = true;
				}
			}

			if (
				directLookupFns.size === 0 &&
				catalogMaps.size === 0 &&
				providerModelMaps.size === 0 &&
				catalogNamespaces.size === 0 &&
				!usesBuiltinRegistry
			) {
				continue;
			}

			function collectConstStrings(node) {
				if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer) {
					const value = getStringLiteralValue(node.initializer);
					if (value !== undefined) {
						constStrings.set(node.name.text, value);
					}
				}
				node.forEachChild(collectConstStrings);
			}
			collectConstStrings(sourceFile);

			function visit(node) {
				if (isCallExpression(node)) {
					const callee = skipOuterExpressions(node.expression);
					if (isIdentifier(callee) && directLookupFns.has(callee.text)) {
						if (!isNonBuiltinProviderArg(node.arguments[0], constStrings, builtinProviders)) {
							report(
								node,
								`direct catalog lookup ${directLookupFns.get(callee.text)}() is forbidden in tests; use a local fixture, synthetic catalog, or capability-based selector`,
							);
						}
					} else if (
						isPropertyAccessExpression(callee) &&
						isIdentifier(callee.expression) &&
						catalogNamespaces.has(callee.expression.text) &&
						DIRECT_LOOKUP_NAMES.has(callee.name.text)
					) {
						if (!isNonBuiltinProviderArg(node.arguments[0], constStrings, builtinProviders)) {
							report(
								node,
								`direct catalog lookup ${callee.expression.text}.${callee.name.text}() is forbidden in tests; use a local fixture, synthetic catalog, or capability-based selector`,
							);
						}
					} else if (
						usesBuiltinRegistry &&
						isPropertyAccessExpression(callee) &&
						(callee.name.text === "getModel" || callee.name.text === "getModelOfType") &&
						!isExpectToBeUndefinedArg(node)
					) {
						const providerArg = callee.name.text === "getModel" ? node.arguments[0] : node.arguments[1];
						const modelIdArg = callee.name.text === "getModel" ? node.arguments[1] : node.arguments[2];
						const providerLiteral = resolveString(providerArg, constStrings);
						const modelIdLiteral = resolveString(modelIdArg, constStrings);
						if (
							providerLiteral !== undefined &&
							builtinProviders.has(providerLiteral) &&
							modelIdLiteral !== undefined
						) {
							report(
								node,
								`direct built-in catalog lookup .${callee.name.text}(${JSON.stringify(providerLiteral)}, ${JSON.stringify(modelIdLiteral)}) is forbidden in tests; select dynamically or use a fixture`,
							);
						}
					}
				} else if (isElementAccessExpression(node) || isPropertyAccessExpression(node)) {
					if (isOneLevelCatalogMapAccess(node.expression, catalogMaps, catalogNamespaces)) {
						report(
							node,
							"direct model ID lookup in MODELS/IMAGE_MODELS/CLASSIFIER_MODELS is forbidden in tests; use a local fixture, synthetic catalog, or capability-based selector",
						);
					} else {
						const target = skipOuterExpressions(node.expression);
						if (isIdentifier(target) && providerModelMaps.has(target.text)) {
							report(
								node,
								`direct model ID lookup in ${target.text} is forbidden in tests; use a local fixture, synthetic catalog, or capability-based selector`,
							);
						}
					}
				}

				node.forEachChild(visit);
			}

			visit(sourceFile);
		}
	} finally {
		api.close();
	}
}

if (failures.length > 0) {
	console.error("Tests must not pin live catalog model IDs directly:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
