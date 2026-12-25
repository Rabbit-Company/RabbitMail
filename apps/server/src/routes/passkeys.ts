import type { Context, Web } from "@rabbit-company/web";
import { normalizePasskeyLabel, passkeyView, type Passkey, type PasskeyOwner } from "../database/passkey-repository.ts";
import { PasskeyError, type PasskeyService } from "../services/passkeys.ts";
import { exactRecord, requestBody } from "./auth.ts";

const NO_STORE = { "Cache-Control": "no-store" };

type Gate<T> = (context: Context) => Promise<{ owner: T; response?: never } | { owner?: never; response: Response }>;

export interface PasskeyRouteServices<T> {
	prefix: "/api/v1/auth/passkeys" | "/api/v1/admin/passkeys";
	kind: PasskeyOwner["kind"];
	passkeys: PasskeyService;
	signedIn: Gate<T>;
	signedInMutation: (context: Context, json: boolean) => ReturnType<Gate<T>>;
	ownerOf(owner: T): PasskeyOwner;
	names(owner: T): { name: string; displayName: string };
	confirmIdentity(context: Context, owner: T): Promise<Response | null>;
	preflight(context: Context): Response | null;
	resolve(passkey: Passkey): Promise<T | null>;
	completeSignIn(context: Context, owner: T): Promise<Response>;
	failedSignIn(context: Context, owner: T): Promise<void> | void;
	added?(context: Context, owner: T, passkey: Passkey): Promise<void> | void;
}

function failure(context: Context, error: unknown): Response {
	if (error instanceof PasskeyError) {
		return context.json({ error: error.message }, error.status as 400, NO_STORE);
	}

	throw error;
}

export function registerPasskeyRoutes<T>(app: Web, services: PasskeyRouteServices<T>): void {
	const { prefix, passkeys } = services;
	const origin = (context: Context) => context.req.headers.get("origin");
	const list = async (owner: T) => (await passkeys.repository.list(services.ownerOf(owner))).map(passkeyView);

	app.get(prefix, async (context) => {
		const signedIn = await services.signedIn(context);

		if (signedIn.response) {
			return signedIn.response;
		}

		return context.json({ passkeys: await list(signedIn.owner) }, 200, NO_STORE);
	});

	app.post(`${prefix}/options`, async (context) => {
		const signedIn = await services.signedInMutation(context, true);

		if (signedIn.response) {
			return signedIn.response;
		}

		const denied = await services.confirmIdentity(context, signedIn.owner);

		if (denied) {
			return denied;
		}

		try {
			const { name, displayName } = services.names(signedIn.owner);
			return context.json({ options: await passkeys.registrationOptions(services.ownerOf(signedIn.owner), origin(context), name, displayName) }, 200, NO_STORE);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.post(prefix, async (context) => {
		const signedIn = await services.signedInMutation(context, true);

		if (signedIn.response) {
			return signedIn.response;
		}

		const body = exactRecord(await requestBody(context), ["label", "credential"]);
		const label = normalizePasskeyLabel(body?.label);

		if (!body || !label) {
			return context.json({ error: "Name the passkey in up to 64 characters" }, 400);
		}

		try {
			const passkey = await passkeys.register(services.ownerOf(signedIn.owner), origin(context), body.credential, label);
			await services.added?.(context, signedIn.owner, passkey);
			return context.json({ passkey: passkeyView(passkey), passkeys: await list(signedIn.owner) }, 201, NO_STORE);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.delete(`${prefix}/:id`, async (context) => {
		const signedIn = await services.signedInMutation(context, false);

		if (signedIn.response) {
			return signedIn.response;
		}

		const removed = await passkeys.repository.remove(services.ownerOf(signedIn.owner), context.params.id ?? "");

		if (!removed) {
			return context.json({ error: "Passkey not found" }, 404);
		}

		return context.json({ removed: passkeyView(removed), passkeys: await list(signedIn.owner) }, 200, NO_STORE);
	});

	app.post(`${prefix}/sign-in/options`, async (context) => {
		const rejected = services.preflight(context);

		if (rejected) {
			return rejected;
		}

		try {
			return context.json({ options: passkeys.signInOptions(services.kind, origin(context)) }, 200, NO_STORE);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.post(`${prefix}/sign-in`, async (context) => {
		const rejected = services.preflight(context);

		if (rejected) {
			return rejected;
		}

		const body = exactRecord(await requestBody(context), ["credential"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const { passkey, verified } = await passkeys.signIn(services.kind, origin(context), body.credential);
			const owner = await services.resolve(passkey);

			if (!owner) {
				return context.json({ error: "This passkey cannot sign in" }, 401, NO_STORE);
			}

			if (!verified) {
				await services.failedSignIn(context, owner);
				return context.json({ error: "The passkey could not be verified" }, 401, NO_STORE);
			}

			return await services.completeSignIn(context, owner);
		} catch (error) {
			return failure(context, error);
		}
	});
}
