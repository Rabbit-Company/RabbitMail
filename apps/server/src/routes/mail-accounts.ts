import type { Web } from "@rabbit-company/web";
import type { MailAccountRepository } from "../database/mail-account-repository.ts";
import { isConnectedFolder, type MailAccountMessageRepository } from "../database/mail-account-message-repository.ts";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import type { MailConnectionVerifier } from "../mail/connection-tester.ts";
import type { MailSender } from "../mail/smtp-sender.ts";
import { MailSyncRunningError, type MailSyncService } from "../services/mail-synchronizer.ts";
import type { SentMessageArchive } from "../services/sent-message-archive.ts";
import { SendQuotaExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "../services/quota-service.ts";
import { DEFAULT_MAX_MESSAGE_BYTES, eraseOutgoingAttachments, parseCreateMailAccount, parseUpdateMailAccount, outgoingRecipients } from "../mail/types.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";
import { readOutgoingMessage } from "./native-mail.ts";
import { mailConnectionMessage } from "../mail/connection-errors.ts";

export interface MailAccountServices {
	mailAccounts: MailAccountRepository;
	mailConnections: MailConnectionVerifier;
	mailSynchronizer?: MailSyncService;
	mailSender?: MailSender;
	sentMessages?: SentMessageArchive;
	mailUsage?: MailUsageRecorder;
	mailQuota?: SendQuotaPolicy;
	maxMessageBytes?: () => number;
	mailAccountMessages?: MailAccountMessageRepository;
	remoteChanges?: { schedule(ownerId: string, accountId: string): void };
}

const MAX_CHANGED_MESSAGES = 1000;

function messageIds(value: unknown): string[] | null {
	return Array.isArray(value) &&
		value.length > 0 &&
		value.length <= MAX_CHANGED_MESSAGES &&
		value.every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(id))
		? [...new Set(value as string[])]
		: null;
}

function flagList(value: unknown): string[] | null {
	return Array.isArray(value) && value.length <= 2 && value.every((flag) => flag === "\\Seen" || flag === "\\Flagged") ? (value as string[]) : null;
}

export function registerMailAccountRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & MailAccountServices): void {
	app.get("/api/v1/mail-accounts", async (context) => {
		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const accounts = await services.mailAccounts.list(owner.id);
		return context.json({ accounts }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/mail-accounts/messages", async (context) => {
		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const messages = services.mailAccountMessages ? await services.mailAccountMessages.states(owner.id) : [];
		return context.json({ messages }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/mail-accounts/messages/:change", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const store = services.mailAccountMessages;
		const change = context.params.change;

		if (!store || (change !== "flags" && change !== "move")) {
			return context.json({ error: "Not found" }, 404);
		}

		const body = exactRecord(await requestBody(context), change === "flags" ? ["ids", "add", "remove"] : ["ids", "folder"]);
		const ids = messageIds(body?.ids);
		let accounts: string[];

		if (!body || !ids) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (change === "flags") {
			const add = flagList(body.add);
			const remove = flagList(body.remove);

			if (!add || !remove) {
				return context.json({ error: "Only the read and starred marks can be changed" }, 400);
			}

			accounts = await store.changeFlags(owner.id, ids, add, remove);
		} else {
			if (!isConnectedFolder(body.folder)) {
				return context.json({ error: "Mail from a connected account can only be moved to Inbox, Archive, Junk or Trash" }, 400);
			}

			accounts = await store.move(owner.id, ids, body.folder);
		}

		for (const accountId of accounts) {
			services.remoteChanges?.schedule(owner.id, accountId);
		}

		return new Response(null, { status: 204 });
	});

	app.post("/api/v1/mail-accounts", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		try {
			const input = parseCreateMailAccount(await requestBody(context));
			const account = await services.mailAccounts.create(owner.id, input);
			return context.json({ account }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.post("/api/v1/mail-accounts/:id/test", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const stored = await services.mailAccounts.withCredentials(owner.id, context.params.id ?? "");

		if (!stored) {
			return context.json({ error: "Mail account not found" }, 404);
		}

		try {
			const connections = await services.mailConnections.test(stored.account, stored.credentials);
			return context.json({ connections }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			const message = error instanceof Error ? error.message.slice(0, 300) : "Mail connection test failed";
			return context.json({ error: message }, 422, { "Cache-Control": "no-store" });
		}
	});

	app.post("/api/v1/mail-accounts/:id/sync", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (!services.mailSynchronizer) {
			return context.json({ error: "Mail synchronization is unavailable" }, 503);
		}

		const stored = await services.mailAccounts.withCredentials(owner.id, context.params.id ?? "");

		if (!stored) {
			return context.json({ error: "Mail account not found" }, 404);
		}

		try {
			const result = await services.mailSynchronizer.sync(owner.id, owner.vaultRegistration, stored.account, stored.credentials);
			await services.mailAccounts.recordSync(owner.id, stored.account.id, null);
			return context.json({ result }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			const message = mailConnectionMessage(error, "IMAP", "Mail synchronization failed");

			if (!(error instanceof MailSyncRunningError)) {
				await services.mailAccounts.recordSync(owner.id, stored.account.id, message);
			}

			return context.json({ error: message }, 422, { "Cache-Control": "no-store" });
		}
	});

	app.put("/api/v1/mail-accounts/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		let input;

		try {
			input = parseUpdateMailAccount(await requestBody(context));
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		const stored = await services.mailAccounts.withCredentials(owner.id, context.params.id ?? "");

		if (!stored) {
			return context.json({ error: "Mail account not found" }, 404);
		}

		const { credentials: passwords, ...configuration } = input;

		if (passwords.imapPassword === undefined && configuration.imap.host !== stored.account.imap.host) {
			return context.json({ error: "Enter the IMAP password again for the new IMAP server" }, 400);
		}

		if (passwords.smtpPassword === undefined && configuration.smtp.host !== stored.account.smtp.host) {
			return context.json({ error: "Enter the SMTP password again for the new SMTP server" }, 400);
		}

		const credentials = {
			imapPassword: passwords.imapPassword ?? stored.credentials.imapPassword,
			smtpPassword: passwords.smtpPassword ?? stored.credentials.smtpPassword,
		};

		try {
			await services.mailConnections.test({ ...stored.account, ...configuration }, credentials);
		} catch (error) {
			const message = error instanceof Error ? error.message.slice(0, 300) : "Mail connection test failed";
			return context.json({ error: message }, 422, { "Cache-Control": "no-store" });
		}

		const account = await services.mailAccounts.update(owner.id, stored.account.id, { ...configuration, credentials });
		return account ? context.json({ account }, 200, { "Cache-Control": "no-store" }) : context.json({ error: "Mail account not found" }, 404);
	});

	app.put("/api/v1/mail-accounts/:id/sync-interval", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const minutes = exactRecord(await requestBody(context), ["minutes"])?.minutes;

		if (typeof minutes !== "number") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const account = await services.mailAccounts.setSyncInterval(owner.id, context.params.id ?? "", minutes);
			return account ? context.json({ account }, 200, { "Cache-Control": "no-store" }) : context.json({ error: "Mail account not found" }, 404);
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.post("/api/v1/mail-accounts/:id/send", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (!services.mailSender) {
			return context.json({ error: "Mail sending is unavailable" }, 503);
		}

		const stored = await services.mailAccounts.withCredentials(owner.id, context.params.id ?? "");

		if (!stored) {
			return context.json({ error: "Mail account not found" }, 404);
		}

		const read = await readOutgoingMessage(context, services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES);

		if ("error" in read) {
			return context.json({ error: read.error }, read.status);
		}

		const outgoing = read.message;

		let quotaReservation: SendQuotaReservation | undefined;

		if (services.mailQuota) {
			try {
				quotaReservation = await services.mailQuota.reserveSend(owner.id, outgoingRecipients(outgoing).length);
			} catch (error) {
				if (error instanceof SendQuotaExceededError) {
					eraseOutgoingAttachments(outgoing);
					return context.json({ error: error.message }, 429, { "Cache-Control": "no-store" });
				}

				throw error;
			}
		}

		let delivery;

		try {
			delivery = await services.mailSender.send(stored.account, stored.credentials, outgoing);
		} catch (error) {
			await quotaReservation?.cancel().catch(() => undefined);
			const message = mailConnectionMessage(error, "SMTP", "Mail delivery failed");
			return context.json({ error: message }, 422, { "Cache-Control": "no-store" });
		} finally {
			eraseOutgoingAttachments(outgoing);
		}

		let archived = false;

		if (quotaReservation) {
			await quotaReservation.settle(delivery.accepted.length).catch((error) => {
				console.error("Send quota settlement failed", error);
			});
		} else if (services.mailUsage && delivery.accepted.length > 0) {
			await services.mailUsage.recordAccepted(owner.id, delivery.accepted.length).catch(() => undefined);
		}

		try {
			if (services.sentMessages) {
				await services.sentMessages.archive(owner.id, owner.vaultRegistration, stored.account.id, delivery.raw, delivery.sentAt);
				archived = true;
			}
		} catch {
			archived = false;
		} finally {
			delivery.raw.fill(0);
		}

		return context.json(
			{
				result: {
					messageId: delivery.messageId,
					accepted: delivery.accepted,
					rejected: delivery.rejected,
					archived,
				},
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.delete("/api/v1/mail-accounts/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const deleted = await services.mailAccounts.delete(owner.id, context.params.id ?? "");
		return deleted ? new Response(null, { status: 204 }) : context.json({ error: "Mail account not found" }, 404);
	});
}
