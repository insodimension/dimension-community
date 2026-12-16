import { siteHost } from "./connection.js";

const SIGN_IN_SEGMENT = /^(?:login|log-in|signin|sign-in|sign_in|authorize|oauth2?|sso|auth|authenticate|account-login)$/i;
const RETURN_PARAMS = ["redirect_uri", "redirect_url", "redirect", "redirectUrl", "return_to", "returnTo", "return_url", "returnUrl", "continue", "next", "service", "callback", "callbackUrl", "goto", "dest", "destination"];

export interface SignInWall {
	readonly site: string;
}

export function signInWallOf(url: string): SignInWall | null {
	let page: URL;
	try {
		page = new URL(url);
	} catch {
		return null;
	}
	const pageSite = siteHost(url);
	if (pageSite === null) return null;
	if (!page.pathname.split("/").some((segment) => SIGN_IN_SEGMENT.test(segment))) return null;
	for (const name of RETURN_PARAMS) {
		const target = page.searchParams.get(name);
		const returnSite = target === null ? null : siteHost(target);
		if (returnSite !== null) return { site: returnSite };
	}
	return { site: pageSite };
}
