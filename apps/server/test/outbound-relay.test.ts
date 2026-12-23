import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL, TCPSocketListener } from "bun";
import { join } from "node:path";
import {
	setMailLogSink,
	SmtpRelayError,
	SmtpRelayTransport,
	startSmtpListener,
	type MailSubmission,
	type OutboundRecipientResult,
	type OutboundTransport,
	type SmtpRelaySecurity,
	type SubmissionIdentity,
	type SubmissionResult,
} from "@rabbitmail/smtp";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { RelayRepository } from "../src/database/relay-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import { OutboundRelay, parseRelayInput, RelaySettingsError, type RelayInput } from "../src/services/outbound-relay.ts";
import type { InboundDeliveryResult, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

setMailLogSink(null);

const USERNAME = "relay-user";
const API_KEY = "relay-key-0123456789";
const message = new TextEncoder().encode("From: Info <info@example.com>\r\nTo: friend@remote.example\r\nSubject: Relay\r\n\r\nSent through the relay\r\n");

class NoInbound implements InboundMailDelivery {
	async acceptsRecipient(): Promise<boolean> {
		return false;
	}

	async deliver(): Promise<InboundDeliveryResult> {
		throw new Error("Inbound mail is not expected");
	}
}

class Submission implements MailSubmission {
	submitted: string[][] = [];

	async authenticate(username: string, password: string): Promise<SubmissionIdentity | null> {
		return username === USERNAME && password === API_KEY ? { email: "info@example.com" } : null;
	}

	async submit(_identity: SubmissionIdentity, recipients: string[]): Promise<SubmissionResult> {
		this.submitted.push(recipients);
		return { accepted: true, id: "submitted" };
	}
}

interface Relayed {
	user: string;
	sender: string;
	recipients: string[];
	raw: string;
}

interface RelaySession {
	buffer: string;
	user: string | null;
	sender: string;
	recipients: string[];
	data: string | null;
	login: string | null;
}

function newSession(): RelaySession {
	return { buffer: "", user: null, sender: "", recipients: [], data: null, login: null };
}

class FakeRelay {
	readonly submitted: Relayed[] = [];
	refuse: "permanent" | "temporary" | null = null;
	readonly #server: TCPSocketListener<RelaySession>;

	constructor(tls: { cert: string; key: string }) {
		const relay = this;
		this.#server = Bun.listen<RelaySession>({
			hostname: "127.0.0.1",
			port: 0,
			tls,
			data: newSession(),
			socket: {
				open(socket) {
					socket.data = newSession();
					socket.write("220 relay.test ESMTP\r\n");
				},
				data(socket, chunk) {
					const state = socket.data;
					state.buffer += chunk.toString("latin1");

					while (true) {
						if (state.data !== null) {
							const end = state.buffer.indexOf("\r\n.\r\n");

							if (end < 0) {
								return;
							}

							const raw = state.data + state.buffer.slice(0, end + 2);
							state.buffer = state.buffer.slice(end + 5);
							state.data = null;

							if (relay.refuse === "permanent") {
								socket.write("554 5.7.1 The example.com domain is not verified\r\n");
							} else if (relay.refuse === "temporary") {
								socket.write("451 4.3.0 Try again later\r\n");
							} else {
								relay.submitted.push({ user: state.user ?? "", sender: state.sender, recipients: state.recipients, raw });
								socket.write("250 2.0.0 Queued\r\n");
							}

							state.sender = "";
							state.recipients = [];
							continue;
						}

						const newline = state.buffer.indexOf("\r\n");

						if (newline < 0) {
							return;
						}

						const line = state.buffer.slice(0, newline);
						state.buffer = state.buffer.slice(newline + 2);
						socket.write(relay.#reply(state, line));
					}
				},
			},
		});
	}

	#signIn(state: { user: string | null }, user: string, password: string): string {
		if (user !== USERNAME || password !== API_KEY) {
			return "535 5.7.8 Authentication credentials invalid\r\n";
		}

		state.user = user;
		return "235 2.7.0 Authentication successful\r\n";
	}

	#reply(state: RelaySession, line: string): string {
		if (state.login !== null) {
			if (state.login === "") {
				state.login = Buffer.from(line, "base64").toString();
				return "334 UGFzc3dvcmQ6\r\n";
			}

			const user = state.login;
			state.login = null;
			return this.#signIn(state, user, Buffer.from(line, "base64").toString());
		}

		const upper = line.toUpperCase();

		if (upper.startsWith("EHLO")) {
			return "250-relay.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n";
		}

		if (upper.startsWith("AUTH PLAIN ")) {
			const [, user = "", password = ""] = Buffer.from(line.slice(11), "base64").toString().split("\0");
			return this.#signIn(state, user, password);
		}

		if (upper === "AUTH LOGIN") {
			state.login = "";
			return "334 VXNlcm5hbWU6\r\n";
		}

		if (upper.startsWith("MAIL FROM:")) {
			if (!state.user) {
				return "530 5.7.0 Authentication required\r\n";
			}

			state.sender = line.slice(10).replace(/^<|>.*$/gu, "");
			return "250 2.1.0 OK\r\n";
		}

		if (upper.startsWith("RCPT TO:")) {
			const recipient = line.slice(8).replace(/^<|>.*$/gu, "");

			if (recipient === "unknown@remote.example") {
				return "550 5.1.1 No such user\r\n";
			}

			state.recipients.push(recipient);
			return "250 2.1.5 OK\r\n";
		}

		if (upper === "DATA") {
			state.data = "";
			return "354 End data with <CR><LF>.<CR><LF>\r\n";
		}

		if (upper === "QUIT") {
			return "221 2.0.0 Bye\r\n";
		}

		return "250 2.0.0 OK\r\n";
	}

	get port(): number {
		return this.#server.port;
	}

	stop(): void {
		this.#server.stop(true);
	}
}

class RecordingTransport implements OutboundTransport {
	senders: string[] = [];

	async deliver(envelopeFrom: string, _domain: string, recipients: string[]): Promise<OutboundRecipientResult[]> {
		this.senders.push(envelopeFrom);
		return recipients.map((recipient) => ({ recipient, status: "delivered", detail: "Accepted directly" }));
	}
}

async function tlsMaterial() {
	return {
		cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
		key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
	};
}

async function startRelay() {
	const tls = await tlsMaterial();
	const fake = new FakeRelay(tls);
	return { provider: fake, listener: { port: fake.port, stop: () => fake.stop() }, certificate: tls.cert };
}

function relayTransport(port: number, certificate: string, options: { security?: SmtpRelaySecurity; password?: string; trusted?: boolean } = {}) {
	return new SmtpRelayTransport({
		host: "mail.example.test",
		port,
		security: options.security ?? "tls",
		username: USERNAME,
		password: options.password ?? API_KEY,
		heloName: "home.example.com",
		connectionTimeoutMs: 3000,
		socketTimeoutMs: 3000,
		...(options.trusted !== false && { trustedCertificates: [certificate] }),
		resolveHost: async (host) => ({ address: "127.0.0.1", servername: host }),
	});
}

function relayInput(port: number, overrides: Partial<RelayInput> = {}): RelayInput {
	return {
		enabled: true,
		host: "mail.example.test",
		port,
		security: "tls",
		username: USERNAME,
		password: API_KEY,
		relayForwarded: false,
		...overrides,
	};
}

describe("SMTP relay transport", () => {
	const stops: Array<() => void> = [];

	afterEach(() => {
		for (const stop of stops.splice(0)) {
			stop();
		}
	});

	test("signs in over implicit TLS and relays the message unchanged", async () => {
		const relay = await startRelay();
		stops.push(() => relay.listener.stop());

		const results = await relayTransport(relay.listener.port, relay.certificate).deliver(
			"info@example.com",
			"remote.example",
			["friend@remote.example", "unknown@remote.example"],
			message,
		);

		expect(results).toEqual([
			{ recipient: "friend@remote.example", status: "delivered", detail: "Accepted by mail.example.test" },
			{ recipient: "unknown@remote.example", status: "failed", detail: "550 5.1.1 No such user" },
		]);
		expect(relay.provider.submitted).toEqual([
			{ user: USERNAME, sender: "info@example.com", recipients: ["friend@remote.example"], raw: new TextDecoder().decode(message) },
		]);
	});

	test("signs in after STARTTLS", async () => {
		const tls = await tlsMaterial();
		const submission = new Submission();
		const listener = startSmtpListener(new LocalInbound(new NoInbound()), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.test",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			tls: () => tls,
			submission,
		});
		stops.push(() => listener.stop(true));

		const transport = relayTransport(listener.port, tls.cert, { security: "starttls" });

		expect(await transport.verify()).toBe("Signed in to mail.example.test over TLS");
		expect((await transport.deliver("info@example.com", "remote.example", ["friend@remote.example"], message))[0]?.status).toBe("delivered");
		expect(submission.submitted).toEqual([["friend@remote.example"]]);
	});

	test("keeps mail queued when the relay refuses the API key or its certificate is not trusted", async () => {
		const relay = await startRelay();
		stops.push(() => relay.listener.stop());

		const wrongKey = relayTransport(relay.listener.port, relay.certificate, { password: "wrong-key" });
		const untrusted = relayTransport(relay.listener.port, relay.certificate, { trusted: false });
		const refused = await wrongKey.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);
		const unverified = await untrusted.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);

		expect(refused[0]?.status).toBe("retry");
		expect(refused[0]?.detail).toContain("mail.example.test refused the user name or password");
		expect(unverified[0]?.status).toBe("retry");
		expect(relay.provider.submitted).toHaveLength(0);
		expect(wrongKey.verify()).rejects.toBeInstanceOf(SmtpRelayError);
	});

	test("bounces a message the relay refuses permanently and retries a temporary refusal", async () => {
		const relay = await startRelay();
		stops.push(() => relay.listener.stop());
		const transport = relayTransport(relay.listener.port, relay.certificate);

		relay.provider.refuse = "permanent";
		const permanent = await transport.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);
		relay.provider.refuse = "temporary";
		const temporary = await transport.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);

		expect(permanent[0]?.status).toBe("failed");
		expect(permanent[0]?.detail).toContain("not verified");
		expect(temporary[0]?.status).toBe("retry");
	});

	test("refuses private relay hosts unless they are allowed", async () => {
		const transport = new SmtpRelayTransport({
			host: "127.0.0.1",
			port: 465,
			security: "tls",
			username: USERNAME,
			password: API_KEY,
			heloName: "home.example.com",
		});

		const results = await transport.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);

		expect(results[0]).toEqual({ recipient: "friend@remote.example", status: "retry", detail: "127.0.0.1 is not a public mail server" });
	});
});

describe("outbound relay settings and routing", () => {
	let database: SQL;
	let cipher: SecretCipher;
	let direct: RecordingTransport;
	let relay: Awaited<ReturnType<typeof startRelay>>;
	let outbound: OutboundRelay;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	const origin = "https://admin.example.com";

	const call = (method: string, path: string, body?: unknown) =>
		app.handle(
			new Request(`http://localhost/api/v1/admin/${path}`, {
				method,
				headers: {
					Origin: origin,
					Cookie: cookie,
					...(body !== undefined && { "Content-Type": "application/json" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		direct = new RecordingTransport();
		relay = await startRelay();
		outbound = new OutboundRelay(new RelayRepository(database, cipher), direct, {
			heloName: "home.example.com",
			allowPrivateHosts: true,
			connectionTimeoutMs: 3000,
			socketTimeoutMs: 3000,
			trustedCertificates: [relay.certificate],
			resolveHost: async (host) => ({ address: "127.0.0.1", servername: host }),
		});
		await outbound.start();
		const administrators = new AdministratorRepository(database);
		const sessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		cookie = `rabbitmail_admin_session=${(await sessions.create(bootstrap!.administrator.id)).token}`;
		app = createServerApp(
			{ allowedOrigins: [origin], smtpHostname: "mail.example.com", smtpOutboundEnabled: true },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions: sessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, cipher),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
				outboundRelay: outbound,
			},
		);
	});

	afterEach(async () => {
		relay.listener.stop();
		await database.close({ timeout: 0 });
	});

	test("sends mailbox mail through the relay and keeps forwarded mail and bounces off it", async () => {
		await outbound.update(relayInput(relay.listener.port));

		await outbound.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);
		await outbound.deliver("SRS0=abcd=xy=sender.example=alice@example.com", "remote.example", ["friend@remote.example"], message);
		await outbound.deliver("", "remote.example", ["friend@remote.example"], message);

		expect(relay.provider.submitted.map((entry) => entry.sender)).toEqual(["info@example.com"]);
		expect(direct.senders).toEqual(["SRS0=abcd=xy=sender.example=alice@example.com", ""]);
	});

	test("sends forwarded mail and bounces through the relay when asked, and nothing once it is off", async () => {
		await outbound.update(relayInput(relay.listener.port, { relayForwarded: true }));
		await outbound.deliver("SRS0=abcd=xy=sender.example=alice@example.com", "remote.example", ["friend@remote.example"], message);
		await outbound.deliver("", "remote.example", ["friend@remote.example"], message);

		await outbound.update(relayInput(relay.listener.port, { enabled: false, password: "" }));
		await outbound.deliver("info@example.com", "remote.example", ["friend@remote.example"], message);

		expect(relay.provider.submitted.map((entry) => entry.sender)).toEqual(["SRS0=abcd=xy=sender.example=alice@example.com", ""]);
		expect(direct.senders).toEqual(["info@example.com"]);
		expect(outbound.active).toBe(false);
	});

	test("stores the API key encrypted and only reuses it for the same host and user name", async () => {
		await outbound.update(relayInput(relay.listener.port));
		const [row] = await database<Array<{ settings_json: string }>>`SELECT settings_json FROM rabbitmail_server_settings WHERE id = 'outbound-relay'`;

		expect(row!.settings_json).not.toContain(API_KEY);
		expect((await new RelayRepository(database, cipher).settings()).password).toBe(API_KEY);
		expect((await outbound.update(relayInput(relay.listener.port, { password: "", port: relay.listener.port }))).hasPassword).toBe(true);
		expect(outbound.update(relayInput(relay.listener.port, { host: "smtp.other.example", password: "" }))).rejects.toBeInstanceOf(RelaySettingsError);
		expect(outbound.update(relayInput(relay.listener.port, { username: "someone-else", password: "" }))).rejects.toBeInstanceOf(RelaySettingsError);
		expect((await outbound.update(relayInput(relay.listener.port, { username: "", password: "" }))).hasPassword).toBe(false);
	});

	test("validates relay input", () => {
		const valid = { enabled: true, host: " SMTP.Example.com. ", port: 465, security: "tls", username: USERNAME, password: API_KEY, relayForwarded: false };

		expect(parseRelayInput(valid).host).toBe("smtp.example.com");
		expect(() => parseRelayInput({ ...valid, host: "smtp.example.com/path" })).toThrow(RelaySettingsError);
		expect(() => parseRelayInput({ ...valid, port: 0 })).toThrow(RelaySettingsError);
		expect(() => parseRelayInput({ ...valid, security: "none" })).toThrow(RelaySettingsError);
		expect(() => parseRelayInput({ ...valid, password: "key\r\nRCPT TO:<x@y>" })).toThrow(RelaySettingsError);
		expect(() => parseRelayInput({ ...valid, username: "relay-user\n" })).toThrow(RelaySettingsError);
	});

	test("admin API saves settings without returning the API key and tests the connection", async () => {
		const saved = await call("PUT", "relay", relayInput(relay.listener.port));
		const body = (await saved.json()) as { relay: Record<string, unknown> };
		const listed = await call("GET", "relay");
		const listedText = await listed.text();
		const tested = await call("POST", "relay/test", relayInput(relay.listener.port, { password: "" }));
		const failed = await call("POST", "relay/test", relayInput(relay.listener.port, { password: "wrong-key" }));
		const invalid = await call("PUT", "relay", { ...relayInput(relay.listener.port), extra: true });

		expect(saved.status).toBe(200);
		expect(body.relay).toMatchObject({ enabled: true, host: "mail.example.test", username: USERNAME, hasPassword: true });
		expect(body.relay).not.toHaveProperty("password");
		expect(listed.status).toBe(200);
		expect(listedText).not.toContain(API_KEY);
		expect(tested.status).toBe(200);
		expect(await tested.json()).toEqual({ detail: "Signed in to mail.example.test over TLS" });
		expect(failed.status).toBe(422);
		expect(((await failed.json()) as { error: string }).error).toContain("refused the user name or password");
		expect(invalid.status).toBe(400);
	});

	test("admin API refuses to turn the relay on when outgoing mail is off and requires an administrator", async () => {
		const offline = createServerApp(
			{ allowedOrigins: [origin], smtpHostname: "mail.example.com", smtpOutboundEnabled: false },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators: new AdministratorRepository(database),
				administratorSessions: new AdministratorSessionRepository(database),
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, cipher),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
				outboundRelay: outbound,
			},
		);
		const refused = await offline.handle(
			new Request("http://localhost/api/v1/admin/relay", {
				method: "PUT",
				headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(relayInput(relay.listener.port)),
			}),
		);
		const anonymous = await app.handle(new Request("http://localhost/api/v1/admin/relay", { headers: { Origin: origin } }));

		expect(refused.status).toBe(409);
		expect(anonymous.status).toBe(401);
		expect(outbound.active).toBe(false);
	});
});
