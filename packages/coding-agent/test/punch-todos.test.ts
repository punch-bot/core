import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
	ContextEvent,
	ContextEventResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	SessionStartEvent,
} from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { issueToken } from "../src/extensions/punch/auth.ts";
import { handlePunchRequest } from "../src/extensions/punch/server.ts";
import { TodoStore } from "../src/extensions/punch/todo-store.ts";
import { applyTodoAction, installTodos, loadTodos, type TodoState } from "../src/extensions/punch/todos.ts";

type ContextHandler = ExtensionHandler<ContextEvent, ContextEventResult>;
type SessionStartHandler = ExtensionHandler<SessionStartEvent>;

interface ToolDefinition {
	name: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters?: unknown;
	execute?: (
		callId: string,
		args: Record<string, unknown>,
		_signal: unknown,
		_onUpdate: unknown,
		ctx: ExtensionContext,
	) => Promise<{ content: unknown[]; details: unknown }>;
}

function emptyState(): TodoState {
	return { todos: [], nextId: 1, log: [] };
}

function stateWith(items: Array<{ id: number; text: string; done?: boolean }>): TodoState {
	const todos = items.map((item) => ({ id: item.id, text: item.text, done: item.done ?? false, createdAt: 1 }));
	return { todos, nextId: todos.length + 1, log: [] };
}

const stores: TodoStore[] = [];

function closeStores(): void {
	for (const store of stores.splice(0)) store.close();
}

afterEach(closeStores);

function setup(store = new TodoStore(":memory:")) {
	stores.push(store);
	const handlers = new Map<string, unknown>();
	const tools: ToolDefinition[] = [];
	const setWidget = vi.fn();
	let sessionId = "session-one";
	let sessionFile: string | undefined = "session.jsonl";
	const api = {
		on(event: string, handler: unknown) {
			handlers.set(event, handler);
		},
		registerTool(tool: ToolDefinition) {
			tools.push(tool);
		},
	} as unknown as ExtensionAPI;

	installTodos(api, store);

	const ctx = {
		hasUI: true,
		cwd: process.cwd(),
		ui: { setWidget },
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
			getHeader: () => ({ cwd: ctx.cwd }),
		},
	} as unknown as ExtensionContext;

	return {
		api,
		ctx,
		store,
		setSessionId(id: string) {
			sessionId = id;
		},
		setSessionFile(file: string | undefined) {
			sessionFile = file;
		},
		setWidget,
		tools,
		contextHandler: handlers.get("context") as ContextHandler,
		sessionStartHandler: handlers.get("session_start") as SessionStartHandler,
		todoTool: tools.find((candidate) => candidate.name === "todo"),
	};
}

describe("applyTodoAction", () => {
	it("adds items and returns a changed result", () => {
		const result = applyTodoAction(emptyState(), { action: "add", text: "write tests" });
		expect(result.changed).toBe(true);
		expect(result.state.todos).toEqual([{ id: 1, text: "write tests", done: false, createdAt: expect.any(Number) }]);
		expect(result.state.nextId).toBe(2);
		expect(result.state.log[0]?.summary).toBe("Added #1: write tests");
	});

	it("trims whitespace from added text", () => {
		const result = applyTodoAction(emptyState(), { action: "add", text: "  padded  " });
		expect(result.state.todos[0]?.text).toBe("padded");
	});

	it("rejects empty add text", () => {
		expect(() => applyTodoAction(emptyState(), { action: "add", text: "   " })).toThrow("text is required for add");
	});

	it("toggles items done and back", () => {
		let state = stateWith([{ id: 1, text: "step one" }]);
		state = applyTodoAction(state, { action: "toggle", id: 1 }).state;
		expect(state.todos[0]?.done).toBe(true);
		expect(state.log[0]?.summary).toBe("Completed #1: step one");
		state = applyTodoAction(state, { action: "toggle", id: 1 }).state;
		expect(state.todos[0]?.done).toBe(false);
		expect(state.log[0]?.summary).toBe("Reopened #1: step one");
	});

	it("rejects toggling a missing item", () => {
		expect(() => applyTodoAction(emptyState(), { action: "toggle", id: 99 })).toThrow("todo #99 not found");
	});

	it("requires an id for toggle, update, and split at the execute layer", async () => {
		const { todoTool, ctx } = setup();
		for (const action of ["toggle", "update", "split"]) {
			await expect(todoTool?.execute?.(`call-${action}`, { action }, undefined, undefined, ctx)).rejects.toThrow(
				`id is required for ${action}`,
			);
		}
	});

	it("updates item text", () => {
		const result = applyTodoAction(stateWith([{ id: 1, text: "old" }]), { action: "update", id: 1, text: "new" });
		expect(result.state.todos[0]?.text).toBe("new");
		expect(result.state.log[0]?.summary).toBe("Updated #1: new");
	});

	it("update with unchanged text is a no-op", () => {
		const before = stateWith([{ id: 1, text: "step" }]);
		const result = applyTodoAction(before, { action: "update", id: 1, text: "  step  " });
		expect(result.changed).toBe(false);
		expect(result.state).toBe(before);
		expect(result.state.log).toEqual([]);
	});

	it("splits an item into multiple items with fresh ids", () => {
		const result = applyTodoAction(stateWith([{ id: 1, text: "big task" }]), {
			action: "split",
			id: 1,
			parts: ["part a", "part b", "part c"],
		});
		expect(result.state.todos.map((todo) => todo.text)).toEqual(["part a", "part b", "part c"]);
		expect(result.state.todos.map((todo) => todo.id)).toEqual([2, 3, 4]);
		expect(result.state.nextId).toBe(5);
		expect(result.state.log[0]?.summary).toBe("Split #1 into 3 items");
	});

	it("rejects split with fewer than two parts", () => {
		expect(() =>
			applyTodoAction(stateWith([{ id: 1, text: "big" }]), { action: "split", id: 1, parts: ["only"] }),
		).toThrow("split requires at least two parts");
	});

	it("clears all items", () => {
		const result = applyTodoAction(
			stateWith([
				{ id: 1, text: "a" },
				{ id: 2, text: "b" },
			]),
			{ action: "clear" },
		);
		expect(result.state.todos).toEqual([]);
		expect(result.state.log[0]?.summary).toBe("Cleared plan");
	});

	it("list is a no-op that does not touch state or the log", () => {
		const before = stateWith([{ id: 1, text: "a" }]);
		const result = applyTodoAction(before, { action: "list" });
		expect(result.changed).toBe(false);
		expect(result.state).toBe(before);
		expect(result.state.log).toEqual([]);
		expect(result.text).toContain("[ ] #1 a");
	});

	it("keeps the log bounded", () => {
		let state = emptyState();
		for (let i = 0; i < 15; i += 1) {
			state = applyTodoAction(state, { action: "add", text: `item ${i}` }).state;
		}
		expect(state.log.length).toBe(10);
		expect(state.log[0]?.summary).toBe("Added #15: item 14");
	});
});

describe("legacy JSON parsing", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "punch-todos-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("returns an empty state for a missing file", () => {
		expect(loadTodos(join(dir, "missing.json"))).toEqual(emptyState());
	});

	it("returns an empty state for corrupt json", () => {
		const file = join(dir, "todos.json");
		writeFileSync(file, "{ not json");
		expect(loadTodos(file)).toEqual(emptyState());
	});

	it("drops invalid todo and log entries and fixes nextId", () => {
		const file = join(dir, "todos.json");
		writeFileSync(
			file,
			JSON.stringify({
				todos: [
					{ id: 2, text: "missing done", createdAt: 1 },
					{ id: "3", text: "string id", done: false, createdAt: 1 },
					{ id: 4, text: "ok", done: true, createdAt: 1 },
					null,
				],
				nextId: 1,
				log: [{ at: 1, summary: "good" }, { summary: "missing at" }, null, "not an object"],
			}),
		);
		const state = loadTodos(file);
		expect(state.todos).toEqual([{ id: 4, text: "ok", done: true, createdAt: 1 }]);
		expect(state.nextId).toBe(5);
		expect(state.log).toEqual([{ at: 1, summary: "good" }]);
	});

	it("drops out-of-range numeric fields and non-safe nextId", () => {
		const file = join(dir, "todos.json");
		writeFileSync(
			file,
			'{"todos":[{"id":1e400,"text":"infinite id","done":false,"createdAt":1},{"id":1,"text":"infinite createdAt","done":false,"createdAt":1e400},{"id":2,"text":"ok","done":false,"createdAt":3}],"nextId":1,"log":[{"at":1e400,"summary":"infinite at"},{"at":2,"summary":"ok"}]}',
		);
		const state = loadTodos(file);
		expect(state.todos).toEqual([{ id: 2, text: "ok", done: false, createdAt: 3 }]);
		expect(state.nextId).toBe(3);
		expect(state.log).toEqual([{ at: 2, summary: "ok" }]);
	});

	it("repairs a non-safe nextId to maxId + 1 on an empty plan", () => {
		const file = join(dir, "todos.json");
		writeFileSync(file, '{"todos":[],"nextId":1e400,"log":[]}');
		const state = loadTodos(file);
		expect(state).toEqual(emptyState());
		expect(state.nextId).toBe(1);
	});

	it("drops duplicate ids keeping the first occurrence", () => {
		const file = join(dir, "todos.json");
		writeFileSync(
			file,
			JSON.stringify({
				todos: [
					{ id: 1, text: "first", done: false, createdAt: 1 },
					{ id: 1, text: "conflicting", done: true, createdAt: 2 },
					{ id: 2, text: "second", done: false, createdAt: 3 },
				],
				nextId: 3,
				log: [],
			}),
		);
		const state = loadTodos(file);
		expect(state.todos).toEqual([
			{ id: 1, text: "first", done: false, createdAt: 1 },
			{ id: 2, text: "second", done: false, createdAt: 3 },
		]);
		expect(state.nextId).toBe(3);
	});

	it("repairs a non-safe nextId without dropping valid todos", () => {
		const file = join(dir, "todos.json");
		writeFileSync(file, '{"todos":[{"id":7,"text":"keep me","done":false,"createdAt":1}],"nextId":1e400,"log":[]}');
		const state = loadTodos(file);
		expect(state.todos).toEqual([{ id: 7, text: "keep me", done: false, createdAt: 1 }]);
		expect(state.nextId).toBe(8);
	});
});

describe("TodoStore", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "punch-todo-store-"));
	});

	afterEach(() => {
		closeStores();
		rmSync(dir, { recursive: true, force: true });
	});

	it("persists ordered tasks across connections and isolates sessions", () => {
		const path = join(dir, "todos.sqlite");
		const first = new TodoStore(path);
		stores.push(first);
		first.apply("thread-one", { action: "add", text: "first" });
		first.apply("thread-one", { action: "add", text: "second" });
		first.apply("thread-two", { action: "add", text: "other" });
		const reopened = new TodoStore(path);
		stores.push(reopened);
		expect(reopened.load("thread-one").todos.map((item) => item.text)).toEqual(["first", "second"]);
		expect(reopened.load("thread-two").todos.map((item) => item.text)).toEqual(["other"]);
		expect(reopened.load("thread-two").todos[0]?.id).toBe(1);
	});

	it("isolates the same custom session ID in different working directories", () => {
		const store = new TodoStore(join(dir, "todos.sqlite"));
		stores.push(store);
		const firstCwd = join(dir, "first");
		const secondCwd = join(dir, "second");
		store.apply("work", { action: "add", text: "first project" }, firstCwd);
		store.apply("work", { action: "add", text: "second project" }, secondCwd);
		store.delete("work", firstCwd);
		expect(store.load("work", firstCwd)).toEqual(emptyState());
		expect(store.load("work", secondCwd).todos[0]?.text).toBe("second project");
	});

	it("shares committed actions across independent connections", () => {
		const path = join(dir, "todos.sqlite");
		const first = new TodoStore(path);
		const second = new TodoStore(path);
		stores.push(first, second);
		first.apply("thread", { action: "add", text: "first" });
		second.apply("thread", { action: "add", text: "second" });
		first.apply("thread", { action: "split", id: 1, parts: ["a", "b"] });
		expect(second.load("thread").todos.map((item) => [item.id, item.text])).toEqual([
			[3, "a"],
			[4, "b"],
			[2, "second"],
		]);
	});

	it("deletes only the selected session and does not reimport its old tasks", () => {
		const path = join(dir, "todos.sqlite");
		const legacy = join(dir, "todos.json");
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 7, text: "old", done: false, createdAt: 1 }], nextId: 8, log: [] }),
		);
		const store = new TodoStore(path);
		stores.push(store);
		store.migrateLegacy("thread-one", legacy);
		store.apply("thread-two", { action: "add", text: "other" });
		expect(store.load("thread-one").todos[0]?.text).toBe("old");
		store.delete("thread-one");
		store.migrateLegacy("thread-one", legacy);
		expect(store.load("thread-one")).toEqual(emptyState());
		expect(() => store.apply("thread-one", { action: "add", text: "late write" })).toThrow(
			"Session tasks were deleted",
		);
		expect(store.load("thread-two").todos[0]?.text).toBe("other");
	});

	it("reset prevents an unmigrated legacy list from appearing in the next session", () => {
		const legacy = join(dir, "todos.json");
		writeFileSync(legacy, "{broken");
		const store = new TodoStore(join(dir, "todos.sqlite"));
		stores.push(store);
		expect(() => store.migrateLegacy("old-session", legacy)).toThrow();
		store.delete("old-session");
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 1, text: "old", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		store.migrateLegacy("new-session", legacy);
		expect(store.load("new-session")).toEqual(emptyState());
	});

	it("migrates legacy lists from different working directories independently", () => {
		const path = join(dir, "todos.sqlite");
		const firstLegacy = join(dir, "first", "todos.json");
		const secondLegacy = join(dir, "second", "todos.json");
		mkdirSync(dirname(firstLegacy), { recursive: true });
		mkdirSync(dirname(secondLegacy), { recursive: true });
		writeFileSync(
			firstLegacy,
			JSON.stringify({ todos: [{ id: 1, text: "first", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		writeFileSync(
			secondLegacy,
			JSON.stringify({ todos: [{ id: 1, text: "second", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		const first = new TodoStore(path);
		const second = new TodoStore(path);
		stores.push(first, second);
		first.migrateLegacy("first-session", firstLegacy);
		second.migrateLegacy("second-session", secondLegacy);
		expect(first.load("first-session").todos[0]?.text).toBe("first");
		expect(second.load("second-session").todos[0]?.text).toBe("second");
	});

	it("keeps a malformed legacy file available for a later migration attempt", () => {
		const legacy = join(dir, "todos.json");
		writeFileSync(legacy, "{broken");
		const store = new TodoStore(join(dir, "todos.sqlite"));
		stores.push(store);
		expect(() => store.migrateLegacy("session", legacy)).toThrow();
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 1, text: "recovered", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		store.migrateLegacy("session", legacy);
		expect(store.load("session").todos[0]?.text).toBe("recovered");
	});

	it("preserves an unmigrated file when the first session already has tasks", () => {
		const legacy = join(dir, "todos.json");
		writeFileSync(legacy, "{broken");
		const store = new TodoStore(join(dir, "todos.sqlite"));
		stores.push(store);
		expect(() => store.migrateLegacy("first-session", legacy)).toThrow();
		store.apply("first-session", { action: "add", text: "new task" });
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 1, text: "old task", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		store.migrateLegacy("first-session", legacy);
		store.migrateLegacy("second-session", legacy);
		expect(store.load("first-session").todos[0]?.text).toBe("new task");
		expect(store.load("second-session").todos[0]?.text).toBe("old task");
	});

	it("does not consume a skipped legacy import when deleting a populated session", () => {
		const legacy = join(dir, "todos.json");
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 1, text: "old task", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		const store = new TodoStore(join(dir, "todos.sqlite"));
		stores.push(store);
		store.apply("first-session", { action: "add", text: "new task" });
		store.migrateLegacy("first-session", legacy);
		store.delete("first-session");
		store.migrateLegacy("second-session", legacy);
		expect(store.load("second-session").todos[0]?.text).toBe("old task");
	});

	it("does not consume a legacy file that appears after a session was deleted", () => {
		const legacy = join(dir, "todos.json");
		const store = new TodoStore(join(dir, "todos.sqlite"));
		stores.push(store);
		store.migrateLegacy("first-session", legacy);
		store.delete("first-session");
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 1, text: "later", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		store.migrateLegacy("second-session", legacy);
		expect(store.load("second-session").todos[0]?.text).toBe("later");
	});

	it("keeps a migration consumed when its database and JSON file move together", () => {
		const original = join(dir, "original");
		const moved = join(dir, "moved");
		mkdirSync(original);
		writeFileSync(
			join(original, "todos.json"),
			JSON.stringify({ todos: [{ id: 1, text: "old", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		const first = new TodoStore(join(original, "todos.sqlite"));
		first.migrateLegacy("first-session", join(original, "todos.json"));
		first.close();
		renameSync(original, moved);
		const reopened = new TodoStore(join(moved, "todos.sqlite"));
		stores.push(reopened);
		reopened.migrateLegacy("second-session", join(moved, "todos.json"));
		expect(reopened.load("second-session")).toEqual(emptyState());
	});

	it("defers opening the database until first use and rejects operations after close", () => {
		const path = join(dir, "todos.sqlite");
		const unopened = new TodoStore(path);
		expect(existsSync(path)).toBe(false);
		expect(() => unopened.close()).not.toThrow();
		expect(existsSync(path)).toBe(false);
		expect(() => unopened.load("thread")).toThrow("Todo store is closed");

		const opened = new TodoStore(path);
		stores.push(opened);
		opened.apply("thread", { action: "add", text: "task" });
		expect(existsSync(path)).toBe(true);
		opened.close();
		expect(() => opened.load("thread")).toThrow("Todo store is closed");
	});
});

describe("todo API", () => {
	it("requires authentication and deletes only the requested session", async () => {
		const previousPassword = process.env.PI_SERVER_PASSWORD;
		try {
			process.env.PI_SERVER_PASSWORD = "test-password";
			const store = new TodoStore(":memory:");
			stores.push(store);
			store.apply("first", { action: "add", text: "first task" });
			store.apply("second", { action: "add", text: "second task" });
			const otherCwd = join(tmpdir(), "other-project");
			store.apply("first", { action: "add", text: "other project" }, otherCwd);
			const server = createServer((req, res) => {
				void handlePunchRequest(req, res, store);
			});
			try {
				await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("Expected TCP address");
				const base = `http://127.0.0.1:${address.port}`;
				expect((await fetch(`${base}/todos/first`)).status).toBe(401);
				const headers = { authorization: `Basic ${Buffer.from("opencode:test-password").toString("base64")}` };
				const before = await fetch(`${base}/todos/first`, { headers });
				expect(before.status).toBe(200);
				const body = (await before.json()) as { todos: Array<{ text: string }> };
				expect(body.todos[0]?.text).toBe("first task");
				const otherHeaders = { authorization: `Bearer ${issueToken("other-user").token}` };
				expect((await fetch(`${base}/todos/first`, { headers: otherHeaders })).status).toBe(403);
				expect((await fetch(`${base}/todos/first`, { method: "DELETE", headers: otherHeaders })).status).toBe(403);
				expect(store.load("first").todos[0]?.text).toBe("first task");
				expect((await fetch(`${base}/todos/first`, { method: "DELETE", headers })).status).toBe(200);
				expect(store.load("first")).toEqual(emptyState());
				expect(store.load("second").todos[0]?.text).toBe("second task");
				const scopedUrl = `${base}/todos/first?cwd=${encodeURIComponent(otherCwd)}`;
				const scoped = await fetch(scopedUrl, { headers });
				expect(((await scoped.json()) as TodoState).todos[0]?.text).toBe("other project");
				expect((await fetch(scopedUrl, { method: "DELETE", headers })).status).toBe(200);
				expect(store.load("first", otherCwd)).toEqual(emptyState());
				expect((await fetch(`${base}/todos/first?cwd=relative`, { headers })).status).toBe(400);
				for (const invalidId of ["%2F", "%20", "%00", "%ZZ"]) {
					expect((await fetch(`${base}/todos/${invalidId}`, { headers })).status).toBe(400);
					expect((await fetch(`${base}/todos/${invalidId}`, { method: "DELETE", headers })).status).toBe(400);
				}
			} finally {
				await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			}
		} finally {
			if (previousPassword === undefined) delete process.env.PI_SERVER_PASSWORD;
			else process.env.PI_SERVER_PASSWORD = previousPassword;
		}
	});
});

describe("installTodos", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "punch-todos-"));
		process.env.PI_DATA_DIR = dir;
	});

	afterEach(() => {
		closeStores();
		delete process.env.PI_DATA_DIR;
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps session startup usable when a legacy file is malformed", () => {
		const legacy = join(dir, "todos.json");
		writeFileSync(legacy, "{broken");
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { sessionStartHandler, ctx, store } = setup(new TodoStore(":memory:"));
			expect(() => sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx)).not.toThrow();
			expect(warning).toHaveBeenCalledWith(expect.stringContaining("Could not import legacy Punch todos"));
			writeFileSync(
				legacy,
				JSON.stringify({ todos: [{ id: 1, text: "repaired", done: false, createdAt: 1 }], nextId: 2, log: [] }),
			);
			sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
			expect(store.load("session-one").todos[0]?.text).toBe("repaired");
		} finally {
			warning.mockRestore();
		}
	});

	it("imports the legacy file from the active working directory", () => {
		const previousDataDir = process.env.PI_DATA_DIR;
		try {
			delete process.env.PI_DATA_DIR;
			const cwd = join(dir, "project");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "todos.json"),
				JSON.stringify({ todos: [{ id: 1, text: "project task", done: false, createdAt: 1 }], nextId: 2, log: [] }),
			);
			const { sessionStartHandler, ctx, store } = setup(new TodoStore(":memory:"));
			Object.assign(ctx, { cwd });
			sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
			expect(store.load("session-one", cwd).todos[0]?.text).toBe("project task");
		} finally {
			if (previousDataDir === undefined) delete process.env.PI_DATA_DIR;
			else process.env.PI_DATA_DIR = previousDataDir;
		}
	});

	it("leaves legacy tasks for a persistent session after an ephemeral session", () => {
		const legacy = join(dir, "todos.json");
		writeFileSync(
			legacy,
			JSON.stringify({ todos: [{ id: 1, text: "old task", done: false, createdAt: 1 }], nextId: 2, log: [] }),
		);
		const { sessionStartHandler, ctx, store, setSessionFile, setSessionId } = setup(new TodoStore(":memory:"));
		setSessionFile(undefined);
		sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
		expect(store.load("session-one")).toEqual(emptyState());
		setSessionId("persistent-session");
		setSessionFile("session.jsonl");
		sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
		expect(store.load("persistent-session").todos[0]?.text).toBe("old task");
	});

	it("registers a todo tool with guidelines", () => {
		const { todoTool } = setup();
		expect(todoTool).toBeDefined();
		expect(todoTool?.promptSnippet).toBe("Track your plan with the todo tool");
		expect(todoTool?.promptGuidelines).toContain("Check the plan before every next action; keep it current.");
	});

	it("injects nothing when the plan is empty", async () => {
		const { contextHandler, todoTool, ctx } = setup();
		const result = await todoTool?.execute?.("call-0", { action: "list" }, undefined, undefined, ctx);
		expect(result?.content[0]).toEqual({ type: "text", text: "Plan is empty." });
		expect(await contextHandler?.({ type: "context", messages: [] }, ctx)).toBeUndefined();
	});

	it("injects the plan into context before each call", async () => {
		const { contextHandler, todoTool, ctx } = setup();
		await todoTool?.execute?.("call-1", { action: "add", text: "step one" }, undefined, undefined, ctx);
		const result = await contextHandler?.({ type: "context", messages: [] }, ctx);
		expect(result?.messages?.length).toBe(1);
		const message = result?.messages?.[0];
		expect(message?.role).toBe("custom");
		expect((message as { customType?: string }).customType).toBe("punch-todo-context");
		expect((message as { display?: boolean }).display).toBe(false);
		expect((message as { content?: string }).content).toContain("[Punch plan]");
		expect((message as { content?: string }).content).toContain("[ ] #1 step one");
	});

	it("persists mutations through the tool", async () => {
		const { todoTool, ctx, store } = setup(new TodoStore(join(dir, "todos.sqlite")));
		await todoTool?.execute?.("call-1", { action: "add", text: "step one" }, undefined, undefined, ctx);
		await todoTool?.execute?.("call-2", { action: "add", text: "step two" }, undefined, undefined, ctx);
		expect(store.load("session-one").todos.map((todo) => todo.text)).toEqual(["step one", "step two"]);
	});

	it("returns the current list in tool result details", async () => {
		const { todoTool, ctx } = setup();
		const run = (callId: string, args: Record<string, unknown>) =>
			todoTool?.execute?.(callId, args, undefined, undefined, ctx);
		expect((await run("call-0", { action: "list" }))?.details).toEqual({ todos: [] });
		await run("call-1", { action: "add", text: "step one" });
		await run("call-2", { action: "add", text: "step two" });
		await run("call-3", { action: "toggle", id: 1 });
		const split = await run("call-4", { action: "split", id: 2, parts: ["part a", "part b"] });
		expect(split?.details).toEqual({
			todos: [
				{ id: 1, text: "step one", done: true },
				{ id: 3, text: "part a", done: false },
				{ id: 4, text: "part b", done: false },
			],
		});
		expect((await run("call-5", { action: "list" }))?.details).toEqual(split?.details);
		expect((await run("call-6", { action: "clear" }))?.details).toEqual({ todos: [] });
	});

	it("returns ephemeral session lists in tool result details", async () => {
		const { todoTool, ctx, setSessionFile } = setup();
		setSessionFile(undefined);
		const result = await todoTool?.execute?.(
			"call-1",
			{ action: "add", text: "temporary" },
			undefined,
			undefined,
			ctx,
		);
		expect(result?.details).toEqual({ todos: [{ id: 1, text: "temporary", done: false }] });
	});

	it("keeps tasks and reset protection when resuming with a cwd override", async () => {
		const originalCwd = join(dir, "original");
		const movedCwd = join(dir, "moved");
		const manager = SessionManager.create(originalCwd, join(dir, "sessions"), { id: "work" });
		const { todoTool, ctx, store, contextHandler, sessionStartHandler, setWidget } = setup();
		Object.assign(ctx, { cwd: originalCwd, sessionManager: manager });
		await todoTool?.execute?.("call-1", { action: "add", text: "first task" }, undefined, undefined, ctx);
		const sessionFile = manager.getSessionFile()!;
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(sessionFile, `${JSON.stringify(manager.getHeader())}\n`);
		const resumed = SessionManager.open(sessionFile, undefined, movedCwd);
		Object.assign(ctx, { cwd: resumed.getCwd(), sessionManager: resumed });
		sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
		expect(setWidget).toHaveBeenLastCalledWith("punch-todos", ["[ ] #1 first task", "last: Added #1: first task"]);
		const context = await contextHandler?.({ type: "context", messages: [] }, ctx);
		expect((context?.messages?.[0] as { content?: string }).content).toContain("[ ] #1 first task");
		await todoTool?.execute?.("call-2", { action: "add", text: "second task" }, undefined, undefined, ctx);
		expect(store.load("work", originalCwd).todos.map((todo) => todo.text)).toEqual(["first task", "second task"]);
		expect(store.load("work", movedCwd)).toEqual(emptyState());
		store.delete("work", originalCwd);
		await expect(
			todoTool?.execute?.("call-3", { action: "add", text: "late write" }, undefined, undefined, ctx),
		).rejects.toThrow("Session tasks were deleted");
	});

	it("keeps legacy session tasks and reset protection without a header cwd", async () => {
		const sessionFile = join(dir, "legacy.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 1, id: "legacy", timestamp: new Date().toISOString() })}\n`,
		);
		const manager = SessionManager.open(sessionFile, undefined, join(dir, "first-project"));
		const { todoTool, ctx, store, contextHandler, sessionStartHandler } = setup();
		Object.assign(ctx, { cwd: manager.getCwd(), sessionManager: manager });
		await todoTool?.execute?.("call-1", { action: "add", text: "legacy task" }, undefined, undefined, ctx);
		const resumed = SessionManager.open(sessionFile, undefined, join(dir, "second-project"));
		Object.assign(ctx, { cwd: resumed.getCwd(), sessionManager: resumed });
		sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
		const context = await contextHandler?.({ type: "context", messages: [] }, ctx);
		expect((context?.messages?.[0] as { content?: string }).content).toContain("[ ] #1 legacy task");
		expect(store.load("legacy", dirname(sessionFile)).todos[0]?.text).toBe("legacy task");
		store.delete("legacy", dirname(sessionFile));
		await expect(
			todoTool?.execute?.("call-2", { action: "add", text: "late write" }, undefined, undefined, ctx),
		).rejects.toThrow("Session tasks were deleted");
	});

	it("keeps ephemeral tasks in memory and clears them for the next session", async () => {
		const manager = SessionManager.inMemory(process.cwd(), { id: "ephemeral-one" });
		const { todoTool, ctx, store, contextHandler, setWidget } = setup(new TodoStore(join(dir, "todos.sqlite")));
		Object.assign(ctx, { sessionManager: manager });
		await todoTool?.execute?.("call-1", { action: "add", text: "temporary task" }, undefined, undefined, ctx);
		expect(store.load("ephemeral-one")).toEqual(emptyState());
		expect(setWidget).toHaveBeenLastCalledWith("punch-todos", [
			"[ ] #1 temporary task",
			"last: Added #1: temporary task",
		]);
		const context = await contextHandler?.({ type: "context", messages: [] }, ctx);
		expect((context?.messages?.[0] as { content?: string }).content).toContain("[ ] #1 temporary task");
		manager.newSession({ id: "ephemeral-two" });
		const result = await todoTool?.execute?.("call-2", { action: "list" }, undefined, undefined, ctx);
		expect(result?.content[0]).toEqual({ type: "text", text: "Plan is empty." });
		expect(await contextHandler?.({ type: "context", messages: [] }, ctx)).toBeUndefined();
	});

	it("updates the widget only when the plan changes", async () => {
		const { setWidget, todoTool, ctx } = setup();
		await todoTool?.execute?.("call-1", { action: "add", text: "step one" }, undefined, undefined, ctx);
		expect(setWidget).toHaveBeenCalledWith("punch-todos", expect.arrayContaining(["[ ] #1 step one"]));
		const callCount = setWidget.mock.calls.length;
		await todoTool?.execute?.("call-2", { action: "list" }, undefined, undefined, ctx);
		await todoTool?.execute?.("call-3", { action: "update", id: 1, text: "step one" }, undefined, undefined, ctx);
		expect(setWidget.mock.calls.length).toBe(callCount);
	});

	it("loads the active session on session start", async () => {
		const { sessionStartHandler, todoTool, ctx, setWidget, setSessionId, store } = setup();
		await todoTool?.execute?.("call-1", { action: "add", text: "step one" }, undefined, undefined, ctx);
		store.apply("session-two", { action: "add", text: "step two" });
		setSessionId("session-two");
		setWidget.mockClear();
		sessionStartHandler?.({ type: "session_start", reason: "startup" }, ctx);
		expect(setWidget).toHaveBeenCalledWith("punch-todos", ["[ ] #1 step two", "last: Added #1: step two"]);
	});
});
