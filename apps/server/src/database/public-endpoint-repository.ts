import type { SQL } from "bun";
import type { EndpointCheck, EndpointName, EndpointResult, EndpointStatus } from "../services/public-endpoints.ts";

const NAMES: readonly EndpointName[] = ["mta-sts", "autoconfig", "openpgpkey", "autodiscover"];
const STATUSES: readonly EndpointStatus[] = ["ok", "unpublished", "warning", "failed"];

function results(value: string): EndpointResult[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter(
					(entry): entry is EndpointResult =>
						typeof entry === "object" &&
						entry !== null &&
						NAMES.includes((entry as EndpointResult).name) &&
						STATUSES.includes((entry as EndpointResult).status) &&
						typeof (entry as EndpointResult).host === "string" &&
						typeof (entry as EndpointResult).detail === "string",
				)
			: [];
	} catch {
		return [];
	}
}

export class PublicEndpointRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async save(domainId: string, check: EndpointCheck): Promise<void> {
		const payload = JSON.stringify(check.results.map(({ name, host, status, detail }) => ({ name, host, status, detail })));
		await this.#database.begin(async (transaction) => {
			const updated = await transaction`
        UPDATE rabbitmail_domain_endpoint_checks SET checked_at = ${check.checkedAt}, results = ${payload} WHERE domain_id = ${domainId}
      `;

			if (updated.count === 0) {
				await transaction`
          INSERT INTO rabbitmail_domain_endpoint_checks (domain_id, checked_at, results) VALUES (${domainId}, ${check.checkedAt}, ${payload})
        `;
			}
		});
	}

	async get(domainId: string): Promise<EndpointCheck | null> {
		const [row] = await this.#database<{ checked_at: string; results: string }[]>`
      SELECT checked_at, results FROM rabbitmail_domain_endpoint_checks WHERE domain_id = ${domainId}
    `;
		return row ? { checkedAt: row.checked_at, results: results(row.results) } : null;
	}
}
