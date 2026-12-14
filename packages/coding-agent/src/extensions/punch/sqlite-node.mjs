// Loading node:sqlite emits a warning on Node 22, even for commands that never open the store.
export function openDatabase(path) {
	const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
	return new DatabaseSync(path);
}
