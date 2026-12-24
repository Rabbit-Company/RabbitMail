import { createStandardVault } from "@rabbitmail/vault";
import type { AccountRepository } from "../database/account-repository.ts";
import { DomainAccountExistsError, DomainAccountLimitError } from "../database/domain-access-repository.ts";
import { HostedDomainRequiredError, NO_MAILBOX_LIMITS, type MailboxRepository } from "../database/mailbox-repository.ts";
import type { SessionRepository, SharedRole } from "../database/session-repository.ts";
import {
	SHARED_ROLES,
	SharedMailboxLimitError,
	type SharedAction,
	type SharedActivity,
	type SharedTargetKind,
	type SharedMailbox,
	type SharedMailboxRepository,
	type SharedMembership,
} from "../database/shared-mailbox-repository.ts";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import type { CreatedSession } from "../database/session-repository.ts";
import type { AccountRemover } from "./account-removal.ts";
import type { NewMailNotice, NewMailNotifier } from "./push-notifier.ts";

export class SharedMailboxError extends Error {
	readonly status: 400 | 403 | 404 | 409;

	constructor(message: string, status: 400 | 403 | 404 | 409 = 400) {
		super(message);
		this.name = "SharedMailboxError";
		this.status = status;
	}
}

export interface SharedMailboxOptions {
	repository: SharedMailboxRepository;
	accounts: AccountRepository;
	mailboxes: MailboxRepository;
	vaultKeys: VaultKeyRepository;
	sessions: SessionRepository;
	accountRemoval?: AccountRemover;
	retentionDays?: () => Promise<number>;
	log?: (message: string) => void;
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function domainOf(email: string): string {
	return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

export function isSharedRole(value: unknown): value is SharedRole {
	return typeof value === "string" && SHARED_ROLES.includes(value as SharedRole);
}

export function senderName(memberName: string, memberEmail: string, sharedName: string, sharedEmail: string): string {
	const member = (memberName.trim() || memberEmail.slice(0, memberEmail.indexOf("@"))).split(/\s+/u)[0] ?? "";
	const team = sharedName.trim() || sharedEmail.slice(0, sharedEmail.indexOf("@"));
	return `${member} from ${team}`.slice(0, 200);
}

export function sharedMailboxNotifier(repository: Pick<SharedMailboxRepository, "notifiedMembers">, push: NewMailNotifier): NewMailNotifier {
	return {
		newMail: async (notice: NewMailNotice) => {
			const members = await repository.notifiedMembers(notice.accountId).catch(() => []);
			await Promise.allSettled([push.newMail(notice), ...members.map((member) => push.newMail({ ...notice, deliverTo: member }))]);
		},
	};
}

export class SharedMailboxService {
	readonly #repository: SharedMailboxRepository;
	readonly #accounts: AccountRepository;
	readonly #mailboxes: MailboxRepository;
	readonly #vaultKeys: VaultKeyRepository;
	readonly #sessions: SessionRepository;
	readonly #accountRemoval: AccountRemover | undefined;
	readonly #retentionDays: () => Promise<number>;
	readonly #log: (message: string) => void;
	#timer: ReturnType<typeof setInterval> | undefined;

	constructor(options: SharedMailboxOptions) {
		this.#repository = options.repository;
		this.#accounts = options.accounts;
		this.#mailboxes = options.mailboxes;
		this.#vaultKeys = options.vaultKeys;
		this.#sessions = options.sessions;
		this.#accountRemoval = options.accountRemoval;
		this.#retentionDays = options.retentionDays ?? (async () => 30);
		this.#log = options.log ?? (() => undefined);
	}

	isShared(accountId: string): Promise<boolean> {
		return this.#repository.isShared(accountId);
	}

	find(accountId: string): Promise<SharedMailbox | null> {
		return this.#repository.find(accountId);
	}

	list(domainName?: string): Promise<SharedMailbox[]> {
		return this.#repository.list(domainName);
	}

	memberships(memberAccountId: string): Promise<SharedMembership[]> {
		return this.#repository.memberships(memberAccountId);
	}

	async create(input: { email: string; displayName?: string; createdBy: string; domainName?: string }): Promise<SharedMailbox> {
		if (input.domainName && domainOf(input.email) !== input.domainName.toLowerCase()) {
			throw new SharedMailboxError("The address must belong to this domain");
		}

		const vault = await createStandardVault();
		const password = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
		let account;

		try {
			account = await this.#mailboxes.create({
				email: input.email,
				authenticationPassword: password,
				vaultRegistration: vault.registration,
				limits: NO_MAILBOX_LIMITS,
				requireHostedDomain: true,
			});
		} catch (error) {
			if (error instanceof DomainAccountExistsError) {
				throw new SharedMailboxError("A mailbox with this address already exists", 409);
			}

			if (error instanceof DomainAccountLimitError) {
				throw new SharedMailboxError("This domain has reached its mailbox limit", 409);
			}

			if (error instanceof HostedDomainRequiredError || error instanceof TypeError) {
				throw new SharedMailboxError(error.message);
			}

			throw error;
		}

		try {
			await this.#vaultKeys.store(account.id, account.vaultRegistration, vault.vaultKey);
			await this.#repository.create(account.id, input.createdBy);

			if (input.displayName?.trim()) {
				await this.#accounts.setDisplayName(account.id, input.displayName);
			}
		} catch (error) {
			await this.#accountRemoval?.remove(account.id).catch(() => undefined);
			throw error;
		}

		const created = await this.#repository.find(account.id);

		if (!created) {
			throw new SharedMailboxError("The shared mailbox could not be created", 409);
		}

		return created;
	}

	async #shared(sharedAccountId: string, domainName?: string): Promise<SharedMailbox> {
		const shared = await this.#repository.find(sharedAccountId);

		if (!shared || (domainName && domainOf(shared.email) !== domainName.toLowerCase())) {
			throw new SharedMailboxError("Shared mailbox not found", 404);
		}

		return shared;
	}

	async setShowMemberName(sharedAccountId: string, show: boolean, domainName?: string): Promise<SharedMailbox> {
		await this.#shared(sharedAccountId, domainName);
		await this.#repository.setShowMemberName(sharedAccountId, show);
		return this.#shared(sharedAccountId);
	}

	async addMember(sharedAccountId: string, email: string, role: SharedRole, addedBy: string, domainName?: string): Promise<SharedMailbox> {
		const shared = await this.#shared(sharedAccountId, domainName);
		const member = await this.#accounts.findByEmail(email);

		if (!member || domainOf(member.email) !== domainOf(shared.email)) {
			throw new SharedMailboxError(`Only mailboxes on ${domainOf(shared.email)} can be members`, 404);
		}

		if (member.id === shared.accountId || (await this.#repository.isShared(member.id))) {
			throw new SharedMailboxError("A shared mailbox cannot be a member of a shared mailbox");
		}

		if ((await this.#vaultKeys.mode(member.id)) !== "standard") {
			throw new SharedMailboxError("Only standard mailboxes can open a shared mailbox");
		}

		try {
			await this.#repository.setMember(shared.accountId, member.id, role, addedBy);
		} catch (error) {
			if (error instanceof SharedMailboxLimitError) {
				throw new SharedMailboxError(error.message, 409);
			}

			throw error;
		}

		return this.#shared(sharedAccountId);
	}

	async removeMember(sharedAccountId: string, memberAccountId: string, domainName?: string): Promise<SharedMailbox> {
		await this.#shared(sharedAccountId, domainName);
		await this.#repository.removeMember(sharedAccountId, memberAccountId);
		await this.#sessions.deleteDelegated(sharedAccountId, memberAccountId);
		return this.#shared(sharedAccountId);
	}

	async openSession(memberAccountId: string, sharedAccountId: string, parentToken: string): Promise<CreatedSession> {
		const membership = (await this.#repository.memberships(memberAccountId)).find((item) => item.accountId === sharedAccountId);

		if (!membership) {
			throw new SharedMailboxError("Shared mailbox not found", 404);
		}

		const session = await this.#sessions.createDelegated(sharedAccountId, parentToken);

		if (!session) {
			throw new SharedMailboxError("Sign in to your own mailbox again first", 403);
		}

		return session;
	}

	async setNotify(memberAccountId: string, sharedAccountId: string, notify: boolean): Promise<void> {
		if (!(await this.#repository.setNotify(sharedAccountId, memberAccountId, notify))) {
			throw new SharedMailboxError("Shared mailbox not found", 404);
		}
	}

	async member(memberAccountId: string): Promise<{ email: string; displayName: string } | null> {
		const member = await this.#accounts.findById(memberAccountId);
		return member ? { email: member.email, displayName: member.displayName ?? "" } : null;
	}

	async fromName(sharedAccountId: string, memberAccountId: string, teamName?: string): Promise<string | null> {
		const shared = await this.#repository.find(sharedAccountId);
		const member = shared?.showMemberName ? await this.member(memberAccountId) : null;
		return shared && member ? senderName(member.displayName, member.email, teamName ?? shared.displayName, shared.email) : null;
	}

	async scheduledSent(sharedAccountId: string, scheduledId: string, messageId: string): Promise<void> {
		const member = await this.#repository.scheduledBy(sharedAccountId, scheduledId).catch(() => null);

		if (member) {
			await this.record(sharedAccountId, member, "sent", "message", [messageId]);
		}
	}

	async record(sharedAccountId: string, member: string, action: SharedAction, targetKind: SharedTargetKind, targets: string[]): Promise<void> {
		await this.#repository
			.record(sharedAccountId, member, action, targetKind, targets)
			.catch((error: unknown) => this.#log(`Shared mailbox activity could not be saved: ${String(error)}`));
	}

	async activity(sharedAccountId: string): Promise<{ retentionDays: number; entries: SharedActivity[] }> {
		const retentionDays = await this.#retentionDays();
		return { retentionDays, entries: await this.#repository.activity(sharedAccountId, new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)) };
	}

	async prune(): Promise<void> {
		await this.#repository.removeActivityBefore(new Date(Date.now() - (await this.#retentionDays()) * 24 * 60 * 60 * 1000));
	}

	start(): void {
		if (this.#timer) {
			return;
		}

		const run = () => void this.prune().catch((error: unknown) => this.#log(`Shared mailbox cleanup failed: ${String(error)}`));
		run();
		this.#timer = setInterval(run, PRUNE_INTERVAL_MS);
		this.#timer.unref?.();
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}
}
