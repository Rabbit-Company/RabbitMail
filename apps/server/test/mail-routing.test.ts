import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { deniedAddress } from "@rabbitmail/edge-link";
import { createVault, encryptVaultObject } from "@rabbitmail/vault";
import { AccountRepository, AddressInUseError, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAlreadyExistsError, DomainRepository } from "../src/database/domain-repository.ts";
import { AlternativeDomainRepository } from "../src/database/alternative-domain-repository.ts";
import { HostedMailboxRepository, type HostedMailbox } from "../src/database/hosted-mailbox-repository.ts";
import {
	AliasRepository,
	AutoReplyRepository,
	CatchAllRepository,
	ForwardingRepository,
	MailRoutingError,
	validAliasNote,
} from "../src/database/mail-routing-repository.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import { FORWARDED_HEADER, MailRules, type MailRuleSender } from "../src/services/mail-rules.ts";
import { SenderRewriter } from "../src/mail/srs.ts";

class RecordingSender implements MailRuleSender {
	messages: Array<{ accountId: string; message: OutgoingMailMessage }> = [];
	raws: Array<{ accountId: string; recipients: string[]; raw: string; id: string; envelopeFrom?: string }> = [];

	async submit(accountId: string, message: OutgoingMailMessage): Promise<unknown> {
		this.messages.push({ accountId, message });
		return {};
	}

	async submitRaw(accountId: string, recipients: string[], raw: Uint8Array, id: string, _now?: Date, _from?: string, envelopeFrom?: string): Promise<string> {
		this.raws.push({ accountId, recipients, raw: new TextDecoder().decode(raw), id, ...(envelopeFrom !== undefined && { envelopeFrom }) });
		return id;
	}
}

describe("mail routing", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let owner: Account;
	let other: Account;
	let domainId: string;
	let domains: DomainRepository;
	let administratorId: string;
	let hosted: HostedMailboxRepository;
	let aliases: AliasRepository;
	let catchAll: CatchAllRepository;
	let forwarding: ForwardingRepository;
	let autoReplies: AutoReplyRepository;
	let sender: RecordingSender;
	let rules: MailRules;

	const createMember = async (email: string): Promise<Account> => {
		const vault = await createVault(`${email} master password`);
		const account = await accounts.create({ email, authenticationPassword: `${email} password`, vaultRegistration: vault.registration });
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domainId}, ${account.id}, ${account.id}, ${new Date().toISOString()})
    `;
		return account;
	};

	const mailbox = async (address: string): Promise<HostedMailbox> => {
		const found = await hosted.findDeliverable(address);

		if (!found) {
			throw new Error(`${address} is not deliverable`);
		}

		return found;
	};

	const deliver = async (address: string, raw: string, options: { sender?: string; junk?: boolean; receivedAt?: Date } = {}) => {
		await rules.afterDelivery({
			mailbox: await mailbox(address),
			envelope: { sender: options.sender ?? "friend@outside.example", recipients: [address], remoteAddress: "203.0.113.5", helo: "mx.outside.example" },
			raw: new TextEncoder().encode(raw),
			junk: options.junk ?? false,
			receivedAt: options.receivedAt ?? new Date("2026-12-09T10:00:00Z"),
		});
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		const administrator = await new AdministratorRepository(database).bootstrap();
		domains = new DomainRepository(database);
		administratorId = administrator!.administrator.id;
		const domain = await domains.create(administratorId, "example.com", {
			maxAccounts: 10,
			storageLimitBytes: 1024 * 1024,
			monthlySendLimit: 100,
		});
		domainId = domain.id;
		await domains.markVerified(domainId);
		owner = await createMember("info@example.com");
		other = await createMember("sales@example.com");
		await database`
      INSERT INTO rabbitmail_domain_managers (domain_id, account_id, created_at) VALUES (${domainId}, ${owner.id}, ${new Date().toISOString()})
    `;
		hosted = new HostedMailboxRepository(database);
		aliases = new AliasRepository(database);
		catchAll = new CatchAllRepository(database);
		forwarding = new ForwardingRepository(database);
		autoReplies = new AutoReplyRepository(database);
		sender = new RecordingSender();
		rules = new MailRules({ forwarding, autoReplies, sender, serverName: "mail.example.com" });
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("delivers and sends through aliases on the mailbox's own domain", async () => {
		await aliases.add(owner.id, "Hello@Example.com");

		expect(await mailbox("hello@example.com")).toMatchObject({ id: owner.id, email: "info@example.com", address: "hello@example.com", route: "alias" });
		expect(await hosted.findSender(owner.id, "hello@example.com")).toMatchObject({ id: owner.id, email: "hello@example.com", domainName: "example.com" });
		expect(await hosted.findSender(owner.id, "sales@example.com")).toBeNull();
		expect(await hosted.findSender(other.id, "hello@example.com")).toBeNull();
		expect(await aliases.sendingAddresses(owner.id)).toEqual(["hello@example.com"]);
		expect(await hosted.deliverableAddresses()).toContain("hello@example.com");

		await expect(aliases.add(other.id, "hello@example.com")).rejects.toThrow("already in use");
		await expect(aliases.add(other.id, "info@example.com")).rejects.toThrow("already in use");
		await expect(aliases.add(owner.id, "hello@elsewhere.example")).rejects.toThrow("own domain");
		await expect(aliases.add(owner.id, "postmaster@example.com")).rejects.toThrow(MailRoutingError);
		await expect(aliases.add(owner.id, "not an address")).rejects.toThrow("invalid");
		await expect(createMember("hello@example.com")).rejects.toThrow(AddressInUseError);
		expect(await accounts.addressInUse("HELLO@example.com")).toBe(true);

		expect(await aliases.remove(owner.id, "hello@example.com")).toBe(true);
		expect(await hosted.findDeliverable("hello@example.com")).toBeNull();
	});

	test("catches unknown addresses but never claimed or suspended ones", async () => {
		expect(await hosted.findDeliverable("anything@example.com")).toBeNull();
		await expect(catchAll.set(domainId, crypto.randomUUID())).rejects.toThrow("must belong to the domain");

		await catchAll.set(domainId, owner.id);
		await aliases.add(other.id, "team@example.com");
		await database`UPDATE rabbitmail_account_status SET enabled = 0 WHERE account_id = ${other.id}`;

		expect(await mailbox("anything@example.com")).toMatchObject({ id: owner.id, route: "catch-all", address: "anything@example.com" });
		expect(await hosted.findDeliverable("sales@example.com")).toBeNull();
		expect(await hosted.findDeliverable("team@example.com")).toBeNull();
		expect(await hosted.findDeliverable("anything@other.example")).toBeNull();
		expect(await hosted.deliverableAddresses()).toContain("*@example.com");
		expect(await catchAll.get(domainId)).toMatchObject({ accountId: owner.id, email: "info@example.com" });

		await catchAll.set(domainId, null);
		expect(await hosted.findDeliverable("anything@example.com")).toBeNull();
	});

	test("forwards only to a confirmed target and never loops or forwards junk", async () => {
		const now = new Date("2026-12-09T10:00:00Z");
		const { code } = await forwarding.request(owner.id, "Me@Elsewhere.example", now);

		await expect(forwarding.request(owner.id, "me@elsewhere.example", new Date(now.valueOf() + 60_000))).rejects.toThrow("two minutes");
		expect(await forwarding.activeTarget(owner.id)).toBeNull();
		expect(await forwarding.confirm(owner.id, "00000000" === code ? "11111111" : "00000000", now)).toBe("invalid");
		expect(await forwarding.confirm(owner.id, code, new Date(now.valueOf() + 25 * 3600_000))).toBe("expired");
		expect(await forwarding.confirm(owner.id, `${code.slice(0, 4)} ${code.slice(4)}`, now)).toBe("verified");
		expect(await forwarding.confirm(owner.id, code, now)).toBe("missing");
		expect(await forwarding.activeTarget(owner.id)).toBe("me@elsewhere.example");

		const message = "From: friend@outside.example\r\nTo: info@example.com\r\nMessage-ID: <one@outside.example>\r\nSubject: Hi\r\n\r\nHello\r\n";
		await deliver("info@example.com", message);
		await deliver("info@example.com", message, { junk: true });
		await deliver("info@example.com", `${FORWARDED_HEADER}: other.example\r\n${message}`);
		await deliver("info@example.com", `${"Received: from a by b\r\n".repeat(26)}${message}`);

		expect(sender.raws).toEqual([
			{ accountId: owner.id, recipients: ["me@elsewhere.example"], raw: `${FORWARDED_HEADER}: mail.example.com\r\n${message}`, id: "<one@outside.example>" },
		]);

		await forwarding.remove(owner.id);
		await deliver("info@example.com", message);
		expect(sender.raws).toHaveLength(1);
	});

	test("forwards with a rewritten sender that returns bounces to the original sender", async () => {
		const srs = new SenderRewriter(new Uint8Array(32).fill(3));
		rules = new MailRules({ forwarding, autoReplies, sender, serverName: "mail.example.com", srs });
		const now = new Date("2026-12-09T10:00:00Z");
		const { code } = await forwarding.request(owner.id, "me@elsewhere.example", now);
		await forwarding.confirm(owner.id, code, now);
		const message = "From: friend@outside.example\r\nTo: info@example.com\r\nSubject: Hi\r\n\r\nHello\r\n";

		await deliver("info@example.com", message);
		await deliver("info@example.com", message, { sender: "" });

		const rewritten = sender.raws[0]!.envelopeFrom!;
		expect(rewritten).toMatch(/^SRS0=[a-z2-7]{6}=[a-z2-7]{2}=outside\.example=friend@example\.com$/u);
		expect(srs.reverse(rewritten, now)).toBe("friend@outside.example");
		expect(sender.raws[1]!.envelopeFrom).toBe("");
		expect(await forwarding.forwarderInDomain("Example.com")).toBe(owner.id);
		expect(await forwarding.forwarderInDomain("outside.example")).toBeNull();
	});

	test("locks the forwarding code after five wrong attempts", async () => {
		const { code } = await forwarding.request(owner.id, "me@elsewhere.example");
		const wrong = code === "00000000" ? "11111111" : "00000000";

		for (let attempt = 0; attempt < 4; attempt += 1) {
			expect(await forwarding.confirm(owner.id, wrong)).toBe("invalid");
		}

		expect(await forwarding.confirm(owner.id, wrong)).toBe("locked");
		expect(await forwarding.confirm(owner.id, code)).toBe("locked");
		expect(await forwarding.activeTarget(owner.id)).toBeNull();
	});

	test("auto-replies once per sender and skips automated mail", async () => {
		await expect(autoReplies.save(owner.id, { enabled: true, subject: "", body: "x" })).rejects.toThrow("needs a subject");
		await expect(autoReplies.save(owner.id, { enabled: true, subject: "Away", body: "x", startsOn: "2026-12-10", endsOn: "2026-12-01" })).rejects.toThrow(
			"must not be before",
		);
		await expect(autoReplies.save(owner.id, { enabled: true, subject: "Away", body: "x", extra: 1 })).rejects.toThrow("invalid");

		await autoReplies.save(owner.id, {
			enabled: true,
			subject: "Away\r\nBcc: x@y.example",
			body: "Back on Monday",
			startsOn: "2026-12-01",
			endsOn: "2026-12-20",
		});
		await aliases.add(owner.id, "hello@example.com");

		const mail = (to: string, extra = "") =>
			`From: friend@outside.example\r\nTo: ${to}\r\nMessage-ID: <m@outside.example>\r\n${extra}Subject: Question\r\n\r\nHi\r\n`;
		await deliver("info@example.com", mail("info@example.com"));
		await deliver("info@example.com", mail("info@example.com"));
		await deliver("info@example.com", mail("info@example.com", "Auto-Submitted: auto-generated\r\n"), { sender: "a@outside.example" });
		await deliver("info@example.com", mail("info@example.com", "List-Id: <news.outside.example>\r\n"), { sender: "b@outside.example" });
		await deliver("info@example.com", mail("info@example.com", "Precedence: bulk\r\n"), { sender: "c@outside.example" });
		await deliver("info@example.com", mail("info@example.com"), { sender: "no-reply@outside.example" });
		await deliver("info@example.com", mail("undisclosed-recipients:;"), { sender: "d@outside.example" });
		await deliver("info@example.com", mail("info@example.com"), { sender: "e@outside.example", junk: true });
		await deliver("info@example.com", mail("info@example.com"), { sender: "f@outside.example", receivedAt: new Date("2026-12-25T10:00:00Z") });
		await deliver("hello@example.com", mail("hello@example.com"), { sender: "g@outside.example" });
		await deliver("postmaster@example.com", mail("postmaster@example.com"), { sender: "h@outside.example" });

		expect(sender.messages).toHaveLength(2);
		expect(sender.messages[0]).toEqual({
			accountId: owner.id,
			message: {
				to: ["friend@outside.example"],
				subject: "Away Bcc: x@y.example",
				text: "Back on Monday",
				inReplyTo: "<m@outside.example>",
				references: ["<m@outside.example>"],
				headers: { "Auto-Submitted": "auto-replied", "X-Auto-Response-Suppress": "All" },
			},
		});
		expect(sender.messages[1]?.message).toMatchObject({ from: "hello@example.com", to: ["g@outside.example"] });

		await deliver("info@example.com", mail("info@example.com"), { receivedAt: new Date("2026-12-14T10:00:00Z") });
		expect(sender.messages).toHaveLength(3);

		await autoReplies.save(owner.id, { enabled: false, subject: "", body: "" });
		await deliver("info@example.com", mail("info@example.com"), { sender: "i@outside.example" });
		expect(sender.messages).toHaveLength(3);
	});
	test("delivers plus addresses to the mailbox or alias without the tag", async () => {
		await aliases.add(owner.id, "hello@example.com");

		expect(await mailbox("Info+Shop@example.com")).toMatchObject({ id: owner.id, route: "mailbox", address: "info+shop@example.com" });
		expect(await mailbox("hello+news@example.com")).toMatchObject({
			id: owner.id,
			route: "alias",
			address: "hello+news@example.com",
			alias: "hello@example.com",
		});
		expect(await mailbox("info+@example.com")).toMatchObject({ id: owner.id });
		expect(await hosted.findDeliverable("+shop@example.com")).toBeNull();
		expect(await hosted.findDeliverable("nobody+shop@example.com")).toBeNull();

		await aliases.add(other.id, "info+exact@example.com");
		expect(await mailbox("info+exact@example.com")).toMatchObject({ id: other.id, route: "alias" });

		await catchAll.set(domainId, owner.id);
		await database`UPDATE rabbitmail_account_status SET enabled = 0 WHERE account_id = ${other.id}`;
		expect(await hosted.findDeliverable("sales+x@example.com")).toBeNull();
		expect(await mailbox("nobody+x@example.com")).toMatchObject({ id: owner.id, route: "catch-all" });

		await autoReplies.save(owner.id, { enabled: true, subject: "Away", body: "Back soon" });
		await deliver("hello+news@example.com", "From: friend@outside.example\r\nTo: hello+news@example.com\r\nSubject: Hi\r\n\r\nHi\r\n");
		expect(sender.messages[0]?.message).toMatchObject({ from: "hello@example.com", to: ["friend@outside.example"] });
	});

	test("delivers mail for a verified alternative domain to the main domain", async () => {
		const alternatives = new AlternativeDomainRepository(database);
		await aliases.add(owner.id, "hello@example.com");
		const alternative = await alternatives.add(domainId, "Example.NET");
		expect(alternative).toMatchObject({ name: "example.net", verifiedAt: null });
		await expect(alternatives.add(domainId, "example.net")).rejects.toThrow(DomainAlreadyExistsError);
		await expect(alternatives.add(domainId, "example.com")).rejects.toThrow(DomainAlreadyExistsError);
		await expect(alternatives.add(domainId, "not a domain")).rejects.toThrow("invalid");
		await expect(domains.create(administratorId, "example.net")).rejects.toThrow(DomainAlreadyExistsError);

		expect(await hosted.findDeliverable("info@example.net")).toBeNull();
		await alternatives.markVerified(domainId, "example.net");

		expect(await mailbox("Info@example.net")).toMatchObject({ id: owner.id, email: "info@example.com", address: "info@example.net", route: "mailbox" });
		expect(await mailbox("hello+x@example.net")).toMatchObject({ id: owner.id, route: "alias", alias: "hello@example.com" });
		expect(await mailbox("postmaster@example.net")).toMatchObject({ id: owner.id, route: "role" });
		expect(await hosted.findDeliverable("nobody@example.net")).toBeNull();
		await catchAll.set(domainId, other.id);
		expect(await mailbox("nobody@example.net")).toMatchObject({ id: other.id, route: "catch-all" });

		const addresses = await hosted.deliverableAddresses();
		expect(addresses).toEqual(expect.arrayContaining(["info@example.net", "hello@example.net", "postmaster@example.net", "*@example.net", "info@example.com"]));

		await database`UPDATE rabbitmail_domains SET verified_at = NULL WHERE id = ${domainId}`;
		expect(await hosted.findDeliverable("info@example.net")).toBeNull();
		await domains.markVerified(domainId);

		expect(await alternatives.remove(domainId, "example.net")).toBe(true);
		expect(await hosted.findDeliverable("info@example.net")).toBeNull();
		expect(await alternatives.remove(domainId, "example.net")).toBe(false);
	});

	test("creates private aliases with random addresses on the mailbox's own domains", async () => {
		const plain = await aliases.createPrivate(owner.id, {});
		const named = await aliases.createPrivate(owner.id, { prefix: "  Big Shop! " });

		expect(plain.address).toMatch(/^[a-z2-9]{10}@example\.com$/u);
		expect(named.address).toMatch(/^big-shop\.[a-z2-9]{6}@example\.com$/u);
		expect(plain).toMatchObject({ createdBy: "user", enabled: true, received: 0, refused: 0, note: null });
		expect(await mailbox(plain.address)).toMatchObject({ id: owner.id, route: "alias", alias: plain.address });
		expect(await aliases.sendingAddresses(owner.id)).toEqual([named.address, plain.address].sort());
		expect(await aliases.privateDomains(owner.id)).toEqual(["example.com"]);
		await expect(aliases.createPrivate(owner.id, { domain: "elsewhere.example" })).rejects.toThrow("own domain");

		const admin = await aliases.add(owner.id, "hello@example.com");
		expect(admin.createdBy).toBe("admin");
		await expect(aliases.update(owner.id, "hello@example.com", { enabled: false })).rejects.toThrow("administrator");
	});

	test("refuses mail for a switched off alias, even with a catch-all, and counts it", async () => {
		await catchAll.set(domainId, owner.id);
		const alias = await aliases.createPrivate(owner.id, {});
		const tagged = alias.address.replace("@", "+news@");

		await aliases.update(owner.id, alias.address, { enabled: false });

		expect(await hosted.findDeliverable(alias.address)).toBeNull();
		expect(await hosted.findDeliverable(tagged)).toBeNull();
		expect(await hosted.deliverableAddresses()).not.toContain(alias.address);
		expect(await hosted.deliverableAddresses()).toContain(deniedAddress(alias.address));
		expect(await aliases.sendingAddresses(owner.id)).toEqual([]);
		expect(await hosted.findSender(owner.id, alias.address)).toBeNull();

		await hosted.recordRefusal(alias.address.toUpperCase());
		await hosted.recordRefusal(tagged);
		await hosted.recordRefusal("unknown@example.com");
		expect((await aliases.find(owner.id, alias.address))?.refused).toBe(2);

		await aliases.update(owner.id, alias.address, { enabled: true });
		expect(await mailbox(alias.address)).toMatchObject({ route: "alias" });
		await hosted.recordAliasDelivery(alias.address, new Date("2026-12-20T08:00:00Z"));
		expect(await aliases.find(owner.id, alias.address)).toMatchObject({ received: 1, lastReceivedAt: "2026-12-20T08:00:00.000Z", refused: 2 });
	});

	test("never hands out a deleted private alias again", async () => {
		await catchAll.set(domainId, owner.id);
		const alias = await aliases.createPrivate(owner.id, {});
		const admin = await aliases.add(owner.id, "team@example.com");

		expect(await aliases.remove(owner.id, alias.address)).toBe(true);
		expect(await hosted.findDeliverable(alias.address)).toBeNull();
		expect(await accounts.addressInUse(alias.address)).toBe(true);
		await expect(aliases.add(other.id, alias.address)).rejects.toThrow("already in use");
		await expect(createMember(alias.address)).rejects.toThrow(AddressInUseError);

		expect(await hosted.deliverableAddresses()).toContain(deniedAddress(alias.address));

		expect(await aliases.remove(owner.id, admin.address)).toBe(true);
		await aliases.add(other.id, admin.address);
		expect(await mailbox(admin.address)).toMatchObject({ id: other.id });
	});

	test("keeps private aliases retired after their account is deleted", async () => {
		const kept = await aliases.createPrivate(owner.id, {});
		const removed = await aliases.createPrivate(owner.id, {});
		const team = await aliases.add(owner.id, "team@example.com");
		await aliases.remove(owner.id, removed.address);

		await accounts.delete(owner.id);

		for (const address of [kept.address, removed.address]) {
			expect(await accounts.addressInUse(address)).toBe(true);
			await expect(aliases.add(other.id, address)).rejects.toThrow("already in use");
		}

		expect(await accounts.addressInUse(team.address)).toBe(false);
		const [orphaned] = await database<Array<{ total: number }>>`SELECT COUNT(*) AS total FROM rabbitmail_retired_addresses WHERE account_id IS NOT NULL`;
		expect(Number(orphaned!.total)).toBe(0);
	});

	test("counts the encryption keys of alias notes", async () => {
		const alias = await aliases.createPrivate(owner.id, {});
		const note = await encryptVaultObject(
			owner.vaultRegistration,
			{ accountId: owner.id, objectId: alias.address, purpose: "alias-note" },
			new TextEncoder().encode("Shop"),
		);
		await aliases.update(owner.id, alias.address, { note: validAliasNote(owner.id, alias.address, note, owner.vaultRegistration.keyId) });

		expect(await aliases.noteKeyCounts(owner.id)).toEqual(new Map([[owner.vaultRegistration.keyId, 1]]));
		expect(() => validAliasNote(owner.id, alias.address, note, "another-key")).toThrow("current key");
	});
});
