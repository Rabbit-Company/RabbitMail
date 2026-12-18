import type { SQL } from "bun";
import { DomainAlreadyExistsError, normalizeDomain, token } from "./domain-repository.ts";

interface AlternativeDomainRow {
	name: string;
	domain_id: string;
	verification_token: string;
	verified_at: string | null;
	created_at: string;
}

export interface AlternativeDomain {
	name: string;
	domainId: string;
	verificationToken: string;
	verifiedAt: string | null;
	createdAt: string;
}

export const MAX_ALTERNATIVE_DOMAINS = 50;

export class AlternativeDomainLimitError extends Error {
	constructor() {
		super(`A domain can have at most ${MAX_ALTERNATIVE_DOMAINS} alternative domains`);
		this.name = "AlternativeDomainLimitError";
	}
}

function fromRow(row: AlternativeDomainRow): AlternativeDomain {
	return {
		name: row.name,
		domainId: row.domain_id,
		verificationToken: row.verification_token,
		verifiedAt: row.verified_at,
		createdAt: row.created_at,
	};
}

export class AlternativeDomainRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(domainId: string): Promise<AlternativeDomain[]> {
		const rows = await this.#database<AlternativeDomainRow[]>`
      SELECT name, domain_id, verification_token, verified_at, created_at
      FROM rabbitmail_alternative_domains
      WHERE domain_id = ${domainId}
      ORDER BY name ASC
    `;
		return rows.map(fromRow);
	}

	async find(domainId: string, name: string): Promise<AlternativeDomain | null> {
		const rows = await this.#database<AlternativeDomainRow[]>`
      SELECT name, domain_id, verification_token, verified_at, created_at
      FROM rabbitmail_alternative_domains
      WHERE domain_id = ${domainId} AND name = ${name.trim().toLowerCase()}
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async add(domainId: string, name: string, now = new Date()): Promise<AlternativeDomain> {
		const normalized = normalizeDomain(name);
		const alternative: AlternativeDomain = {
			name: normalized,
			domainId,
			verificationToken: token(),
			verifiedAt: null,
			createdAt: now.toISOString(),
		};

		await this.#database.begin(async (transaction) => {
			const taken = await transaction`
        SELECT name FROM rabbitmail_domains WHERE name = ${normalized}
        UNION ALL
        SELECT name FROM rabbitmail_alternative_domains WHERE name = ${normalized}
      `;

			if (taken.length > 0) {
				throw new DomainAlreadyExistsError();
			}

			const [count] = await transaction<Array<{ total: number | bigint | string }>>`
        SELECT COUNT(*) AS total FROM rabbitmail_alternative_domains WHERE domain_id = ${domainId}
      `;

			if (Number(count?.total ?? 0) >= MAX_ALTERNATIVE_DOMAINS) {
				throw new AlternativeDomainLimitError();
			}

			await transaction`
        INSERT INTO rabbitmail_alternative_domains (name, domain_id, verification_token, verified_at, created_at)
        VALUES (${alternative.name}, ${domainId}, ${alternative.verificationToken}, ${null}, ${alternative.createdAt})
      `;
		});

		return alternative;
	}

	async markVerified(domainId: string, name: string, now = new Date()): Promise<AlternativeDomain | null> {
		const current = await this.find(domainId, name);

		if (!current) {
			return null;
		}

		const verifiedAt = current.verifiedAt ?? now.toISOString();
		await this.#database`
      UPDATE rabbitmail_alternative_domains SET verified_at = ${verifiedAt}
      WHERE domain_id = ${domainId} AND name = ${current.name}
    `;
		return { ...current, verifiedAt };
	}

	async remove(domainId: string, name: string): Promise<boolean> {
		const current = await this.find(domainId, name);

		if (!current) {
			return false;
		}

		await this.#database`DELETE FROM rabbitmail_alternative_domains WHERE domain_id = ${domainId} AND name = ${current.name}`;
		return true;
	}
}
