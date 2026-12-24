import type { SQL } from "bun";
import type { SharedRole } from "./session-repository.ts";

export interface SharedMailboxMember {
	accountId: string;
	email: string;
	displayName: string;
	role: SharedRole;
	notify: boolean;
	addedBy: string;
	createdAt: string;
}

export interface SharedMailbox {
	accountId: string;
	email: string;
	displayName: string;
	showMemberName: boolean;
	createdBy: string;
	createdAt: string;
	members: SharedMailboxMember[];
}

export interface SharedMembership {
	accountId: string;
	email: string;
	displayName: string;
	role: SharedRole;
	notify: boolean;
	showMemberName: boolean;
}

export interface SharedActivity {
	id: string;
	member: string;
	action: SharedAction;
	targetKind: SharedTargetKind;
	target: string;
	createdAt: string;
}

export type SharedAction = "sent" | "scheduled" | "trashed" | "deleted";
export type SharedTargetKind = "record" | "message" | "scheduled";

interface MailboxRow {
	account_id: string;
	email: string;
	display_name: string | null;
	show_member_name: number | string | bigint;
	created_by: string;
	created_at: string;
}

interface MemberRow {
	shared_account_id: string;
	member_account_id: string;
	email: string;
	display_name: string | null;
	role: string;
	notify: number | string | bigint;
	added_by: string;
	created_at: string;
}

interface MembershipRow {
	account_id: string;
	email: string;
	display_name: string | null;
	role: string;
	notify: number | string | bigint;
	show_member_name: number | string | bigint;
}

interface ActivityRow {
	id: string;
	member: string;
	action: string;
	target_kind: string;
	target: string;
	created_at: string;
}

export const SHARED_ROLES: SharedRole[] = ["read", "reply", "manage"];
const MAX_MEMBERS = 100;
const ACTIONS: SharedAction[] = ["sent", "scheduled", "trashed", "deleted"];
const TARGET_KINDS: SharedTargetKind[] = ["record", "message", "scheduled"];

export class SharedMailboxLimitError extends Error {
	constructor() {
		super(`A shared mailbox can have at most ${MAX_MEMBERS} members`);
		this.name = "SharedMailboxLimitError";
	}
}

function roleOf(value: string): SharedRole {
	return SHARED_ROLES.find((role) => role === value) ?? "read";
}

function memberFromRow(row: MemberRow): SharedMailboxMember {
	return {
		accountId: row.member_account_id,
		email: row.email,
		displayName: row.display_name ?? "",
		role: roleOf(row.role),
		notify: Number(row.notify) === 1,
		addedBy: row.added_by,
		createdAt: row.created_at,
	};
}

export class SharedMailboxRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(accountId: string, createdBy: string, now = new Date()): Promise<void> {
		await this.#database`
      INSERT INTO rabbitmail_shared_mailboxes (account_id, show_member_name, created_by, created_at)
      VALUES (${accountId}, ${0}, ${createdBy.slice(0, 320)}, ${now.toISOString()})
    `;
	}

	async isShared(accountId: string): Promise<boolean> {
		const rows = await this.#database<Array<{ account_id: string }>>`
      SELECT account_id FROM rabbitmail_shared_mailboxes WHERE account_id = ${accountId} LIMIT 1
    `;
		return rows.length > 0;
	}

	async find(accountId: string): Promise<SharedMailbox | null> {
		return (await this.#list(accountId))[0] ?? null;
	}

	async list(domainName?: string): Promise<SharedMailbox[]> {
		const all = await this.#list();
		return domainName ? all.filter((mailbox) => mailbox.email.endsWith(`@${domainName}`)) : all;
	}

	async #list(accountId?: string): Promise<SharedMailbox[]> {
		const mailboxes = accountId
			? await this.#database<MailboxRow[]>`
          SELECT shared.account_id, account.email, account.display_name, shared.show_member_name, shared.created_by, shared.created_at
          FROM rabbitmail_shared_mailboxes shared
          JOIN rabbitmail_accounts account ON account.id = shared.account_id
          WHERE shared.account_id = ${accountId}
        `
			: await this.#database<MailboxRow[]>`
          SELECT shared.account_id, account.email, account.display_name, shared.show_member_name, shared.created_by, shared.created_at
          FROM rabbitmail_shared_mailboxes shared
          JOIN rabbitmail_accounts account ON account.id = shared.account_id
          ORDER BY account.email ASC
        `;

		if (mailboxes.length === 0) {
			return [];
		}

		const members = accountId
			? await this.#database<MemberRow[]>`
          SELECT member.shared_account_id, member.member_account_id, account.email, account.display_name, member.role, member.notify, member.added_by, member.created_at
          FROM rabbitmail_shared_mailbox_members member
          JOIN rabbitmail_accounts account ON account.id = member.member_account_id
          WHERE member.shared_account_id = ${accountId}
          ORDER BY account.email ASC
        `
			: await this.#database<MemberRow[]>`
          SELECT member.shared_account_id, member.member_account_id, account.email, account.display_name, member.role, member.notify, member.added_by, member.created_at
          FROM rabbitmail_shared_mailbox_members member
          JOIN rabbitmail_accounts account ON account.id = member.member_account_id
          ORDER BY account.email ASC
        `;
		return mailboxes.map((row) => ({
			accountId: row.account_id,
			email: row.email,
			displayName: row.display_name ?? "",
			showMemberName: Number(row.show_member_name) === 1,
			createdBy: row.created_by,
			createdAt: row.created_at,
			members: members.filter((member) => member.shared_account_id === row.account_id).map(memberFromRow),
		}));
	}

	async setShowMemberName(accountId: string, show: boolean): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_shared_mailboxes SET show_member_name = ${show ? 1 : 0} WHERE account_id = ${accountId}
    `;
	}

	async setMember(sharedAccountId: string, memberAccountId: string, role: SharedRole, addedBy: string, now = new Date()): Promise<boolean> {
		const updated = await this.#database`
      UPDATE rabbitmail_shared_mailbox_members SET role = ${role}
      WHERE shared_account_id = ${sharedAccountId} AND member_account_id = ${memberAccountId}
    `;

		if (updated.count > 0) {
			return false;
		}

		const counts = await this.#database<Array<{ total: number | string | bigint }>>`
      SELECT COUNT(*) AS total FROM rabbitmail_shared_mailbox_members WHERE shared_account_id = ${sharedAccountId}
    `;

		if (Number(counts[0]?.total ?? 0) >= MAX_MEMBERS) {
			throw new SharedMailboxLimitError();
		}

		await this.#database`
      INSERT INTO rabbitmail_shared_mailbox_members (shared_account_id, member_account_id, role, notify, added_by, created_at)
      VALUES (${sharedAccountId}, ${memberAccountId}, ${role}, ${1}, ${addedBy.slice(0, 320)}, ${now.toISOString()})
    `;
		return true;
	}

	async removeMember(sharedAccountId: string, memberAccountId: string): Promise<boolean> {
		const result = await this.#database`
      DELETE FROM rabbitmail_shared_mailbox_members
      WHERE shared_account_id = ${sharedAccountId} AND member_account_id = ${memberAccountId}
    `;
		return result.count > 0;
	}

	async memberships(memberAccountId: string): Promise<SharedMembership[]> {
		const rows = await this.#database<MembershipRow[]>`
      SELECT account.id AS account_id, account.email, account.display_name, member.role, member.notify, shared.show_member_name
      FROM rabbitmail_shared_mailbox_members member
      JOIN rabbitmail_shared_mailboxes shared ON shared.account_id = member.shared_account_id
      JOIN rabbitmail_accounts account ON account.id = member.shared_account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      WHERE member.member_account_id = ${memberAccountId} AND status.enabled = 1
      ORDER BY account.email ASC
    `;
		return rows.map((row) => ({
			accountId: row.account_id,
			email: row.email,
			displayName: row.display_name ?? "",
			role: roleOf(row.role),
			notify: Number(row.notify) === 1,
			showMemberName: Number(row.show_member_name) === 1,
		}));
	}

	async setNotify(sharedAccountId: string, memberAccountId: string, notify: boolean): Promise<boolean> {
		const result = await this.#database`
      UPDATE rabbitmail_shared_mailbox_members SET notify = ${notify ? 1 : 0}
      WHERE shared_account_id = ${sharedAccountId} AND member_account_id = ${memberAccountId}
    `;
		return result.count > 0;
	}

	async notifiedMembers(sharedAccountId: string): Promise<string[]> {
		const rows = await this.#database<Array<{ member_account_id: string }>>`
      SELECT member.member_account_id
      FROM rabbitmail_shared_mailbox_members member
      JOIN rabbitmail_account_status status ON status.account_id = member.member_account_id
      WHERE member.shared_account_id = ${sharedAccountId} AND member.notify = 1 AND status.enabled = 1
    `;
		return rows.map((row) => row.member_account_id);
	}

	async scheduledBy(sharedAccountId: string, scheduledId: string): Promise<string | null> {
		const rows = await this.#database<Array<{ member: string }>>`
      SELECT member FROM rabbitmail_shared_activity
      WHERE shared_account_id = ${sharedAccountId} AND action = ${"scheduled"} AND target_kind = ${"scheduled"} AND target = ${scheduledId}
      ORDER BY created_at DESC
      LIMIT 1
    `;
		return rows[0]?.member ?? null;
	}

	async record(
		sharedAccountId: string,
		member: string,
		action: SharedAction,
		targetKind: SharedTargetKind,
		targets: string[],
		now = new Date(),
	): Promise<void> {
		for (const target of targets.slice(0, 1000)) {
			await this.#database`
        INSERT INTO rabbitmail_shared_activity (id, shared_account_id, member, action, target_kind, target, created_at)
        VALUES (${crypto.randomUUID()}, ${sharedAccountId}, ${member.slice(0, 320)}, ${action}, ${targetKind}, ${target.slice(0, 255)}, ${now.toISOString()})
      `;
		}
	}

	async activity(sharedAccountId: string, since: Date, limit = 2000): Promise<SharedActivity[]> {
		const rows = await this.#database<ActivityRow[]>`
      SELECT id, member, action, target_kind, target, created_at
      FROM rabbitmail_shared_activity
      WHERE shared_account_id = ${sharedAccountId} AND created_at >= ${since.toISOString()}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}
    `;
		return rows.map((row) => ({
			id: row.id,
			member: row.member,
			action: ACTIONS.find((action) => action === row.action) ?? "sent",
			targetKind: TARGET_KINDS.find((kind) => kind === row.target_kind) ?? "record",
			target: row.target,
			createdAt: row.created_at,
		}));
	}

	async removeActivityBefore(cutoff: Date): Promise<number> {
		const result = await this.#database`
      DELETE FROM rabbitmail_shared_activity WHERE created_at < ${cutoff.toISOString()}
    `;
		return result.count;
	}
}
