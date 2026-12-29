import { ClusterError } from "@rabbit-company/cluster";
import type { Context, Web } from "@rabbit-company/web";
import type { ClusterView } from "../cluster/runtime.ts";
import { ClusterSetupError, type ClusterSetupState } from "../cluster/setup.ts";
import type { AdminAuthorization } from "./admin.ts";
import { requestBody } from "./auth.ts";

export interface ClusterControl {
	readonly locked: boolean;
	view(): Promise<ClusterView>;
	createJoinCode(): string;
	removeMember(id: string): Promise<void>;
	transferLeadership(id?: string): Promise<void>;
	turnOff(): Promise<void>;
}

export interface ClusterSetupControl {
	state(): Promise<ClusterSetupState>;
	turnOn(address: string): Promise<boolean>;
	join(code: string, address: string | undefined): Promise<boolean>;
}

export interface ClusterRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	confirm(context: Context, administratorId: string, password: unknown, code: unknown): Promise<Response | null>;
	audit(context: Context, actor: string, action: string): Promise<void>;
	restart: ((reason: string) => void) | undefined;
	cluster: ClusterControl | undefined;
	setup: ClusterSetupControl | undefined;
}

function fields(value: unknown, allowed: string[]): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}

	return Object.keys(value).every((key) => allowed.includes(key)) ? (value as Record<string, unknown>) : null;
}

const JOIN_CODE_SECONDS = 60 * 60;

function failure(context: Context, error: unknown): Response {
	if (!(error instanceof ClusterError)) {
		throw error;
	}

	if (error.code === "invalid") {
		return context.json({ error: error.message }, 400);
	}

	if (error.code === "not_ready" || error.code === "transferring") {
		return context.json({ error: "The cluster is busy with another change or a server does not answer. Try again in a moment" }, 409);
	}

	return context.json({ error: "The cluster could not do that right now. Try again in a moment" }, 503);
}

export function registerClusterRoutes(app: Web, services: ClusterRouteServices): void {
	app.get("/api/v1/admin/cluster", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		const cluster = services.cluster;
		const answer = cluster
			? { enabled: true, locked: cluster.locked, cluster: await cluster.view() }
			: { enabled: false, ...(services.setup && { setup: await services.setup.state() }) };
		return context.json(answer, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/cluster/enable", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = fields(await requestBody(context), ["address", "password", "code"]);

		if (!body || typeof body.address !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (services.cluster || !services.setup) {
			return context.json({ error: "The cluster is already on" }, 409);
		}

		const denied = await services.confirm(context, authorization.administrator.id, body.password, body.code);

		if (denied) {
			return denied;
		}

		try {
			const restarting = await services.setup.turnOn(body.address.trim());
			await services.audit(context, authorization.administrator.email, "Turned the cluster on");
			return context.json({ restarting }, 202, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof ClusterSetupError) {
				return context.json({ error: error.message }, error.status);
			}

			throw error;
		}
	});

	app.post("/api/v1/admin/cluster/join", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = fields(await requestBody(context), ["joinCode", "address", "password", "code"]);

		if (!body || typeof body.joinCode !== "string" || (body.address !== undefined && typeof body.address !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (services.cluster || !services.setup) {
			return context.json({ error: "This server is already part of a cluster" }, 409);
		}

		const denied = await services.confirm(context, authorization.administrator.id, body.password, body.code);

		if (denied) {
			return denied;
		}

		try {
			const restarting = await services.setup.join(body.joinCode.trim(), body.address?.trim() || undefined);
			return context.json({ restarting }, 202, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof ClusterSetupError) {
				return context.json({ error: error.message }, error.status);
			}

			throw error;
		}
	});

	app.post("/api/v1/admin/cluster/disable", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = fields(await requestBody(context), ["password", "code"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (!services.cluster) {
			return context.json({ error: "The cluster is already off" }, 409);
		}

		const denied = await services.confirm(context, authorization.administrator.id, body.password, body.code);

		if (denied) {
			return denied;
		}

		try {
			await services.cluster.turnOff();
		} catch (error) {
			if (error instanceof ClusterError && (error.code === "invalid" || error.code === "not_ready")) {
				return context.json({ error: error.message }, 409);
			}

			return failure(context, error);
		}

		await services.audit(context, authorization.administrator.email, "Turned the cluster off");
		services.restart?.("to turn the cluster off");
		return context.json({ restarting: services.restart !== undefined }, 202, { "Cache-Control": "no-store" });
	});

	if (!services.cluster) {
		return;
	}

	const cluster = services.cluster;

	app.post("/api/v1/admin/cluster/join-codes", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			return context.json({ code: cluster.createJoinCode(), expiresInSeconds: JOIN_CODE_SECONDS }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			return failure(context, error);
		}
	});

	app.delete("/api/v1/admin/cluster/members/:id", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		const id = context.params.id ?? "";
		const view = await cluster.view();

		if (!view.members.some((member) => member.id === id)) {
			return context.json({ error: "Server not found" }, 404);
		}

		try {
			await cluster.removeMember(id);
		} catch (error) {
			return failure(context, error);
		}

		return context.json({ cluster: await cluster.view() });
	});

	app.post("/api/v1/admin/cluster/leader", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = fields(await requestBody(context), ["id"]);

		if (!body || typeof body.id !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const view = await cluster.view();
		const target = view.members.find((member) => member.id === body.id);

		if (!target || target.kind !== "node") {
			return context.json({ error: "Server not found" }, 404);
		}

		if (target.self) {
			return context.json({ error: "This server already leads" }, 409);
		}

		try {
			await cluster.transferLeadership(target.id);
		} catch (error) {
			return failure(context, error);
		}

		return context.json({ leaderId: target.id });
	});
}
