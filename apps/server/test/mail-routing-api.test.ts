import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { AliasRepository, AutoReplyRepository, ForwardingRepository } from "../src/database/mail-routing-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import type { NativeMailSender, NativeMailSubmission, NativeMailSubmitter } from "../src/services/outbound-mail.ts";

const allowedOrigin = "https://mail.example.com";

class TestSubmitter implements NativeMailSubmitter {
	hosted = new Set<string>();
	submitted: OutgoingMailMessage[] = [];
	fail = false;

	async senderFor(accountId: string): Promise<NativeMailSender | null> {
		return this.hosted.has(accountId) ? { id: accountId, email: "info@example.com" } : null;
	}

	async submit(_accountId: string, message: OutgoingMailMessage): Promise<NativeMailSubmission> {
		if (this.fail) {
			throw new Error("Queue is unavailable");
		}

		this.submitted.push(message);
		return { messageId: "<queued@example.com>", queued: [...message.to], raw: Buffer.alloc(0), sentAt: new Date().toISOString() };
	}
}

describe("mail rules API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let submitter: TestSubmitter;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let accountId: string;

	const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
		app.handle(
			new Request(`http://localhost/api/v1/mail-rules${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		submitter = new TestSubmitter();
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				outboundMail: submitter,
				aliases: new AliasRepository(database),
				forwarding: new ForwardingRepository(database),
				autoReplies: new AutoReplyRepository(database),
			},
		);
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		accountId = account.id;
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("asks the target to confirm forwarding before it starts", async () => {
		expect(await (await call("GET", "")).json()).toEqual({ addresses: ["info@example.com"], available: false, forwarding: null, autoReply: null });
		expect((await call("POST", "/forwarding", { target: "me@elsewhere.example" })).status).toBe(403);

		submitter.hosted.add(accountId);

		expect((await call("POST", "/forwarding", { target: "me@elsewhere.example" }, { Origin: "https://evil.example" })).status).toBe(403);
		expect((await call("POST", "/forwarding", { target: "info@example.com" })).status).toBe(400);
		expect((await call("POST", "/forwarding", { target: "me@elsewhere.example", extra: true })).status).toBe(400);

		const requested = await call("POST", "/forwarding", { target: "Me@Elsewhere.example" });
		expect(requested.status).toBe(202);
		expect(await requested.json()).toMatchObject({ available: true, forwarding: { target: "me@elsewhere.example", verified: false } });
		expect(submitter.submitted).toHaveLength(1);
		expect(submitter.submitted[0]).toMatchObject({ to: ["me@elsewhere.example"], subject: "Confirm forwarding from info@example.com" });

		const code = submitter.submitted[0]!.text.match(/code: (\d{4} \d{4})/u)![1]!;
		const wrong = code === "0000 0000" ? "1111 1111" : "0000 0000";
		expect((await call("POST", "/forwarding/confirm", { code: wrong })).status).toBe(400);

		const confirmed = await call("POST", "/forwarding/confirm", { code });
		expect(confirmed.status).toBe(200);
		expect(await confirmed.json()).toMatchObject({ forwarding: { target: "me@elsewhere.example", verified: true } });
		expect((await call("POST", "/forwarding/confirm", { code })).status).toBe(404);

		const removed = await call("DELETE", "/forwarding");
		expect(await removed.json()).toMatchObject({ forwarding: null });
	});

	test("drops a forwarding request when the confirmation cannot be sent", async () => {
		submitter.hosted.add(accountId);
		submitter.fail = true;

		expect((await call("POST", "/forwarding", { target: "me@elsewhere.example" })).status).toBe(502);
		expect(await (await call("GET", "")).json()).toMatchObject({ forwarding: null });
	});

	test("saves the auto-reply and refuses invalid settings", async () => {
		submitter.hosted.add(accountId);

		expect((await call("PUT", "/auto-reply", { enabled: true, subject: "Away", body: "" })).status).toBe(400);
		expect((await call("PUT", "/auto-reply", { enabled: true, subject: "Away", body: "Back soon" }, { "Content-Type": "text/plain" })).status).toBe(415);

		const saved = await call("PUT", "/auto-reply", { enabled: true, subject: "Away", body: "Back soon", startsOn: "2026-12-20", endsOn: null });
		expect(saved.status).toBe(200);
		expect(await saved.json()).toMatchObject({ autoReply: { enabled: true, subject: "Away", body: "Back soon", startsOn: "2026-12-20", endsOn: null } });

		cookie = "";
		expect((await call("GET", "")).status).toBe(401);
	});
});
