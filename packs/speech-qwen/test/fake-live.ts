import type { ServerWebSocket } from "bun";
import { isRecord } from "../src/kit/guards";
import { PROVIDER_TEXT, TEST_KEY, Watch } from "./support";

export const LIVE_ROUTE = "/api-ws/v1/live";

export interface Upgrade {
	readonly path: string;
	readonly search: string;
	readonly headers: Headers;
}

export interface FakeLive {
	readonly origin: string;
	readonly upgrades: Upgrade[];
	readonly received: Record<string, unknown>[];
	readonly closes: { readonly code: number; readonly reason: string }[];
	refuse(status: number): void;
	answerUpdate(reply: object | null): void;
	hangUpOnUpdate(code: number, reason: string): void;
	answerClose(reply: object | null): void;
	send(frame: object | string): void;
	hangUp(code: number, reason: string): void;
	framesOfType(type: string): Record<string, unknown>[];
	until(predicate: () => boolean, what: string): Promise<void>;
	stop(): void;
}

const UPDATED = {
	type: "session.updated",
	event_id: "evt_updated",
	session: { id: "sess_test", model: "m", delegation: { type: "client" } },
};

export function startFakeLive(): FakeLive {
	const watch = new Watch();
	const upgrades: Upgrade[] = [];
	const received: Record<string, unknown>[] = [];
	const closes: { code: number; reason: string }[] = [];
	let refusal: number | undefined;
	let updateReply: object | null = UPDATED;
	let updateHangUp: { code: number; reason: string } | undefined;
	let closeReply: object | null = null;
	let client: ServerWebSocket<unknown> | undefined;

	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request, srv) {
			const url = new URL(request.url);
			if (url.pathname !== LIVE_ROUTE) return new Response("not found", { status: 404 });
			if (refusal !== undefined) return new Response(PROVIDER_TEXT, { status: refusal });
			if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
				return new Response("expected an upgrade", { status: 426 });
			upgrades.push({ path: url.pathname, search: url.search, headers: request.headers });
			if (request.headers.get("authorization") !== `Bearer ${TEST_KEY}`)
				return new Response("unauthorized", { status: 401 });
			if (srv.upgrade(request)) return undefined;
			return new Response("upgrade failed", { status: 500 });
		},
		websocket: {
			open(ws) {
				client = ws;
			},
			message(ws, message) {
				const frame: unknown = JSON.parse(String(message));
				if (!isRecord(frame)) throw new Error("the client sent a frame that is not a JSON object");
				received.push(frame);
				watch.notify();
				if (frame.type === "session.update") {
					if (updateHangUp !== undefined) ws.close(updateHangUp.code, updateHangUp.reason);
					else if (updateReply !== null) ws.send(JSON.stringify(updateReply));
				}
				if (frame.type === "session.close" && closeReply !== null) ws.send(JSON.stringify(closeReply));
			},
			close(_ws, code, reason) {
				closes.push({ code, reason });
				watch.notify();
			},
		},
	});

	return {
		origin: `http://127.0.0.1:${server.port}`,
		upgrades,
		received,
		closes,
		refuse: status => {
			refusal = status;
		},
		answerUpdate: reply => {
			updateReply = reply;
		},
		hangUpOnUpdate: (code, reason) => {
			updateHangUp = { code, reason };
		},
		answerClose: reply => {
			closeReply = reply;
		},
		send: frame => client?.send(typeof frame === "string" ? frame : JSON.stringify(frame)),
		hangUp: (code, reason) => client?.close(code, reason),
		framesOfType: type => received.filter(frame => frame.type === type),
		until: (predicate, what) => watch.until(predicate, what),
		stop: () => void server.stop(true),
	};
}
