import type { MtaStsSettingsRepository } from "../database/transport-security-repository.ts";
import type { EdgeManager } from "../services/edge-manager.ts";
import type { Context, Web } from "@rabbit-company/web";
import type { Account } from "../database/account-repository.ts";
import type { DomainRepository } from "../database/domain-repository.ts";
import type { DkimKeyProvider } from "../database/dkim-key-repository.ts";
import { InvalidLicenseKeyError, type LicenseRepository } from "../database/license-repository.ts";
import { buildDomainDnsGuide, type DomainDnsVerifier } from "../services/domain-dns.ts";
import {
	DomainAccountExistsError,
	DomainAccountLimitError,
	DomainInvitationExistsError,
	DomainManagerRequiredError,
	DomainMailboxProtectedError,
	InvalidDomainLicenseError,
	type DomainAccessRepository,
} from "../database/domain-access-repository.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface DomainPortalServices extends AuthServices {
	edgeManager?: EdgeManager;
	domainAccess: DomainAccessRepository;
	licenses: LicenseRepository;
	domains: DomainRepository;
	domainDns: DomainDnsVerifier;
	dkimKeys?: DkimKeyProvider;
	mtaStsSettings?: MtaStsSettingsRepository;
}

export interface DomainPortalConfig extends AuthRouteConfig {
	mailPublicIpv4?: string;
	mailPublicIpv6?: string;
	mailHostname?: string;
	mailAppHost?: () => string;
	nativeMailAvailable?: boolean;
	outboundMailAvailable?: boolean;
	imapPublicPort?: number | null;
	submissionPublicPort?: number | null;
	submissionTlsPublicPort?: number | null;
}

type AccountAuthorization = { account: Account; response?: never } | { account?: never; response: Response };

async function authorize(context: Context, services: DomainPortalServices): Promise<AccountAuthorization> {
	const account = await currentAccount(context, services);
	return account ? { account } : { response: context.json({ error: "Authentication required" }, 401) };
}

function domainView(domain: Awaited<ReturnType<DomainAccessRepository["managedDomains"]>>[number]) {
	return {
		id: domain.id,
		name: domain.name,
		verifiedAt: domain.verifiedAt,
		maxAccounts: domain.maxAccounts,
		storageLimitBytes: domain.storageLimitBytes,
		monthlySendLimit: domain.monthlySendLimit,
		createdAt: domain.createdAt,
	};
}

function dnsOptions(config: DomainPortalConfig, services: DomainPortalServices) {
	const edgeHosts = services.edgeManager?.hostnames() ?? [];
	return {
		...config,
		...(config.mailAppHost && { mailAppHostname: config.mailAppHost() }),
		edgeHosts,
		sendThroughEdges: services.edgeManager?.sendThroughEdges ?? false,
		nativeMailAvailable: Boolean(config.nativeMailAvailable || (edgeHosts.length > 0 && config.outboundMailAvailable)),
	};
}

export function registerDomainPortalRoutes(app: Web, config: DomainPortalConfig, services: DomainPortalServices): void {
	app.get("/api/v1/licenses/entitlements", async (context) => {
		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const entitlements = await services.licenses.entitlements(authorization.account.id);
		return context.json({ entitlements }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/licenses/redeem", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["licenseKey"]);

		if (!body || typeof body.licenseKey !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const license = await services.licenses.redeem(body.licenseKey.trim(), authorization.account.id);
			const entitlements = await services.licenses.entitlements(authorization.account.id);
			return context.json({ license, entitlements }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof InvalidLicenseKeyError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/domains", async (context) => {
		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const domains = await services.domainAccess.managedDomains(authorization.account.id);
		return context.json({ domains: domains.map(domainView) }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/domain-manager-invitations/redeem", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["invitationCode"]);

		if (!body || typeof body.invitationCode !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const domain = await services.domainAccess.redeem(body.invitationCode, authorization.account.id);
			return context.json({ domain: domainView(domain) }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainAccountLimitError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof InvalidDomainLicenseError || error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/domains/:id/accounts", async (context) => {
		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			const accounts = await services.domainAccess.listAccounts(context.params.id ?? "", authorization.account.id);
			return context.json({ accounts }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			throw error;
		}
	});

	app.get("/api/v1/domains/:id/dns", async (context) => {
		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const domainId = context.params.id ?? "";

		if (!(await services.domainAccess.isManager(domainId, authorization.account.id))) {
			return context.json({ error: "Domain manager access is required" }, 403);
		}

		const domain = await services.domains.findById(domainId);

		if (!domain) {
			return context.json({ error: "Domain not found" }, 404);
		}

		return context.json(
			{
				domain: domainView(domain),
				dns: await buildDomainDnsGuide(domain, dnsOptions(config, services), services.dkimKeys, services.mtaStsSettings),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.post("/api/v1/domains/:id/verify", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const domainId = context.params.id ?? "";

		if (!(await services.domainAccess.isManager(domainId, authorization.account.id))) {
			return context.json({ error: "Domain manager access is required" }, 403);
		}

		const domain = await services.domains.findById(domainId);

		if (!domain) {
			return context.json({ error: "Domain not found" }, 404);
		}

		const verified = await services.domainDns.verifyOwnership(domain);

		if (!verified) {
			return context.json(
				{
					error: "Domain ownership record was not found",
					dns: await buildDomainDnsGuide(domain, dnsOptions(config, services), services.dkimKeys, services.mtaStsSettings),
				},
				422,
			);
		}

		const updated = await services.domains.markVerified(domain.id);

		if (!updated) {
			return context.json({ error: "Domain not found" }, 404);
		}

		return context.json(
			{
				domain: domainView(updated),
				dns: await buildDomainDnsGuide(updated, dnsOptions(config, services), services.dkimKeys, services.mtaStsSettings),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.get("/api/v1/domains/:id/usage", async (context) => {
		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			const usage = await services.domainAccess.usage(context.params.id ?? "", authorization.account.id);
			return context.json({ usage }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			throw error;
		}
	});

	app.post("/api/v1/domains/:id/accounts", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["email", "authenticationPassword", "vaultRegistration"]);

		if (!body || typeof body.email !== "string" || typeof body.authenticationPassword !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const account = await services.domainAccess.createAccount(context.params.id ?? "", authorization.account.id, {
				email: body.email,
				authenticationPassword: body.authenticationPassword,
				vaultRegistration: body.vaultRegistration,
			});
			return context.json(
				{
					account: {
						id: account.id,
						email: account.email,
						createdAt: account.createdAt,
						updatedAt: account.updatedAt,
					},
				},
				201,
				{ "Cache-Control": "no-store" },
			);
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof DomainAccountLimitError || error instanceof DomainAccountExistsError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.put("/api/v1/domains/:id/accounts/:accountId/status", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["enabled"]);

		if (!body || typeof body.enabled !== "boolean") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const account = await services.domainAccess.setAccountEnabled(
				context.params.id ?? "",
				authorization.account.id,
				context.params.accountId ?? "",
				body.enabled,
			);

			if (!body.enabled) {
				await services.sessions.deleteForAccount(account.id);
			}

			return context.json({ account }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof DomainMailboxProtectedError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 404);
			}

			throw error;
		}
	});

	app.put("/api/v1/domains/:id/accounts/:accountId/limits", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["storageLimitBytes", "monthlySendLimit"]);

		if (
			!body ||
			(body.storageLimitBytes !== null && typeof body.storageLimitBytes !== "number") ||
			(body.monthlySendLimit !== null && typeof body.monthlySendLimit !== "number")
		) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const account = await services.domainAccess.setAccountLimits(
				context.params.id ?? "",
				authorization.account.id,
				context.params.accountId ?? "",
				body.storageLimitBytes,
				body.monthlySendLimit,
			);
			return context.json({ account }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof TypeError) {
				const status = error.message === "Mailbox account not found" ? 404 : 400;
				return context.json({ error: error.message }, status);
			}

			throw error;
		}
	});

	app.get("/api/v1/domains/:id/invitations", async (context) => {
		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			const invitations = await services.domainAccess.listInvitations(context.params.id ?? "", authorization.account.id);
			return context.json({ invitations }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			throw error;
		}
	});

	app.post("/api/v1/domains/:id/invitations", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		const value = await requestBody(context);
		const body = exactRecord(value, ["email", "validDays", "storageLimitBytes", "monthlySendLimit"]) ?? exactRecord(value, ["email", "validDays"]);

		if (
			!body ||
			typeof body.email !== "string" ||
			typeof body.validDays !== "number" ||
			(body.storageLimitBytes !== undefined && body.storageLimitBytes !== null && typeof body.storageLimitBytes !== "number") ||
			(body.monthlySendLimit !== undefined && body.monthlySendLimit !== null && typeof body.monthlySendLimit !== "number")
		) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const invitation = await services.domainAccess.createInvitation(
				context.params.id ?? "",
				authorization.account.id,
				body.email,
				body.validDays,
				(body.storageLimitBytes as number | null | undefined) ?? null,
				(body.monthlySendLimit as number | null | undefined) ?? null,
			);
			return context.json({ invitation }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof DomainAccountLimitError || error instanceof DomainAccountExistsError || error instanceof DomainInvitationExistsError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.delete("/api/v1/domains/:id/invitations/:invitationId", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorize(context, services);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			const revoked = await services.domainAccess.revokeInvitation(context.params.id ?? "", authorization.account.id, context.params.invitationId ?? "");

			if (!revoked) {
				return context.json({ error: "Unused invitation not found" }, 404);
			}

			return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof DomainManagerRequiredError) {
				return context.json({ error: error.message }, 403);
			}

			throw error;
		}
	});
}
