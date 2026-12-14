import { Database } from "bun:sqlite";

export function openDatabase(path) {
	return new Database(path);
}
