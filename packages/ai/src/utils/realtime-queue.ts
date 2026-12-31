import type { RealtimeCloseReason, RealtimeEvent, Usage } from "../types.ts";

/** Zeroed `Usage` object used when a realtime turn completes without provider usage metadata. */
export function emptyRealtimeUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Single-consumer async event queue for `RealtimeSession` implementations.
 * Guarantees that `closed` is emitted at most once, always last, with nothing after it.
 */
export class RealtimeEventQueue implements AsyncIterable<RealtimeEvent> {
	private readonly items: RealtimeEvent[] = [];
	private readonly waiters: Array<(result: IteratorResult<RealtimeEvent>) => void> = [];
	private closed = false;
	private readonly onReturn: () => void;

	constructor(onReturn: () => void) {
		this.onReturn = onReturn;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	push(event: Exclude<RealtimeEvent, { type: "closed" }>): void {
		if (this.closed) return;
		this.enqueue(event);
	}

	close(reason: RealtimeCloseReason, message?: string): void {
		if (this.closed) return;
		this.closed = true;
		this.enqueue({ type: "closed", reason, ...(message ? { message } : {}) });
		while (this.waiters.length > 0) {
			const waiter = this.waiters.shift()!;
			waiter({ value: undefined, done: true });
		}
	}

	private enqueue(event: RealtimeEvent): void {
		const waiter = this.waiters.shift();
		if (waiter) {
			waiter({ value: event, done: false });
			return;
		}
		this.items.push(event);
	}

	[Symbol.asyncIterator](): AsyncIterator<RealtimeEvent> {
		let returned = false;
		return {
			next: (): Promise<IteratorResult<RealtimeEvent>> => {
				if (returned) {
					return Promise.resolve({ value: undefined, done: true });
				}
				if (this.items.length > 0) {
					return Promise.resolve({ value: this.items.shift()!, done: false });
				}
				if (this.closed) {
					return Promise.resolve({ value: undefined, done: true });
				}
				return new Promise((resolve) => {
					this.waiters.push(resolve);
				});
			},
			return: (): Promise<IteratorResult<RealtimeEvent>> => {
				returned = true;
				this.onReturn();
				return Promise.resolve({ value: undefined, done: true });
			},
		};
	}
}
