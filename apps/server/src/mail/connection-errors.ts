export type MailProtocol = "IMAP" | "SMTP";

interface ConnectionFailure {
	authenticationFailed?: boolean;
	code?: string;
	message?: string;
	response?: unknown;
	responseText?: string;
}

const APP_PASSWORD = /application-specific password|app password|InvalidSecondFactor/iu;
const UNREACHABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "CONNECT_TIMEOUT", "GREETING_TIMEOUT", "ECONNECTION"]);
const MAX_REPLY_LENGTH = 200;

function serverReply(failure: ConnectionFailure): string {
	const reply = failure.responseText ?? (typeof failure.response === "string" ? failure.response : "");
	return reply
		.replace(/^\[[A-Z-]+\]\s*/u, "")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, MAX_REPLY_LENGTH);
}

export function describeMailConnectionError(error: unknown, protocol: MailProtocol): string | null {
	if (typeof error !== "object" || error === null) {
		return null;
	}

	const failure = error as ConnectionFailure;
	const reply = serverReply(failure);
	const code = failure.code ?? "";
	const text = `${code} ${failure.message ?? ""} ${reply}`;

	if (APP_PASSWORD.test(reply)) {
		return `The ${protocol} server asks for an app password. Create one in the security settings of that mail account and use it instead of your normal password.`;
	}

	if (failure.authenticationFailed || code === "EAUTH") {
		return `The ${protocol} server refused the username or password. Gmail, Outlook and other accounts with two-step verification need an app password.`;
	}

	if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EDNS") {
		return `The ${protocol} server name could not be found`;
	}

	if (UNREACHABLE.has(code)) {
		return `The ${protocol} server could not be reached on that port`;
	}

	if (/certificate|self.signed|altnames|CERT_/iu.test(text)) {
		return `The ${protocol} server's TLS certificate is not valid for that name`;
	}

	if (failure.message === "Command failed") {
		return reply ? `The ${protocol} server answered: ${reply}` : `The ${protocol} server refused a command`;
	}

	return null;
}

export function mailConnectionMessage(error: unknown, protocol: MailProtocol, fallback: string): string {
	const described = describeMailConnectionError(error, protocol);

	if (described) {
		return described;
	}

	return error instanceof Error && error.message ? error.message.slice(0, 300) : fallback;
}
