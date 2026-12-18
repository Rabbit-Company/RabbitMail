import type { Context, Web } from "@rabbit-company/web";
import type { MailApps, MailAppsView } from "../services/mail-apps.ts";
import type { AdminAuthorization } from "./admin.ts";

export interface MailAppsRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	mailApps: MailApps;
	ownCertificateExpiresAt: () => string | null;
}

export function registerMailAppsRoutes(app: Web, services: MailAppsRouteServices): void {
	const view = (): MailAppsView => ({
		host: services.mailApps.host,
		defaultHost: services.mailApps.defaultHost,
		certificate: services.mailApps.certificateStatus(),
		ownCertificateExpiresAt: services.ownCertificateExpiresAt(),
	});

	app.get("/api/v1/admin/mail-apps", async (context) => {
		const authorization = await services.authorize(context);
		return authorization.response ?? context.json({ mailApps: view() }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/mail-apps/certificate", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.mailApps.retryCertificate()) {
			return context.json({ error: "Automatic certificates are turned off" }, 409);
		}

		return context.json({ mailApps: view() }, 202);
	});
}

export function registerCertificateChallengeRoute(app: Web, mailApps: MailApps): void {
	app.get("/.well-known/acme-challenge/:token", (context) => {
		const answer = mailApps.challengeResponse(context.params.token ?? "");
		return answer
			? new Response(answer, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } })
			: new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
	});
}
