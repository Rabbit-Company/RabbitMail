import type { Context, Web } from "@rabbit-company/web";
import { MailRoutingError, type AliasRepository, type AutoReplyRepository, type ForwardingRepository } from "../database/mail-routing-repository.ts";
import type { NativeMailSubmitter } from "../services/outbound-mail.ts";
import { SendQuotaExceededError, SendRateExceededError, type SendQuotaPolicy } from "../services/quota-service.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface MailRoutingServices {
	aliases: AliasRepository;
	forwarding: ForwardingRepository;
	autoReplies: AutoReplyRepository;
	outboundMail?: NativeMailSubmitter;
	mailQuota?: SendQuotaPolicy;
}

const noStore = { "Cache-Control": "no-store" };

export function registerMailRoutingRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & MailRoutingServices): void {
	const account = async (context: Context, mutation: boolean) => {
		if (mutation && !originAllowed(context, config)) {
			return { response: context.json({ error: "Origin is not allowed" }, 403) };
		}

		if (mutation && context.req.method !== "DELETE" && !jsonRequest(context)) {
			return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return { response: context.json({ error: "Authentication required" }, 401) };
		}

		if (mutation && !(await services.outboundMail?.senderFor(owner.id))) {
			return { response: context.json({ error: "Forwarding and auto-replies need a mailbox on a verified domain with sending turned on" }, 403) };
		}

		return { owner };
	};

	const state = async (accountId: string, email: string) => ({
		addresses: [email, ...(await services.aliases.sendingAddresses(accountId))],
		available: Boolean(await services.outboundMail?.senderFor(accountId)),
		forwarding: await services.forwarding.get(accountId),
		autoReply: await services.autoReplies.get(accountId),
	});

	app.get("/api/v1/mail-rules", async (context) => {
		const { owner, response } = await account(context, false);
		return response ?? context.json(await state(owner.id, owner.email), 200, noStore);
	});

	app.post("/api/v1/mail-rules/forwarding", async (context) => {
		const { owner, response } = await account(context, true);

		if (response) {
			return response;
		}

		const body = exactRecord(await requestBody(context), ["target"]);

		if (!body || typeof body.target !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		let requested;
		let reservation;

		try {
			const target = body.target.trim().toLowerCase();

			if (target === owner.email || (await services.aliases.list(owner.id)).some((alias) => alias.address === target)) {
				throw new MailRoutingError("Mail cannot be forwarded to the same mailbox");
			}

			reservation = await services.mailQuota?.reserveSend(owner.id, 1);
			requested = await services.forwarding.request(owner.id, body.target);
		} catch (error) {
			await reservation?.cancel().catch(() => undefined);

			if (error instanceof MailRoutingError) {
				return context.json({ error: error.message }, 400);
			}

			if (error instanceof SendQuotaExceededError || error instanceof SendRateExceededError) {
				return context.json({ error: error.message }, 429);
			}

			throw error;
		}

		try {
			await services.outboundMail!.submit(owner.id, {
				to: [requested.target],
				subject: `Confirm forwarding from ${owner.email}`,
				text: [
					`${owner.email} asked to forward its incoming mail to this address.`,
					"",
					`If you agree, give them this code: ${requested.code.slice(0, 4)} ${requested.code.slice(4)}`,
					"",
					"The code is valid for 24 hours. If you did not expect this message, ignore it and nothing will be forwarded.",
				].join("\n"),
				headers: { "Auto-Submitted": "auto-generated" },
			});
			await reservation?.settle(1).catch(() => undefined);
		} catch (error) {
			await reservation?.cancel().catch(() => undefined);
			await services.forwarding.remove(owner.id);
			console.error("Forwarding confirmation could not be sent", error);
			return context.json({ error: "The confirmation message could not be sent" }, 502);
		}

		return context.json(await state(owner.id, owner.email), 202, noStore);
	});

	app.post("/api/v1/mail-rules/forwarding/confirm", async (context) => {
		const { owner, response } = await account(context, true);

		if (response) {
			return response;
		}

		const body = exactRecord(await requestBody(context), ["code"]);

		if (!body || typeof body.code !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const result = await services.forwarding.confirm(owner.id, body.code);
		const errors = {
			invalid: [400, "The code is incorrect"],
			expired: [400, "The code has expired. Ask for a new one"],
			locked: [429, "Too many incorrect codes. Ask for a new one"],
			missing: [404, "No forwarding is waiting for a code"],
		} as const;

		if (result !== "verified") {
			const [status, error] = errors[result];
			return context.json({ error }, status);
		}

		return context.json(await state(owner.id, owner.email), 200, noStore);
	});

	app.delete("/api/v1/mail-rules/forwarding", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		await services.forwarding.remove(owner.id);
		return context.json(await state(owner.id, owner.email), 200, noStore);
	});

	app.put("/api/v1/mail-rules/auto-reply", async (context) => {
		const { owner, response } = await account(context, true);

		if (response) {
			return response;
		}

		try {
			await services.autoReplies.save(owner.id, await requestBody(context));
		} catch (error) {
			if (error instanceof MailRoutingError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		return context.json(await state(owner.id, owner.email), 200, noStore);
	});
}
