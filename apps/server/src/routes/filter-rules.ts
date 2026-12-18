import type { Web } from "@rabbit-company/web";
import type { FilterRuleRepository } from "../database/filter-rule-repository.ts";
import { FilterRuleError, MAX_FILTER_RULES, parseFilterRules } from "../services/filter-rules.ts";
import {
	currentAccount,
	exactRecord,
	jsonRequest,
	limitedRequestBody,
	originAllowed,
	BODY_TOO_LARGE,
	type AuthRouteConfig,
	type AuthServices,
} from "./auth.ts";

export interface FilterRuleServices {
	filterRules: FilterRuleRepository;
}

const noStore = { "Cache-Control": "no-store" };

export function registerFilterRuleRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & FilterRuleServices): void {
	app.get("/api/v1/filter-rules", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ rules: await services.filterRules.get(account.id), limit: MAX_FILTER_RULES }, 200, noStore);
	});

	app.put("/api/v1/filter-rules", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const value = await limitedRequestBody(context, 256 * 1024);

		if (value === BODY_TOO_LARGE) {
			return context.json({ error: "Too many rules" }, 413);
		}

		const body = exactRecord(value, ["rules"]);

		try {
			const rules = parseFilterRules(body?.rules);
			await services.filterRules.set(account.id, rules);
			return context.json({ rules, limit: MAX_FILTER_RULES }, 200, noStore);
		} catch (error) {
			if (error instanceof FilterRuleError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});
}
