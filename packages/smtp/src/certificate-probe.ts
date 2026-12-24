import SMTPConnection from "nodemailer/lib/smtp-connection";
import type { TLSSocket } from "node:tls";
import { resolveAllowedMailHost, type ResolvedMailHost } from "./mail-host.ts";

export const MIN_CERTIFICATE_VALIDITY_MS = 14 * 24 * 60 * 60 * 1000;

export interface MxCertificateProbeOptions {
	heloName: string;
	port?: number;
	allowPrivateHosts?: boolean;
	timeoutMs?: number;
	minimumValidityMs?: number;
	trustedCertificates?: string[];
	resolveHost?: (host: string) => Promise<ResolvedMailHost>;
	now?: () => Date;
}

export type MxCertificateResult = { valid: true; expiresAt: Date } | { valid: false; reason: string };

function reasonOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message
		.replace(/[^\x20-\x7e]+/gu, " ")
		.trim()
		.replace(/\.+$/u, "")
		.slice(0, 200);
}

export async function probeMxCertificate(host: string, options: MxCertificateProbeOptions): Promise<MxCertificateResult> {
	let resolved: ResolvedMailHost;

	try {
		resolved = await (options.resolveHost?.(host) ?? resolveAllowedMailHost(host, options.allowPrivateHosts ?? false));
	} catch (error) {
		return { valid: false, reason: `${host} could not be resolved: ${reasonOf(error)}` };
	}

	const timeout = options.timeoutMs ?? 10_000;
	const connection = new SMTPConnection({
		host: resolved.address,
		port: options.port ?? 25,
		name: options.heloName,
		secure: false,
		requireTLS: true,
		connectionTimeout: timeout,
		greetingTimeout: timeout,
		socketTimeout: timeout,
		logger: false,
		debug: false,
		tls: {
			...(resolved.servername && { servername: resolved.servername }),
			rejectUnauthorized: true,
			...(options.trustedCertificates && { ca: options.trustedCertificates }),
		},
	});

	return new Promise<MxCertificateResult>((resolve) => {
		let settled = false;
		const finish = (result: MxCertificateResult) => {
			if (settled) {
				return;
			}

			settled = true;

			if (result.valid) {
				connection.quit();
			} else {
				connection.close();
			}

			resolve(result);
		};
		connection.once("error", (error: unknown) => finish({ valid: false, reason: `${host}: ${reasonOf(error)}` }));
		connection.connect((error?: Error | null) => {
			if (error) {
				finish({ valid: false, reason: `${host}: ${reasonOf(error)}` });
				return;
			}

			const socket = (connection as unknown as { _socket?: TLSSocket })._socket;

			if (!connection.secure || !socket || !socket.authorized) {
				finish({ valid: false, reason: `${host} does not offer STARTTLS with a trusted certificate` });
				return;
			}

			const expiresAt = new Date(socket.getPeerCertificate().valid_to);
			const now = options.now?.() ?? new Date();

			if (!(expiresAt.valueOf() - now.valueOf() >= (options.minimumValidityMs ?? MIN_CERTIFICATE_VALIDITY_MS))) {
				finish({ valid: false, reason: `The certificate of ${host} expires on ${expiresAt.toISOString().slice(0, 10)}` });
				return;
			}

			finish({ valid: true, expiresAt });
		});
	});
}
