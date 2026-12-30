import type { SQL } from "bun";
import type { OutboundRecipientResult, OutboundTransport } from "@rabbitmail/smtp";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DkimKeyRepository } from "../src/database/dkim-key-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { CalendarRepository } from "../src/database/calendar-repository.ts";
import { CalendarAlertService } from "../src/services/calendar-alerts.ts";
import { ContactRepository } from "../src/database/contact-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { AliasRepository, AutoReplyRepository } from "../src/database/mail-routing-repository.ts";
import { OutboundQueueRepository } from "../src/database/outbound-queue-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { JmapUploads } from "../src/jmap/blobs.ts";
import { JmapEngine } from "../src/jmap/core.ts";
import { JmapNotifier } from "../src/jmap/push.ts";
import { JmapSubmissionRepository } from "../src/jmap/submission-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { LiveEvents } from "../src/services/live-events.ts";
import { MailSubmissionService } from "../src/services/mail-submission.ts";
import { OutboundMailService } from "../src/services/outbound-mail.ts";
import { QuotaService } from "../src/services/quota-service.ts";

export const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"urn:ietf:params:jmap:vacationresponse",
	"urn:ietf:params:jmap:contacts",
	"urn:ietf:params:jmap:calendars",
	"urn:ietf:params:jmap:calendars:parse",
];

export type Call = [string, Record<string, unknown>, string];
export type Reply = [string, Record<string, any>, string];

export class RecordingTransport implements OutboundTransport {
	calls: Array<{ from: string; recipients: string[]; raw: string }> = [];

	async deliver(envelopeFrom: string, _domain: string, recipients: string[], raw: Uint8Array): Promise<OutboundRecipientResult[]> {
		this.calls.push({ from: envelopeFrom, recipients, raw: Buffer.from(raw).toString("latin1") });
		return recipients.map((recipient) => ({ recipient, status: "delivered", detail: "Accepted" }));
	}
}

export interface Harness {
	database: SQL;
	account: Account;
	other: Account;
	zero: Account;
	store: ImapMailboxStore;
	objects: VaultObjectRepository;
	appPasswords: AppPasswordRepository;
	aliases: AliasRepository;
	transport: RecordingTransport;
	outbound: OutboundMailService;
	liveEvents: LiveEvents;
	notifier: JmapNotifier;
	contacts: ContactRepository;
	calendars: CalendarRepository;
	alerts: CalendarAlertService;
	engine: JmapEngine;
	app: ReturnType<typeof createServerApp>;
	secret: string;
	otherSecret: string;
	authorization: string;
	domainId: string;
	close(): Promise<void>;
	fetch(path: string, init?: RequestInit, authorization?: string | null): Promise<Response>;
	api(calls: Call[], options?: { using?: string[]; authorization?: string; createdIds?: Record<string, string> }): Promise<Reply[]>;
	one(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
	add(folder: string, raw: string, date: string, flags?: string[]): Promise<string>;
	folderIds(): Promise<Record<string, string>>;
}

export function basic(email: string, secret: string): string {
	return `Basic ${Buffer.from(`${email}:${secret}`).toString("base64")}`;
}

export async function createHarness(
	options: {
		jmap?: boolean;
		contacts?: boolean;
		calendars?: boolean;
		publicUrl?: string;
		maxMessageBytes?: number;
		searchWindowDays?: number;
		storageLimitBytes?: number;
	} = {},
): Promise<Harness> {
	const database = await createDatabase(":memory:");
	await initializeDatabase(database);
	const accounts = new AccountRepository(database);
	const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
	const vaultKeys = new VaultKeyRepository(database, cipher);
	const appPasswords = new AppPasswordRepository(database);
	const standard = await createStandardVault();
	const account = await accounts.create({
		email: "info@example.com",
		authenticationPassword: "server authentication password",
		vaultRegistration: standard.registration,
	});
	await vaultKeys.store(account.id, account.vaultRegistration, standard.vaultKey);
	const second = await createStandardVault();
	const other = await accounts.create({
		email: "other@example.com",
		authenticationPassword: "server authentication password",
		vaultRegistration: second.registration,
	});
	await vaultKeys.store(other.id, other.vaultRegistration, second.vaultKey);
	const zero = await accounts.create({
		email: "private@example.com",
		authenticationPassword: "server authentication password",
		vaultRegistration: (await createVault("private master password")).registration,
	});
	const administrator = await new AdministratorRepository(database).bootstrap();
	const domains = new DomainRepository(database);
	const domain = await domains.create(administrator!.administrator.id, "example.com", {
		maxAccounts: 10,
		storageLimitBytes: options.storageLimitBytes ?? 64 * 1024 * 1024,
		monthlySendLimit: 50,
	});
	await domains.markVerified(domain.id);

	for (const member of [account, other, zero]) {
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${member.id}, ${member.id}, ${new Date().toISOString()})
    `;
	}

	const quota = new QuotaService(database, new ServerSettingsRepository(database), {
		defaultStorageLimitBytes: options.storageLimitBytes ?? 64 * 1024 * 1024,
		freeMonthlySendLimit: 50,
		registrationRequiresInvite: false,
	});
	const objects = new VaultObjectRepository(database);
	const messages = new EncryptedMessageStore(new MemoryBlobStore());
	const store = new ImapMailboxStore(database, objects, messages, quota);
	const mailboxes = new HostedMailboxRepository(database);
	const local = new EncryptedInboundMailDelivery(mailboxes, objects, messages, quota, "mail.example.com", 4 * 1024 * 1024);
	const transport = new RecordingTransport();
	const outbound = new OutboundMailService(
		new OutboundQueueRepository(database),
		new MemoryBlobStore(),
		cipher,
		mailboxes,
		new DkimKeyRepository(database, cipher),
		transport,
		local,
		{ serverName: "mail.example.com" },
	);
	const aliases = new AliasRepository(database);
	const liveEvents = new LiveEvents();
	const notifier = new JmapNotifier();
	const contacts = new ContactRepository(database, (accountId, id, action) => store.noteChanges(accountId, [{ kind: "c", id, action }]));
	const calendars = new CalendarRepository(database, cipher);
	const alerts = new CalendarAlertService({
		calendars,
		accounts,
		deliver: async (recipient, raw) =>
			(await local.deliver({ sender: "", recipients: [recipient], remoteAddress: "127.0.0.1", helo: "mail.example.com", secure: true }, raw)).recipients[0]
				?.delivered === true,
		push: (accountId, notice) => notifier.alerted(accountId, { ...notice }),
	});
	calendars.onChange(async (accountId, notes) => {
		await store.noteChanges(accountId, notes);
		await alerts.changed(accountId, notes);
	});
	const engine = new JmapEngine({
		accounts,
		vaultKeys,
		vaultObjects: objects,
		mailboxStore: store,
		uploads: new JmapUploads(),
		submissions: new JmapSubmissionRepository(database),
		mailSubmission: new MailSubmissionService(appPasswords, outbound, "mail.example.com", quota),
		aliases,
		autoReplies: new AutoReplyRepository(database),
		...(options.contacts !== false && { contacts }),
		...(options.calendars !== false && { calendars }),
		liveEvents,
		maxMessageBytes: () => options.maxMessageBytes ?? 4 * 1024 * 1024,
		searchWindowDays: () => options.searchWindowDays ?? 365,
	});

	if (options.jmap !== false) {
		store.trackChanges((accountId) => notifier.changed(accountId));
	}

	const app = createServerApp(
		{ allowedOrigins: ["https://mail.example.com"] },
		{
			accounts,
			sessions: new SessionRepository(database),
			vaultKeys,
			mailboxStore: store,
			vaultObjects: objects,
			appPasswords,
			contacts,
			calendars,
			...(options.jmap !== false && { jmap: { engine, notifier, publicUrl: options.publicUrl ?? "https://mail.example.com", keepaliveMs: 50, debounceMs: 5 } }),
		},
	);
	const secret = (await appPasswords.create(account.id, "JMAP client")).secret;
	const otherSecret = (await appPasswords.create(other.id, "JMAP client")).secret;
	const authorization = basic(account.email, secret);
	const fetch = (path: string, init: RequestInit = {}, auth: string | null = authorization) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				...init,
				headers: { ...(auth && { Authorization: auth }), ...(init.headers as Record<string, string> | undefined) },
			}),
		);
	const api: Harness["api"] = async (calls, apiOptions = {}) => {
		const response = await fetch(
			"/jmap/api",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ using: apiOptions.using ?? USING, methodCalls: calls, ...(apiOptions.createdIds && { createdIds: apiOptions.createdIds }) }),
			},
			apiOptions.authorization ?? authorization,
		);

		if (response.status !== 200) {
			throw new Error(`JMAP request failed with ${response.status}: ${await response.text()}`);
		}

		return ((await response.json()) as { methodResponses: Reply[] }).methodResponses;
	};

	return {
		database,
		account,
		other,
		zero,
		store,
		objects,
		appPasswords,
		aliases,
		transport,
		outbound,
		liveEvents,
		notifier,
		contacts,
		calendars,
		alerts,
		engine,
		app,
		secret,
		otherSecret,
		authorization,
		domainId: domain.id,
		close: () => database.close({ timeout: 0 }),
		fetch,
		api,
		one: async (name, args = {}) => {
			const [reply] = await api([[name, { accountId: account.id, ...args }, "c"]]);

			if (!reply || reply[0] !== name) {
				throw new Error(`${name} answered ${JSON.stringify(reply)}`);
			}

			return reply[1];
		},
		add: async (folder, raw, date, flags = []) =>
			(await store.append(account.id, account.vaultRegistration, folder, Buffer.from(raw), flags, new Date(date))).recordId,
		folderIds: async () => Object.fromEntries((await store.mailboxes(account.id)).map((mailbox) => [mailbox.name, mailbox.id])),
	};
}

export function message(headers: Record<string, string>, body = "Hello there.\r\n"): string {
	return `${Object.entries(headers)
		.map(([name, value]) => `${name}: ${value}`)
		.join("\r\n")}\r\n\r\n${body}`;
}
