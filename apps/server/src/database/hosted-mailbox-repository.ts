import type { SQL } from "bun";
import { deniedAddress } from "@rabbitmail/edge-link";
import { parseVaultRegistration, type VaultRegistration } from "@rabbitmail/protocol";

interface HostedMailboxRow {
	id: string;
	email: string;
	vault_registration: string;
}

export interface HostedMailbox {
	id: string;
	email: string;
	address: string;
	route: "mailbox" | "alias" | "role" | "catch-all";
	alias?: string;
	vaultRegistration: VaultRegistration;
}

interface HostedSenderRow {
	id: string;
	email: string;
	display_name: string;
	domain_id: string;
	domain_name: string;
}

export interface HostedSender {
	id: string;
	email: string;
	displayName: string;
	domainId: string;
	domainName: string;
}

interface HostedDomainRow {
	id: string;
}

const ROLE_ADDRESSES = new Set(["postmaster", "abuse"]);

function normalizeRecipient(value: string): string | null {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || email.includes(" ") || !/^[^@]+@[^@]+$/u.test(email)) {
		return null;
	}

	return email;
}

export function withoutTag(email: string): string | null {
	const at = email.lastIndexOf("@");
	const plus = email.indexOf("+");

	if (plus <= 0 || plus > at) {
		return null;
	}

	return `${email.slice(0, plus)}${email.slice(at)}`;
}

export class HostedMailboxRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async findDeliverable(emailValue: string): Promise<HostedMailbox | null> {
		const email = normalizeRecipient(emailValue);

		if (!email) {
			return null;
		}

		const at = email.lastIndexOf("@");
		const primary = await this.#primaryDomain(email.slice(at + 1));
		const target = primary ? `${email.slice(0, at)}@${primary}` : email;
		const found = (await this.#named(target)) ?? (await this.#named(withoutTag(target)));
		const catchAll = found ? undefined : await this.#catchAllMailbox(target);
		const row = found?.row ?? catchAll;

		if (!row) {
			return null;
		}

		return {
			id: row.id,
			email: row.email,
			address: email,
			route: found?.route ?? "catch-all",
			...(found?.route === "alias" && { alias: found.address }),
			vaultRegistration: parseVaultRegistration(JSON.parse(row.vault_registration)),
		};
	}

	async #named(email: string | null): Promise<{ row: HostedMailboxRow; route: "mailbox" | "alias" | "role"; address: string } | null> {
		if (!email) {
			return null;
		}

		const rows = await this.#database<HostedMailboxRow[]>`
      SELECT account.id, account.email, account.vault_registration
      FROM rabbitmail_accounts account
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      JOIN rabbitmail_domain_accounts member ON member.account_id = account.id
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = member.domain_id
      WHERE account.email = ${email}
        AND status.enabled = 1
        AND hosted_domain.verified_at IS NOT NULL
      LIMIT 1
    `;

		if (rows[0]) {
			return { row: rows[0], route: "mailbox", address: email };
		}

		const alias = await this.#aliasMailbox(email);

		if (alias) {
			return { row: alias, route: "alias", address: email };
		}

		const role = await this.#roleMailbox(email);
		return role ? { row: role, route: "role", address: email } : null;
	}

	async #primaryDomain(name: string): Promise<string | null> {
		const rows = await this.#database<Array<{ name: string }>>`
      SELECT hosted_domain.name
      FROM rabbitmail_alternative_domains alternative
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = alternative.domain_id
      WHERE alternative.name = ${name}
        AND alternative.verified_at IS NOT NULL
      LIMIT 1
    `;
		return rows[0]?.name ?? null;
	}

	async #aliasMailbox(email: string): Promise<HostedMailboxRow | undefined> {
		const rows = await this.#database<HostedMailboxRow[]>`
      SELECT account.id, account.email, account.vault_registration
      FROM rabbitmail_aliases alias
      JOIN rabbitmail_accounts account ON account.id = alias.account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = alias.domain_id
      WHERE alias.address = ${email}
        AND alias.enabled = 1
        AND status.enabled = 1
        AND hosted_domain.verified_at IS NOT NULL
      LIMIT 1
    `;
		return rows[0];
	}

	async #catchAllMailbox(email: string): Promise<HostedMailboxRow | undefined> {
		const base = withoutTag(email) ?? email;
		const claimed = await this.#database`
      SELECT id FROM rabbitmail_accounts WHERE email IN (${email}, ${base})
      UNION ALL
      SELECT address FROM rabbitmail_aliases WHERE address IN (${email}, ${base})
      UNION ALL
      SELECT address FROM rabbitmail_retired_addresses WHERE address IN (${email}, ${base})
    `;

		if (claimed.length > 0) {
			return undefined;
		}

		const rows = await this.#database<HostedMailboxRow[]>`
      SELECT account.id, account.email, account.vault_registration
      FROM rabbitmail_catch_all catch_all
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = catch_all.domain_id
      JOIN rabbitmail_accounts account ON account.id = catch_all.account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      WHERE hosted_domain.name = ${email.slice(email.lastIndexOf("@") + 1)}
        AND hosted_domain.verified_at IS NOT NULL
        AND status.enabled = 1
      LIMIT 1
    `;
		return rows[0];
	}

	async recordAliasDelivery(address: string, at: Date): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_aliases
      SET received_count = received_count + 1, last_received_at = ${at.toISOString()}
      WHERE address = ${address}
    `;
	}

	async recordRefusal(emailValue: string): Promise<void> {
		const email = normalizeRecipient(emailValue);

		if (!email) {
			return;
		}

		const at = email.lastIndexOf("@");
		const primary = await this.#primaryDomain(email.slice(at + 1));
		const target = primary ? `${email.slice(0, at)}@${primary}` : email;
		const candidates = [target, withoutTag(target)].filter((value): value is string => Boolean(value));

		for (const address of candidates) {
			const result = await this.#database`
        UPDATE rabbitmail_aliases SET refused_count = refused_count + 1 WHERE address = ${address} AND enabled = 0
      `;

			if (result.count > 0) {
				return;
			}
		}
	}

	async deliverableAddresses(): Promise<string[]> {
		const accounts = await this.#database<Array<{ email: string }>>`
      SELECT account.email
      FROM rabbitmail_accounts account
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      JOIN rabbitmail_domain_accounts member ON member.account_id = account.id
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = member.domain_id
      WHERE status.enabled = 1 AND hosted_domain.verified_at IS NOT NULL
    `;
		const domains = await this.#database<Array<{ name: string }>>`
      SELECT DISTINCT hosted_domain.name
      FROM rabbitmail_domains hosted_domain
      JOIN rabbitmail_domain_managers manager ON manager.domain_id = hosted_domain.id
      JOIN rabbitmail_account_status status ON status.account_id = manager.account_id
      WHERE hosted_domain.verified_at IS NOT NULL AND status.enabled = 1
    `;
		const aliases = await this.#database<Array<{ address: string }>>`
      SELECT alias.address
      FROM rabbitmail_aliases alias
      JOIN rabbitmail_account_status status ON status.account_id = alias.account_id
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = alias.domain_id
      WHERE alias.enabled = 1 AND status.enabled = 1 AND hosted_domain.verified_at IS NOT NULL
    `;
		const catchAll = await this.#database<Array<{ name: string }>>`
      SELECT hosted_domain.name
      FROM rabbitmail_catch_all catch_all
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = catch_all.domain_id
      JOIN rabbitmail_account_status status ON status.account_id = catch_all.account_id
      WHERE status.enabled = 1 AND hosted_domain.verified_at IS NOT NULL
    `;
		const alternatives = await this.#database<Array<{ name: string; primary_name: string }>>`
      SELECT alternative.name, hosted_domain.name AS primary_name
      FROM rabbitmail_alternative_domains alternative
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = alternative.domain_id
      WHERE alternative.verified_at IS NOT NULL AND hosted_domain.verified_at IS NOT NULL
    `;
		const catchAllDomains = new Set(catchAll.map((row) => row.name.toLowerCase()));
		const refused =
			catchAllDomains.size === 0
				? []
				: await this.#database<Array<{ address: string }>>`
      SELECT address FROM rabbitmail_aliases WHERE enabled = 0
      UNION
      SELECT address FROM rabbitmail_retired_addresses
    `;
		const addresses = [
			...refused
				.map((row) => row.address.toLowerCase())
				.filter((address) => catchAllDomains.has(address.slice(address.lastIndexOf("@") + 1)))
				.map(deniedAddress),
			...accounts.map((row) => row.email.toLowerCase()),
			...aliases.map((row) => row.address.toLowerCase()),
			...catchAll.map((row) => `*@${row.name.toLowerCase()}`),
			...domains.flatMap((row) => [...ROLE_ADDRESSES].map((role) => `${role}@${row.name.toLowerCase()}`)),
		];
		const extra: string[] = [];

		for (const alternative of alternatives) {
			const suffix = `@${alternative.primary_name.toLowerCase()}`;

			for (const address of addresses) {
				if (address.endsWith(suffix)) {
					extra.push(`${address.slice(0, -suffix.length)}@${alternative.name.toLowerCase()}`);
				}
			}
		}

		return [...new Set([...addresses, ...extra])];
	}

	async #roleMailbox(email: string): Promise<HostedMailboxRow | undefined> {
		const at = email.lastIndexOf("@");

		if (!ROLE_ADDRESSES.has(email.slice(0, at))) {
			return undefined;
		}

		const rows = await this.#database<HostedMailboxRow[]>`
      SELECT account.id, account.email, account.vault_registration
      FROM rabbitmail_domains hosted_domain
      JOIN rabbitmail_domain_managers manager ON manager.domain_id = hosted_domain.id
      JOIN rabbitmail_accounts account ON account.id = manager.account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      WHERE hosted_domain.name = ${email.slice(at + 1)}
        AND hosted_domain.verified_at IS NOT NULL
        AND status.enabled = 1
      ORDER BY manager.created_at ASC, account.id ASC
      LIMIT 1
    `;
		return rows[0];
	}

	async findSender(accountId: string, from?: string): Promise<HostedSender | null> {
		const primary = await this.#primarySender(accountId);
		const address = from?.trim().toLowerCase();

		if (!primary || !address || address === primary.email) {
			return primary;
		}

		const rows = await this.#database<Array<{ address: string; domain_id: string; domain_name: string }>>`
      SELECT alias.address, hosted_domain.id AS domain_id, hosted_domain.name AS domain_name
      FROM rabbitmail_aliases alias
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = alias.domain_id
      WHERE alias.account_id = ${accountId} AND alias.address = ${address} AND alias.enabled = 1 AND hosted_domain.verified_at IS NOT NULL
      LIMIT 1
    `;
		const alias = rows[0];
		return alias && alias.address.endsWith(`@${alias.domain_name}`)
			? { id: primary.id, email: alias.address, displayName: primary.displayName, domainId: alias.domain_id, domainName: alias.domain_name }
			: null;
	}

	async #primarySender(accountId: string): Promise<HostedSender | null> {
		const rows = await this.#database<HostedSenderRow[]>`
		SELECT account.id, account.email, account.display_name,
             hosted_domain.id AS domain_id, hosted_domain.name AS domain_name
      FROM rabbitmail_accounts account
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      JOIN rabbitmail_domain_accounts member ON member.account_id = account.id
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = member.domain_id
      WHERE account.id = ${accountId}
        AND status.enabled = 1
        AND hosted_domain.verified_at IS NOT NULL
      LIMIT 1
    `;
		const row = rows[0];

		if (!row || !row.email.endsWith(`@${row.domain_name}`)) {
			return null;
		}

		return {
			id: row.id,
			email: row.email,
			displayName: row.display_name,
			domainId: row.domain_id,
			domainName: row.domain_name,
		};
	}

	async hostsDomain(domainName: string): Promise<boolean> {
		const rows = await this.#database<HostedDomainRow[]>`
      SELECT id
      FROM rabbitmail_domains
      WHERE name = ${domainName.toLowerCase()} AND verified_at IS NOT NULL
      LIMIT 1
    `;
		return rows.length > 0;
	}
}
