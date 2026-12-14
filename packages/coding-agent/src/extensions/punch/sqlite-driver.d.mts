// Keep this interface limited to the API shared by node:sqlite and bun:sqlite.
// Driver changes must be checked with both Node and a compiled Bun smoke test.
interface Statement {
	run(...params: Array<string | number>): unknown;
	// node:sqlite returns undefined for no row; bun:sqlite returns null.
	get(...params: Array<string | number>): Record<string, unknown> | null | undefined;
	all(...params: Array<string | number>): Array<Record<string, unknown>>;
}

export interface DatabaseSync {
	exec(sql: string): void;
	prepare(sql: string): Statement;
	close(): void;
}

export declare function openDatabase(path: string): DatabaseSync;
