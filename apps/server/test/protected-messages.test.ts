import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { InboundEnvelope } from "@rabbitmail/smtp";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, protectedAccessToken, sealProtectedMessage, type ProtectedEnvelope } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import type { NativeMailSubmitter } from "../src/services/outbound-mail.ts";
import { PROTECTED_MAX_FAILURES, ProtectedMessages } from "../src/services/protected-messages.ts";
import { staticSiteResponse } from "../src/static-site.ts";

const allowedOrigin = "https://mail.example.com";

describe("password-protected messages", () => {
	let database: SQL;
	let blobs: MemoryBlobStore;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let protectedMessages: ProtectedMessages;
	let notices: OutgoingMailMessage[];
	let deliveries: Array<{ envelope: InboundEnvelope; raw: string }>;
	let refuse: Set<string>;

	const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	const publicCall = (method: string, path: string, body?: unknown) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
			}),
		);

	const linkOf = (notice: OutgoingMailMessage) => {
		const match = /https:\/\/mail\.example\.com\/s\/([A-Za-z0-9_-]+)#([A-Za-z0-9_-]{43})/u.exec(notice.text);
		expect(match).not.toBeNull();
		return { link: match![1]!, secret: match![2]! };
	};

	const createMessage = async (to: string[], extra: Record<string, unknown> = {}) => {
		const sealed = await sealProtectedMessage(
			"correct horse battery",
			new TextEncoder().encode(JSON.stringify({ subject: "Contract", text: "Signed copy attached" })),
		);
		const response = await call("POST", "/api/v1/protected-messages", {
			to,
			hint: "The name of our first project",
			expiresInDays: 7,
			envelope: sealed.envelope,
			access: sealed.access,
			secret: sealed.secret,
			...extra,
		});
		return { response, sealed };
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		blobs = new MemoryBlobStore();
		notices = [];
		deliveries = [];
		refuse = new Set();
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		protectedMessages = new ProtectedMessages({
			database,
			blobs,
			publicUrl: "https://mail.example.com",
			send: async (_owner, message) => {
				if (refuse.has(message.to[0]!)) {
					return { ok: true, result: { messageId: "<refused@example.com>", accepted: [], rejected: message.to, queued: true, archived: true } };
				}

				notices.push(message);
				return { ok: true, result: { messageId: "<notice@example.com>", accepted: message.to, rejected: [], queued: true, archived: true } };
			},
			deliver: async (envelope, raw) => {
				deliveries.push({ envelope, raw: new TextDecoder().decode(raw) });
				return { id: "delivered", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
			},
		});
		const outboundMail = {
			senderFor: async (_accountId: string, from?: string) =>
				!from || from === "info@example.com" ? { email: "info@example.com", displayName: "Info" } : null,
		} as unknown as NativeMailSubmitter;
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions, protectedMessages, outboundMail });
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		await accounts.setDisplayName(account.id, "Ziga");
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("sends a link per recipient, opens with the password and takes a reply", async () => {
		const { response } = await createMessage(["Friend@Example.org", "colleague@example.net"]);
		expect(response.status).toBe(201);
		const created = (await response.json()) as { id: string; sent: string[]; failed: string[] };
		expect(created.sent).toEqual(["friend@example.org", "colleague@example.net"]);
		expect(notices).toHaveLength(2);
		expect(notices[0]!.subject).toBe("Ziga sent you a password-protected message");
		expect(notices[0]!.text).not.toContain("Contract");
		expect(notices[0]!.html).toContain("Open the message");

		const first = linkOf(notices[0]!);
		const second = linkOf(notices[1]!);
		expect(first.link).not.toBe(second.link);
		expect(first.secret).toBe(second.secret);

		const stored = [...(await database<Array<{ hint: string; verifier: string }>>`SELECT hint, verifier FROM rabbitmail_protected_messages`)];
		expect(stored).toHaveLength(1);
		expect(JSON.stringify(stored)).not.toContain(first.secret);

		const info = await publicCall("GET", `/api/v1/protected/${first.link}`);
		expect(info.status).toBe(200);
		const described = (await info.json()) as { sender: string; recipient: string; hint: string; attemptsLeft: number; kdf: ProtectedEnvelope["kdf"] };
		expect(described).toMatchObject({ sender: "info@example.com", recipient: "friend@example.org", hint: "The name of our first project", attemptsLeft: 10 });

		const wrong = await protectedAccessToken("wrong password", first.secret, described.kdf);
		const refused = await publicCall("POST", `/api/v1/protected/${first.link}/open`, { access: wrong.access });
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toContain("9 attempts are left");

		const right = await protectedAccessToken("correct horse battery", first.secret, described.kdf);
		const opened = await publicCall("POST", `/api/v1/protected/${first.link}/open`, { access: right.access });
		expect(opened.status).toBe(200);
		const { envelope } = (await opened.json()) as { envelope: ProtectedEnvelope };
		expect(JSON.parse(new TextDecoder().decode(await right.open(envelope)))).toEqual({ subject: "Contract", text: "Signed copy attached" });

		const reply = await publicCall("POST", `/api/v1/protected/${first.link}/reply`, { access: right.access, subject: "Contract", text: "Thanks, got it" });
		expect(reply.status).toBe(202);
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]!.envelope).toMatchObject({ sender: "friend@example.org", recipients: ["info@example.com"] });
		expect(deliveries[0]!.raw).toContain("Subject: Re: Ziga sent you a password-protected message");
		expect(deliveries[0]!.raw).toContain("In-Reply-To: <notice@example.com>");
		expect(deliveries[0]!.raw).not.toContain("Contract");
		expect(deliveries[0]!.raw).toContain("Thanks, got it");

		const listed = (await (await call("GET", "/api/v1/protected-messages")).json()) as {
			messages: Array<{ links: Array<{ recipient: string; openedAt: string | null; replies: number }> }>;
		};
		expect(listed.messages[0]!.links.find((link) => link.recipient === "friend@example.org")).toMatchObject({ replies: 1 });
		expect(listed.messages[0]!.links.find((link) => link.recipient === "friend@example.org")!.openedAt).not.toBeNull();

		expect((await call("DELETE", `/api/v1/protected-messages/${created.id}`)).status).toBe(200);
		expect((await publicCall("GET", `/api/v1/protected/${first.link}`)).status).toBe(404);
		expect(await blobs.exists(`protected/p-${created.id}.json`)).toBe(false);
	});

	test("destroys a link after too many wrong passwords and drops unsent links", async () => {
		refuse.add("nobody@example.net");
		const { response } = await createMessage(["friend@example.org", "nobody@example.net"]);
		const created = (await response.json()) as { id: string; sent: string[]; failed: string[] };
		expect(created).toMatchObject({ sent: ["friend@example.org"], failed: ["nobody@example.net"] });
		const { link, secret } = linkOf(notices[0]!);
		const described = (await (await publicCall("GET", `/api/v1/protected/${link}`)).json()) as { kdf: ProtectedEnvelope["kdf"] };
		const wrong = await protectedAccessToken("guess", secret, described.kdf);

		for (let attempt = 1; attempt < PROTECTED_MAX_FAILURES; attempt += 1) {
			expect((await publicCall("POST", `/api/v1/protected/${link}/open`, { access: wrong.access })).status).toBe(403);
		}

		expect((await publicCall("POST", `/api/v1/protected/${link}/open`, { access: wrong.access })).status).toBe(404);
		expect((await publicCall("GET", `/api/v1/protected/${link}`)).status).toBe(404);
		expect(await blobs.exists(`protected/p-${created.id}.json`)).toBe(false);
	});

	test("counts every wrong password of a burst", async () => {
		await createMessage(["friend@example.org"]);
		const { link, secret } = linkOf(notices[0]!);
		const described = (await (await publicCall("GET", `/api/v1/protected/${link}`)).json()) as { kdf: ProtectedEnvelope["kdf"] };
		const wrong = await protectedAccessToken("guess", secret, described.kdf);
		const statuses = await Promise.all(
			Array.from({ length: PROTECTED_MAX_FAILURES * 2 }, () =>
				protectedMessages.open(link, wrong.access).then(
					() => 200,
					(error: { status: number }) => error.status,
				),
			),
		);

		expect(statuses.filter((status) => status === 403).length).toBeLessThan(PROTECTED_MAX_FAILURES);
		expect((await publicCall("GET", `/api/v1/protected/${link}`)).status).toBe(404);
	});

	test("validates input and refuses foreign senders", async () => {
		expect((await createMessage([])).response.status).toBe(400);
		expect((await createMessage(["friend@example.org"], { expiresInDays: 91 })).response.status).toBe(400);
		expect((await createMessage(["friend@example.org"], { secret: "short" })).response.status).toBe(400);
		expect((await createMessage(["friend@example.org"], { from: "boss@other.example" })).response.status).toBe(403);
		const tampered = await sealProtectedMessage("password", new TextEncoder().encode("x"));
		const response = await call("POST", "/api/v1/protected-messages", {
			to: ["friend@example.org"],
			envelope: { ...tampered.envelope, kdf: { ...tampered.envelope.kdf, memoryExponent: 24 } },
			access: tampered.access,
			secret: tampered.secret,
		});
		expect(response.status).toBe(400);
		expect(notices).toHaveLength(0);
	});

	test("sweeps expired messages", async () => {
		const { response } = await createMessage(["friend@example.org"]);
		const created = (await response.json()) as { id: string };
		expect(await protectedMessages.sweep(new Date(Date.now() + 8 * 24 * 60 * 60 * 1000))).toBe(1);
		expect(await blobs.exists(`protected/p-${created.id}.json`)).toBe(false);
		const [count] = await database<Array<{ total: number }>>`SELECT COUNT(*) AS total FROM rabbitmail_protected_links`;
		expect(Number(count!.total)).toBe(0);
	});

	test("serves the secure page for link paths only", async () => {
		const directory = `${process.env.TMPDIR ?? "/tmp"}/rabbitmail-secure-${crypto.randomUUID()}`;
		await Bun.write(`${directory}/secure.html`, "<!doctype html><title>Secure</title>");
		await Bun.write(`${directory}/chunk-abc123.js`, "console.log(1)");
		const page = await staticSiteResponse({ clientDirectory: directory }, new Request("http://localhost/s/AbCdEfGhIjKlMnOpQrStUvWx"));
		expect(page?.status).toBe(200);
		expect(page?.headers.get("Content-Security-Policy")).toContain("connect-src 'self'");
		expect(page?.headers.get("Cache-Control")).toBe("no-store");
		expect(await page?.text()).toContain("Secure");
		expect((await staticSiteResponse({ clientDirectory: directory }, new Request("http://localhost/s/chunk-abc123.js")))?.status).toBe(200);
		expect(await staticSiteResponse({ clientDirectory: directory }, new Request("http://localhost/s/..%2Fsecret"))).toBeNull();
		await Bun.$`rm -rf ${directory}`.quiet();
	});
});
