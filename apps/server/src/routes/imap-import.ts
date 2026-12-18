import type { Context, Web } from "@rabbit-company/web";
import type { ImapImportRepository } from "../database/imap-import-repository.ts";
import { parseMailServerSettings, type MailServerSettings } from "../mail/types.ts";
import type { ImapImporter } from "../services/imap-importer.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface ImapImportServices {
	imapImports: ImapImportRepository;
	imapImporter: ImapImporter;
	sealImportPassword: (accountId: string, importId: string, password: string) => Promise<string>;
}

const noStore = { "Cache-Control": "no-store" };

export function importConnectionError(error: unknown): string {
	const failure = error as { authenticationFailed?: boolean; code?: string; message?: string; responseText?: string };

	if (failure?.authenticationFailed) {
		return "The IMAP server refused the username or password";
	}

	if (failure?.code === "ENOTFOUND" || failure?.code === "EAI_AGAIN") {
		return "The IMAP server name could not be found";
	}

	if (failure?.code === "ECONNREFUSED" || failure?.code === "ETIMEDOUT" || failure?.code === "CONNECT_TIMEOUT" || failure?.code === "GREETING_TIMEOUT") {
		return "The IMAP server could not be reached on that port";
	}

	if (/certificate|self.signed|altnames|CERT_/iu.test(`${failure?.code ?? ""} ${failure?.message ?? ""}`)) {
		return "The IMAP server's TLS certificate is not valid for that name";
	}

	if (/private|loopback|not a public/iu.test(failure?.message ?? "")) {
		return "The IMAP server must be on a public address";
	}

	return "The IMAP server could not be used";
}

export function registerImapImportRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & ImapImportServices): void {
	const account = async (context: Context, mutation: boolean, body = mutation) => {
		if (mutation && !originAllowed(context, config)) {
			return { response: context.json({ error: "Origin is not allowed" }, 403) };
		}

		if (body && !jsonRequest(context)) {
			return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
		}

		const owner = await currentAccount(context, services);
		return owner ? { owner } : { response: context.json({ error: "Authentication required" }, 401) };
	};

	const state = async (accountId: string) => {
		const settings = await services.imapImports.get(accountId);
		return {
			import: settings && {
				host: settings.host,
				port: settings.port,
				security: settings.security,
				username: settings.username,
				keepSyncing: settings.keepSyncing,
				includeJunk: settings.includeJunk,
				createdAt: settings.createdAt,
				lastStartedAt: settings.lastStartedAt,
				lastFinishedAt: settings.lastFinishedAt,
				lastStatus: services.imapImporter.running(accountId) ? "running" : settings.lastStatus,
				lastError: settings.lastError,
			},
			folders: settings ? await services.imapImports.folders(settings.id) : [],
			progress: services.imapImporter.progress(accountId),
		};
	};

	const launch = (accountId: string) => {
		services.imapImporter.start(accountId).catch((error: unknown) => console.error("IMAP import failed", error));
	};

	app.get("/api/v1/import", async (context) => {
		const { owner, response } = await account(context, false);
		return response ?? context.json(await state(owner.id), 200, noStore);
	});

	app.post("/api/v1/import", async (context) => {
		const { owner, response } = await account(context, true);

		if (response) {
			return response;
		}

		const body = exactRecord(await requestBody(context), ["server", "password", "keepSyncing", "includeJunk"]);
		let server: MailServerSettings;

		try {
			if (!body || typeof body.password !== "string" || body.password.length < 1 || body.password.length > 4096) {
				throw new TypeError("password");
			}

			if (typeof body.keepSyncing !== "boolean" || typeof body.includeJunk !== "boolean") {
				throw new TypeError("options");
			}

			server = parseMailServerSettings(body.server, "server");
		} catch {
			return context.json({ error: "Enter the IMAP server, port, security, username and password" }, 400);
		}

		if (services.imapImporter.running(owner.id)) {
			return context.json({ error: "An import is already running" }, 409);
		}

		const password = body.password as string;

		try {
			await services.imapImporter.test(server, password);
		} catch (error) {
			return context.json({ error: importConnectionError(error) }, 422);
		}

		const importId = crypto.randomUUID();
		await services.imapImports.create(owner.id, importId, server, await services.sealImportPassword(owner.id, importId, password), {
			keepSyncing: body.keepSyncing as boolean,
			includeJunk: body.includeJunk as boolean,
		});
		launch(owner.id);
		return context.json(await state(owner.id), 202, noStore);
	});

	app.post("/api/v1/import/run", async (context) => {
		const { owner, response } = await account(context, true, false);

		if (response) {
			return response;
		}

		if (!(await services.imapImports.get(owner.id))) {
			return context.json({ error: "No import is set up" }, 404);
		}

		if (services.imapImporter.running(owner.id)) {
			return context.json({ error: "An import is already running" }, 409);
		}

		launch(owner.id);
		return context.json(await state(owner.id), 202, noStore);
	});

	app.post("/api/v1/import/stop", async (context) => {
		const { owner, response } = await account(context, true, false);

		if (response) {
			return response;
		}

		services.imapImporter.cancel(owner.id);
		return context.json(await state(owner.id), 200, noStore);
	});

	app.put("/api/v1/import", async (context) => {
		const { owner, response } = await account(context, true);

		if (response) {
			return response;
		}

		const raw = await requestBody(context);
		const body =
			typeof raw === "object" &&
			raw !== null &&
			!Array.isArray(raw) &&
			Object.keys(raw).length > 0 &&
			Object.keys(raw).every((key) => key === "keepSyncing" || key === "includeJunk")
				? (raw as Record<string, unknown>)
				: null;

		if (
			!body ||
			(body.keepSyncing !== undefined && typeof body.keepSyncing !== "boolean") ||
			(body.includeJunk !== undefined && typeof body.includeJunk !== "boolean")
		) {
			return context.json({ error: "Send keepSyncing or includeJunk as true or false" }, 400);
		}

		const updated = await services.imapImports.setOptions(owner.id, {
			...(typeof body.keepSyncing === "boolean" && { keepSyncing: body.keepSyncing }),
			...(typeof body.includeJunk === "boolean" && { includeJunk: body.includeJunk }),
		});
		return updated ? context.json(await state(owner.id), 200, noStore) : context.json({ error: "No import is set up" }, 404);
	});

	app.delete("/api/v1/import", async (context) => {
		const { owner, response } = await account(context, true, false);

		if (response) {
			return response;
		}

		services.imapImporter.cancel(owner.id);
		await services.imapImports.delete(owner.id);
		return context.json(await state(owner.id), 200, noStore);
	});
}
