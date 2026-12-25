import type { Context, Web } from "@rabbit-company/web";
import { Registry } from "@rabbit-company/openmetrics-client";
import { METRIC_GROUPS, metricGroups } from "../database/metrics-settings-repository.ts";
import type { MetricsService, MetricsView } from "../services/metrics.ts";
import type { AdminAuthorization } from "./admin.ts";
import { exactRecord, requestBody } from "./auth.ts";

export interface MetricsAdminServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	metrics: MetricsService;
}

const FIELDS = ["enabled", "requireToken", "groups"] as const;
const NO_STORE = { "Cache-Control": "no-store" };

function body(view: MetricsView, token: string | null = null) {
	return { metrics: view, groups: METRIC_GROUPS, ...(token && { token }) };
}

export function registerMetricsEndpoint(app: Web, metrics: MetricsService): void {
	app.get("/metrics", async (context) => {
		const access = await metrics.access(context.req.headers.get("authorization"));

		if (access === "disabled") {
			return context.json({ error: "Not found" }, 404, NO_STORE);
		}

		if (access === "unauthorized") {
			return context.json({ error: "A valid metrics token is required" }, 401, { ...NO_STORE, "WWW-Authenticate": 'Bearer realm="metrics"' });
		}

		return new Response(await metrics.render(), {
			status: 200,
			headers: { "Content-Type": Registry.contentType, ...NO_STORE, "X-Content-Type-Options": "nosniff" },
		});
	});
}

export function registerMetricsAdminRoutes(app: Web, services: MetricsAdminServices): void {
	app.get("/api/v1/admin/metrics", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(body(services.metrics.view()), 200, NO_STORE);
	});

	app.put("/api/v1/admin/metrics", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const record = exactRecord(await requestBody(context), FIELDS);
		const groups = metricGroups(record?.groups);

		if (!record || typeof record.enabled !== "boolean" || typeof record.requireToken !== "boolean" || !groups) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const { view, token } = await services.metrics.update({ enabled: record.enabled, requireToken: record.requireToken, groups });
		return context.json(body(view, token), 200, NO_STORE);
	});

	app.post("/api/v1/admin/metrics/token", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		const { view, token } = await services.metrics.createToken();
		return context.json(body(view, token), 200, NO_STORE);
	});
}
