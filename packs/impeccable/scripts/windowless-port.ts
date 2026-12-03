interface WindowlessPatch {
	readonly file: string;
	readonly before: string;
	readonly after: string;
}

export const WINDOWLESS_PATCHES: readonly WindowlessPatch[] = [
	{
		file: "scripts/context-signals.mjs",
		before: "stdio: ['ignore', 'pipe', 'ignore'],",
		after: "stdio: ['ignore', 'pipe', 'ignore'],\n        windowsHide: true,",
	},
	{
		file: "scripts/lib/is-generated.mjs",
		before: "stdio: 'ignore',",
		after: "stdio: 'ignore',\n      windowsHide: true,",
	},
	{
		file: "scripts/live-copy-edit-agent.mjs",
		before: "{ cwd, encoding: 'utf-8' });",
		after: "{ cwd, encoding: 'utf-8', windowsHide: true });",
	},
	{
		file: "scripts/live-copy-edit-agent.mjs",
		before: "    shell: true,\n    timeout: 30_000,",
		after: "    shell: true,\n    timeout: 30_000,\n    windowsHide: true,",
	},
	{
		file: "scripts/live-copy-edit-agent.mjs",
		before: "stdio: ['pipe', 'pipe', 'pipe'],",
		after: "stdio: ['pipe', 'pipe', 'pipe'],\n      windowsHide: true,",
	},
	{
		file: "scripts/live-copy-edit-agent.mjs",
		before: "{ stdio: 'ignore' }",
		after: "{ stdio: 'ignore', windowsHide: true }",
	},
	{
		file: "scripts/live-copy-edit-agent.mjs",
		before: "timeout: 10000,\n      env: process.env,",
		after: "timeout: 10000,\n      env: process.env,\n      windowsHide: true,",
	},
	{
		file: "scripts/live-poll.mjs",
		before: "timeout: 30_000 },",
		after: "timeout: 30_000, windowsHide: true },",
	},
	{
		file: "scripts/live-server.mjs",
		before: "execFileSync(process.execPath, [injectPath, '--remove'], {\n        encoding: 'utf-8',\n        cwd: process.cwd(),",
		after:
			"execFileSync(process.execPath, [injectPath, '--remove'], {\n        encoding: 'utf-8',\n        cwd: process.cwd(),\n        windowsHide: true,",
	},
	{
		file: "scripts/live-server.mjs",
		before: "detached: true,\n    stdio: 'ignore',",
		after: "detached: process.platform !== 'win32',\n    windowsHide: true,\n    stdio: 'ignore',",
	},
	{
		file: "scripts/live.mjs",
		before: "timeout: 15_000 });",
		after: "timeout: 15_000, windowsHide: true });",
	},
];

export function portWindowless(file: string, text: string): string {
	let ported = text;
	for (const patch of WINDOWLESS_PATCHES) {
		if (patch.file !== file || ported.includes(patch.after)) continue;
		if (!ported.includes(patch.before)) {
			throw new Error(
				`impeccable: the windowless patch for ${file} no longer applies (${patch.before}); read the upstream change and update scripts/windowless-port.ts`,
			);
		}
		ported = ported.replace(patch.before, () => patch.after);
	}
	return ported;
}
