import type { Context, Web } from "@rabbit-company/web";
import type { AppPasswordIdentity } from "../database/app-password-repository.ts";
import { readBlob } from "../jmap/blobs.ts";
import { RequestError, type JmapEngine } from "../jmap/core.ts";
import { pushStream, pushTypes, type JmapNotifier } from "../jmap/push.ts";
import { LIMITS, type JsonObject } from "../jmap/types.ts";
import { basicCredentials } from "./caldav.ts";

export interface JmapAuthenticator {
	authenticate(username: string, password: string): Promise<AppPasswordIdentity | null>;
}

export interface JmapRouteOptions {
	engine: JmapEngine;
	notifier: JmapNotifier;
	publicUrl: string;
	authenticator: (context: Context) => JmapAuthenticator;
	verifier: JmapAuthenticator;
	keepaliveMs?: number;
	debounceMs?: number;
	maxPushConnections?: number;
}

export const JMAP_PATHS = ["/.well-known/jmap", "/jmap/*"];
export const JMAP_EVENTS_PATH = "/jmap/eventsource";
const NO_STORE = { "Cache-Control": "no-cache, no-store, must-revalidate" };
const DOWNLOAD_HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Content-Security-Policy": "sandbox; default-src 'none'",
};

function problem(error: RequestError): Response {
	return new Response(JSON.stringify(error.problem()), { status: error.status, headers: { "Content-Type": "application/problem+json", ...NO_STORE } });
}

function plainProblem(status: number, detail: string, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify({ type: "about:blank", status, detail }), {
		status,
		headers: { "Content-Type": "application/problem+json", ...NO_STORE, ...headers },
	});
}

function json(body: JsonObject, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE } });
}

async function readLimited(request: Request, maxBytes: number): Promise<Uint8Array | null> {
	const declared = Number(request.headers.get("content-length") ?? Number.NaN);

	if (Number.isFinite(declared) && declared > maxBytes) {
		return null;
	}

	if (!request.body) {
		return new Uint8Array(0);
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	for (;;) {
		const { done, value } = await reader.read();

		if (done) {
			break;
		}

		total += value.byteLength;

		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return null;
		}

		chunks.push(value);
	}

	const body = new Uint8Array(total);
	let offset = 0;

	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return body;
}

export function registerJmapRoutes(app: Web, options: JmapRouteOptions): void {
	const { engine, notifier } = options;
	const publicUrl = new URL(options.publicUrl);
	const origin = (context: Context): string => {
		if (publicUrl.protocol === "https:") {
			return publicUrl.origin;
		}

		const url = new URL(context.req.url);
		return url.host === publicUrl.host ? publicUrl.origin : url.origin;
	};
	const signIn = async (context: Context): Promise<AppPasswordIdentity | Response> => {
		const credentials = basicCredentials(context.req);
		const identity = credentials ? await options.authenticator(context).authenticate(credentials.username, credentials.password) : null;

		return (
			identity ??
			plainProblem(401, "Sign in with the mailbox address and an app password", { "WWW-Authenticate": 'Basic realm="RabbitMail JMAP", charset="UTF-8"' })
		);
	};
	const guarded = (handler: (context: Context, identity: AppPasswordIdentity) => Promise<Response>) => async (context: Context) => {
		const identity = await signIn(context);

		if (identity instanceof Response) {
			return identity;
		}

		try {
			return await handler(context, identity);
		} catch (error) {
			if (error instanceof RequestError) {
				return problem(error);
			}

			console.error("JMAP request failed", error);
			return plainProblem(500, "The request could not be handled");
		}
	};

	app.get("/.well-known/jmap", (context) => new Response(null, { status: 307, headers: { Location: `${origin(context)}/jmap/session`, ...NO_STORE } }));

	app.get(
		"/jmap/session",
		guarded(async (context, identity) => json(engine.session(identity, origin(context)))),
	);

	app.post(
		"/jmap/api",
		guarded(async (context, identity) => {
			if (!(context.req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
				throw new RequestError(400, "notJSON", "The request must be sent as application/json");
			}

			const body = await readLimited(context.req, LIMITS.maxSizeRequest);

			if (!body) {
				throw new RequestError(400, "limit", "The request is too large", "maxSizeRequest");
			}

			let request: unknown;

			try {
				request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
			} catch {
				throw new RequestError(400, "notJSON", "The request is not valid JSON");
			}

			return json(await engine.api(identity, request));
		}),
	);

	const upload = guarded(async (context, identity) => {
		if (context.params.accountId !== identity.accountId) {
			return plainProblem(404, "The account does not exist");
		}

		const limit = Math.min(LIMITS.maxSizeUpload, engine.services.maxMessageBytes());
		const body = await readLimited(context.req, limit);

		if (!body) {
			return plainProblem(413, "The file is larger than this server accepts");
		}

		const typeValue = (context.req.headers.get("content-type") ?? "").trim();
		const type = /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+(?:\s*;[\x20-\x7e]*)?$/u.test(typeValue) ? typeValue : "application/octet-stream";
		const blobId = engine.services.uploads.put(identity.accountId, body, type);

		if (!blobId) {
			return plainProblem(429, "Too many uploads are waiting to be used. Try again later");
		}

		return json({ accountId: identity.accountId, blobId, type, size: body.byteLength }, 201);
	});

	app.post("/jmap/upload/:accountId", upload);
	app.post("/jmap/upload/:accountId/", upload);

	app.get(
		"/jmap/download/:accountId/:blobId/:name",
		guarded(async (context, identity) => {
			if (context.params.accountId !== identity.accountId) {
				return plainProblem(404, "The account does not exist");
			}

			const call = await engine.open(identity);
			const blob = await readBlob(call, context.params.blobId ?? "");

			if (!blob) {
				return plainProblem(404, "The file does not exist");
			}

			const accept = new URL(context.req.url).searchParams.get("accept") ?? "";
			const type = /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/u.test(accept) ? accept : (blob.type ?? "application/octet-stream");
			let name = "download";

			try {
				name = decodeURIComponent(context.params.name ?? "") || name;
			} catch {
				name = "download";
			}

			const safe = name.replace(/[\x00-\x1f\x7f"\\/]/gu, "_").slice(0, 200);
			return new Response(Buffer.from(blob.bytes), {
				headers: {
					...DOWNLOAD_HEADERS,
					"Content-Type": type,
					"Content-Disposition": `attachment; filename="${safe.replace(/[^\x20-\x7e]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(safe)}`,
				},
			});
		}),
	);

	app.get(
		JMAP_EVENTS_PATH,
		guarded(async (context, identity) => {
			const query = new URL(context.req.url).searchParams;
			const types = pushTypes(query.get("types"));
			const closeAfter = query.get("closeafter") ?? "no";
			const pingValue = Number(query.get("ping") ?? "0");

			if (types === undefined || !["state", "no"].includes(closeAfter) || !Number.isFinite(pingValue) || pingValue < 0) {
				return plainProblem(400, "types, closeafter or ping is not valid");
			}

			if (notifier.connections(identity.accountId) >= (options.maxPushConnections ?? 10)) {
				return plainProblem(429, "Too many open connections");
			}

			const credentials = basicCredentials(context.req);
			const call = await engine.open(identity);
			const stream = pushStream(engine, notifier, call, {
				types,
				closeAfterState: closeAfter === "state",
				pingSeconds: pingValue === 0 ? 0 : Math.min(900, Math.max(15, Math.round(pingValue))),
				keepaliveMs: options.keepaliveMs ?? 30_000,
				debounceMs: options.debounceMs ?? 250,
				stillAllowed: async () => credentials !== null && (await options.verifier.authenticate(credentials.username, credentials.password)) !== null,
				signal: context.req.signal,
			});

			return new Response(stream, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-store",
					"X-Accel-Buffering": "no",
				},
			});
		}),
	);
}
