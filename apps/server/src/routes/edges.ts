import type { Context, Web } from "@rabbit-company/web";
import { EdgeProbeError, edgeLinkUrl, probeEdge, validPairingCode } from "@rabbitmail/edge-link";
import { EdgeExistsError, EMPTY_EDGE_TRAFFIC, type EdgeRepository } from "../database/edge-repository.ts";
import type { EdgeManager } from "../services/edge-manager.ts";
import { ACTIVITY_PERIODS } from "../database/admin-repository.ts";
import type { AdminAuthorization } from "./admin.ts";
import { exactRecord, requestBody } from "./auth.ts";

export interface EdgeRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	edges: EdgeRepository;
	manager: EdgeManager;
	outboundMailAvailable: boolean;
	probe?: typeof probeEdge;
}

function monthStart(now = new Date()): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
}

export function registerEdgeRoutes(app: Web, services: EdgeRouteServices): void {
	const probe = services.probe ?? probeEdge;
	const settingsView = () => ({
		outboundAvailable: services.outboundMailAvailable,
		sendThroughEdges: services.manager.sendThroughEdges,
		holdMail: services.manager.holdMail,
	});

	app.get("/api/v1/admin/edges", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		const traffic = await services.edges.traffic(monthStart());
		const edges = (await services.edges.list()).map((edge) => ({
			...edge,
			status: services.manager.status(edge.id),
			lastConnectionAt: services.manager.lastConnectionAt(edge.id),
			trafficThisMonth: traffic.get(edge.id) ?? EMPTY_EDGE_TRAFFIC,
		}));
		return context.json({ edges, settings: settingsView() }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/admin/edges/settings", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["sendThroughEdges", "holdMail"]);

		if (!body || typeof body.sendThroughEdges !== "boolean" || typeof body.holdMail !== "boolean") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (body.sendThroughEdges && !services.outboundMailAvailable) {
			return context.json({ error: "Outgoing mail is turned off on this server" }, 409);
		}

		await services.manager.updateSettings({ sendThroughEdges: body.sendThroughEdges, holdMail: body.holdMail });
		return context.json({ settings: settingsView() });
	});

	app.post("/api/v1/admin/edges", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["name", "address", "pairingCode"]);

		if (!body || typeof body.name !== "string" || typeof body.address !== "string" || typeof body.pairingCode !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const name = body.name.trim();
		const pairingCode = body.pairingCode.trim();

		if (name.length > 100 || /[\r\n\0]/u.test(name)) {
			return context.json({ error: "Name must be at most 100 characters on one line" }, 400);
		}

		if (!validPairingCode(pairingCode)) {
			return context.json({ error: "Pairing code must start with rme_ as the edge server printed it" }, 400);
		}

		let address: string;

		try {
			address = edgeLinkUrl(body.address).toString();
		} catch (error) {
			return context.json({ error: error instanceof TypeError ? error.message : "Address is invalid" }, 400);
		}

		try {
			const found = await probe(address, pairingCode);
			const edge = await services.edges.create({
				name: name || found.hostname,
				address,
				hostname: found.hostname,
				pairingCode,
			});
			services.manager.connect(edge, pairingCode);
			return context.json({ edge: { ...edge, status: services.manager.status(edge.id) } }, 201);
		} catch (error) {
			if (error instanceof EdgeProbeError) {
				return context.json({ error: error.message }, 422);
			}

			if (error instanceof EdgeExistsError) {
				return context.json({ error: error.message }, 409);
			}

			throw error;
		}
	});

	app.delete("/api/v1/admin/edges/:id", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		const id = context.params.id ?? "";
		services.manager.disconnect(id);

		if (!(await services.edges.remove(id))) {
			return context.json({ error: "Edge server not found" }, 404);
		}

		return new Response(null, { status: 204 });
	});

	app.get("/api/v1/admin/edges/:id/activity", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		const days = Number(new URL(context.req.url).searchParams.get("days") ?? "30");

		if (!ACTIVITY_PERIODS.includes(days as (typeof ACTIVITY_PERIODS)[number])) {
			return context.json({ error: `Period must be one of ${ACTIVITY_PERIODS.join(", ")} days` }, 400);
		}

		if (!(await services.edges.find(context.params.id ?? ""))) {
			return context.json({ error: "Edge server not found" }, 404);
		}

		await services.manager.flush();
		return context.json(
			{
				activity: await services.edges.activity(context.params.id ?? "", days),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});
}
