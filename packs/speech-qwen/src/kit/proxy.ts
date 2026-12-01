type Env = Readonly<Record<string, string | undefined>>;

function bypassesProxy(host: string, noProxy: string | undefined): boolean {
	if (host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.")) return true;
	for (const raw of (noProxy ?? "").split(",")) {
		const entry = raw
			.trim()
			.toLowerCase()
			.replace(/^\*?\./, "");
		if (entry === "*") return true;
		if (entry !== "" && (host === entry || host.endsWith(`.${entry}`))) return true;
	}
	return false;
}

export function proxyFor(url: string, env: Env): string | undefined {
	const target = new URL(url);
	if (bypassesProxy(target.hostname.toLowerCase(), env.NO_PROXY || env.no_proxy)) return undefined;
	const secure = target.protocol === "https:" || target.protocol === "wss:";
	const scheme = secure ? env.HTTPS_PROXY || env.https_proxy : env.HTTP_PROXY || env.http_proxy;
	return scheme || env.ALL_PROXY || env.all_proxy || undefined;
}
