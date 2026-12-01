import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpeechReadiness } from "@dimension/sdk/provider";
import { QwenError } from "./failure";
import { isRecord } from "./kit/guards";

export const QWEN_PROVIDER_ID = "qwen";
const QWEN_PACK = "speech-qwen";
const QWEN_KEY_ENVIRONMENT_VARIABLE = "DASHSCOPE_API_KEY";

export type QwenRegion = "ap-southeast-1" | "cn-beijing";
export const DEFAULT_QWEN_REGION: QwenRegion = "ap-southeast-1";
const QWEN_REGIONS: Readonly<Record<string, QwenRegion>> = {
	"ap-southeast-1": "ap-southeast-1",
	"cn-beijing": "cn-beijing",
};

const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;

export interface QwenAccount {
	readonly key: string;
	readonly workspaceId: string;
	readonly region: QwenRegion;
}

export type AccountRead =
	| { readonly ok: true; readonly account: QwenAccount }
	| { readonly ok: false; readonly missing: "key" | "workspace" };

function trimmed(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function parseAccount(stored: unknown): AccountRead {
	if (!isRecord(stored)) return { ok: false, missing: "key" };
	const key = trimmed(stored.access);
	if (key === "") return { ok: false, missing: "key" };
	const workspaceId = trimmed(stored.workspaceId);
	if (!WORKSPACE_ID.test(workspaceId)) return { ok: false, missing: "workspace" };
	const region = trimmed(stored.region);
	return {
		ok: true,
		account: {
			key,
			workspaceId,
			region: Object.hasOwn(QWEN_REGIONS, region) ? QWEN_REGIONS[region]! : DEFAULT_QWEN_REGION,
		},
	};
}

export async function readStoredAccount(userHome: string): Promise<AccountRead> {
	try {
		const text = await readFile(join(userHome, ".config", "dimension-speech", `${QWEN_PROVIDER_ID}.json`), "utf8");
		return parseAccount(JSON.parse(text));
	} catch {
		return { ok: false, missing: "key" };
	}
}

export function workspaceHost(account: QwenAccount): string {
	return `${account.workspaceId}.${account.region}.maas.aliyuncs.com`;
}

const NEEDS_KEY = `Connect a Model Studio API key on the ${QWEN_PACK} pack.`;
const BAD_WORKSPACE = `The Model Studio workspace ID on the ${QWEN_PACK} pack is missing or is not a workspace ID (it looks like llm-...). Connect the pack again with the ID from Model Studio, Settings, Workspace.`;

export class ConnectedQwenAccount {
	readonly #read: () => Promise<AccountRead>;

	constructor(read: () => Promise<AccountRead>) {
		this.#read = read;
	}

	async readiness(env: Readonly<Record<string, string | undefined>>): Promise<SpeechReadiness> {
		const read = await this.#read();
		if (read.ok) return { ready: true };
		if (read.missing === "workspace") return { ready: false, reason: "needs-key", detail: BAD_WORKSPACE };
		const detail = env[QWEN_KEY_ENVIRONMENT_VARIABLE]?.trim()
			? `A key was found in the environment (${QWEN_KEY_ENVIRONMENT_VARIABLE}) but is not used until you connect one on the ${QWEN_PACK} pack. Nothing is sent to Alibaba Cloud before then.`
			: NEEDS_KEY;
		return { ready: false, reason: "needs-key", detail };
	}

	async require(): Promise<QwenAccount> {
		const read = await this.#read();
		if (read.ok) return read.account;
		throw read.missing === "workspace"
			? new QwenError("refused", { detail: BAD_WORKSPACE })
			: new QwenError("no-key", { detail: NEEDS_KEY });
	}
}
