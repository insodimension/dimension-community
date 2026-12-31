import type { EngineDriver, EngineOptions, EngineSeat, EngineState, UnsavedInput, WaitCondition } from "../src/engines/types";

export interface HeldWait {
	seat: string;
	condition: WaitCondition;
	finish(held: boolean): void;
}

export class StandInDriver implements EngineDriver {
	readonly app = null;
	readonly options: EngineOptions;
	readonly calls: string[] = [];
	readonly waits: HeldWait[] = [];
	unsent: UnsavedInput[] = [];
	leavingHeldBy: Promise<void> | undefined;
	loading: ((stopLoading: AbortSignal | undefined) => Promise<void>) | undefined;
	closed = false;
	readonly #seats = new Map<string, EngineSeat>();

	constructor(options: EngineOptions) {
		this.options = options;
	}

	seat(key: string): EngineSeat {
		let seat = this.#seats.get(key);
		if (seat === undefined) this.#seats.set(key, (seat = this.#make(key)));
		return seat;
	}

	#make(key: string): EngineSeat {
		const said = (what: string): void => void this.calls.push(`${key}:${what}`);
		let url = "about:blank";
		const state = async (): Promise<EngineState> => ({
			url, title: key, documentId: `${key}:${url}`, viewport: this.options.viewport, tabs: [{ id: `tab-${key}`, title: key, url, active: true, loading: false, favicon: null }],
			activeTabId: `tab-${key}`, loading: false, canGoBack: false, canGoForward: false, dialogs: [],
		});
		const page: Partial<EngineSeat> = {
			key,
			state,
			activeTabId: () => `tab-${key}`,
			logs: () => [],
			unsaved: async () => this.unsent,
			snapshot: async () => {
				said("snapshot");
				return `page of ${key}`;
			},
			perform: async (action, _password, guard) => {
				said(action.kind);
				if (action.kind === "navigate") await this.loading?.(guard?.stopLoading);
				if (action.kind === "navigate" && action.url !== undefined) url = action.url;
				return {};
			},
			resize: async () => said("resize"),
			waitFor: (condition) => {
				said("wait");
				const { promise, resolve } = Promise.withResolvers<boolean>();
				this.waits.push({ seat: key, condition, finish: resolve });
				return promise;
			},
		};
		return new Proxy(page as EngineSeat, {
			get: (target, name) => {
				if (name in target) return target[name as keyof EngineSeat];
				if (name === "then") return undefined;
				throw new Error(`the stand-in page has no ${String(name)}`);
			},
		});
	}

	ownerOf(): string | undefined {
		return undefined;
	}
	async dropSeat(key: string): Promise<void> {
		await this.leavingHeldBy;
		this.calls.push(`${key}:left`);
		this.#seats.delete(key);
	}
	moveSeat(from: string, to: string): void {
		const seat = this.#seats.get(from);
		if (seat === undefined) return;
		this.#seats.delete(from);
		this.#seats.set(to, seat);
	}
	cdpEndpoint(): string {
		return "ws://stand-in.invalid/";
	}
	async close(): Promise<void> {
		this.calls.push("browser:closed");
		this.closed = true;
		this.options.onClosed();
	}
	async kill(): Promise<void> {
		await this.close();
	}
}
