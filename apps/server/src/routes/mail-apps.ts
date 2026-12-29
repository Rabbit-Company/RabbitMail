import type { Context, Web } from "@rabbit-company/web";
import type { MailApps, MailAppsView } from "../services/mail-apps.ts";
import type { WebCertificates, WebCertificateView } from "../services/web-certificates.ts";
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

export interface WebCertificateRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	webCertificates: WebCertificates | undefined;
}

export function registerWebCertificateRoutes(app: Web, services: WebCertificateRouteServices): void {
	const view = (): { enabled: boolean; certificates: WebCertificateView[] } => ({
		enabled: services.webCertificates !== undefined,
		certificates: services.webCertificates?.status() ?? [],
	});

	app.get("/api/v1/admin/web-certificates", async (context) => {
		const authorization = await services.authorize(context);
		return authorization.response ?? context.json({ webCertificates: view() }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/web-certificates/retry", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.webCertificates) {
			return context.json({ error: "Built-in HTTPS is turned off" }, 409);
		}

		await services.webCertificates.retry();
		return context.json({ webCertificates: view() }, 202);
	});
}

export function registerCertificateChallengeRoute(app: Web, mailApps: MailApps | undefined, webCertificates?: WebCertificates): void {
	app.get("/.well-known/acme-challenge/:token", (context) => {
		const token = context.params.token ?? "";
		const answer = mailApps?.challengeResponse(token) ?? webCertificates?.challengeResponse(token) ?? null;
		return answer
			? new Response(answer, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } })
			: new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
	});
}
