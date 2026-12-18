const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TEST_SECRETS = new Set(["1x0000000000000000000000000000000AA", "2x0000000000000000000000000000000AA", "3x0000000000000000000000000000000AA"]);

export const TURNSTILE_ACTIONS = ["login", "register", "admin_login"] as const;
export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[number];
export type TurnstileResult = "valid" | "invalid" | "unavailable";

export interface TurnstileVerifier {
	readonly siteKey: string;
	verify(token: unknown, action: TurnstileAction, hostname: string, clientIp?: string): Promise<TurnstileResult>;
}

export function isTurnstileAction(value: unknown): value is TurnstileAction {
	return typeof value === "string" && (TURNSTILE_ACTIONS as readonly string[]).includes(value);
}

export class CloudflareTurnstile implements TurnstileVerifier {
	readonly siteKey: string;
	readonly #secretKey: string;
	readonly #fetch: typeof fetch;

	constructor(siteKey: string, secretKey: string, fetchImpl: typeof fetch = fetch) {
		this.siteKey = siteKey;
		this.#secretKey = secretKey;
		this.#fetch = fetchImpl;
	}

	async verify(token: unknown, action: TurnstileAction, hostname: string, clientIp?: string): Promise<TurnstileResult> {
		if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
			return "invalid";
		}

		const body = new URLSearchParams({ secret: this.#secretKey, response: token });

		if (clientIp) {
			body.set("remoteip", clientIp);
		}

		try {
			const response = await this.#fetch(SITEVERIFY, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body,
				signal: AbortSignal.timeout(5000),
			});

			if (!response.ok) {
				return "unavailable";
			}

			const result = (await response.json()) as { success?: unknown; hostname?: unknown; action?: unknown };

			if (result.success !== true) {
				return "invalid";
			}

			if (TEST_SECRETS.has(this.#secretKey)) {
				return "valid";
			}

			return result.hostname === hostname && result.action === action ? "valid" : "invalid";
		} catch (error) {
			console.warn(`Turnstile verification is unavailable: ${error instanceof Error ? error.message : String(error)}`);
			return "unavailable";
		}
	}
}

export function turnstilePage(siteKey: string, action: TurnstileAction, parentOrigin: string, theme: "light" | "dark" | "auto", nonce: string): string {
	const settings = JSON.stringify({ siteKey, action, parentOrigin, theme }).replaceAll("<", "\\u003c");
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Security check</title>
<style nonce="${nonce}">html,body{margin:0;padding:0;background:transparent;overflow:hidden}#widget{display:flex;justify-content:center;min-height:65px}</style>
</head>
<body>
<div id="widget"></div>
<script nonce="${nonce}">
const settings = ${settings};
let widget;
const post = (message) => window.parent.postMessage({ source: "rabbitmail-turnstile", ...message }, settings.parentOrigin);
window.rabbitmailTurnstileReady = () => {
  widget = window.turnstile.render("#widget", {
    sitekey: settings.siteKey,
    action: settings.action,
    theme: settings.theme,
    size: "flexible",
    callback: (token) => post({ token }),
    "expired-callback": () => post({ expired: true }),
    "error-callback": () => { post({ error: true }); return true; },
  });
};
window.addEventListener("message", (event) => {
  if (event.origin === settings.parentOrigin && event.data === "rabbitmail-turnstile-reset" && widget !== undefined) window.turnstile.reset(widget);
});
</script>
<script nonce="${nonce}" src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=rabbitmailTurnstileReady" async defer></script>
</body>
</html>`;
}
