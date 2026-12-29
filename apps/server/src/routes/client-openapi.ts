import type { Web } from "@rabbit-company/web";
import { API_KEY_EXPIRY_DAYS, type ApiKeyScope } from "../database/api-key-repository.ts";
import { registerApiReferenceRoute } from "./api-docs.ts";
import { array, boolean, input, integer, nullable, object, ref, string, time, webhookOperation, type Schema } from "./openapi.ts";

export interface ClientOperation {
	method: "GET" | "POST" | "PATCH" | "DELETE";
	path: string;
	scope: ApiKeyScope;
	tag: string;
	summary: string;
	description?: string;
	query?: Array<{ name: string; schema: Schema; description: string; required?: boolean }>;
	headers?: Array<{ name: string; schema: Schema; description: string }>;
	body?: Schema;
	status?: number;
	response?: Schema | null;
	download?: string;
	errors?: Record<string, string>;
	resend?: boolean;
}

const recordId = string({ pattern: "^[A-Za-z0-9_-]{43}$", description: "Message id" });
const trackingId = string({ format: "uuid" });
const addressOrList = { oneOf: [string(), array(string(), { maxItems: 50 })] };
const cursor = string({ description: "The next value of the previous page" });
const dateQuery = [
	{ name: "since", schema: time, description: "Only mail that arrived at or after this time" },
	{ name: "until", schema: time, description: "Only mail that arrived before this time" },
];
const resendBody: Schema = { type: "object", description: "A Resend email object. See the Resend documentation for its fields" };

export const CLIENT_API_TAGS = [
	{ name: "Sending", description: "Send mail from the mailbox and follow or change scheduled messages. Needs the send scope" },
	{
		name: "Resend compatible",
		description:
			"The same endpoints and fields as Resend under /api/resend, so Resend SDKs work by changing the base URL. Errors use Resend's format. Needs the send scope",
	},
	{ name: "Mail", description: "Read and file the mail of a standard mailbox. Zero-access mailboxes refuse these requests. Needs mail:read or mail:write" },
	{
		name: "Suppression list",
		description:
			"Addresses the sending API no longer sends to, because their mailbox does not exist or the recipient reported a message as unwanted. Needs the send scope",
	},
	{ name: "Aliases", description: "Create private aliases and turn them off. Needs the aliases scope" },
	{ name: "Webhooks", description: "Register addresses that RabbitMail calls when mail is delivered or arrives. Needs the webhooks scope" },
];

export const CLIENT_API_OPERATIONS: readonly ClientOperation[] = [
	{
		method: "POST",
		path: "/api/v1/emails",
		scope: "send",
		tag: "Sending",
		summary: "Send a message now or at a set time",
		description:
			"from must be the mailbox or one of its aliases and is the mailbox when left out. Messages count toward the sending limits and a copy is saved in Sent. With scheduledAt the message waits on the server and the answer is 201 instead of 202. Recipients on the suppression list are left out and named in rejected.",
		headers: [
			{
				name: "Idempotency-Key",
				schema: string({ maxLength: 256 }),
				description: "Repeat a request safely. The same key returns the first answer for 24 hours",
			},
		],
		body: ref("SendRequest"),
		status: 202,
		response: ref("SendResult"),
		errors: {
			"409": "A request with this Idempotency-Key is still running",
			"413": "The message is too large",
			"422": "This Idempotency-Key was used for a different request, or every recipient is on the suppression list",
		},
	},
	{
		method: "GET",
		path: "/api/v1/emails/:id",
		scope: "send",
		tag: "Sending",
		summary: "Show a scheduled message or the delivery of a sent one",
		response: { oneOf: [ref("ScheduledEmail"), ref("SentEmail")] },
	},
	{
		method: "PATCH",
		path: "/api/v1/emails/:id",
		scope: "send",
		tag: "Sending",
		summary: "Move a scheduled message to another time",
		body: input({ scheduledAt: time }),
		response: ref("ScheduledEmail"),
		errors: { "409": "The message was already sent" },
	},
	{
		method: "DELETE",
		path: "/api/v1/emails/:id",
		scope: "send",
		tag: "Sending",
		summary: "Cancel a scheduled message",
		status: 204,
		response: null,
		errors: { "409": "The message was already sent" },
	},
	{
		method: "POST",
		path: "/api/resend/emails",
		scope: "send",
		tag: "Resend compatible",
		summary: "Send a message as Resend does",
		body: resendBody,
		response: object({ id: string() }),
		resend: true,
	},
	{
		method: "POST",
		path: "/api/resend/emails/batch",
		scope: "send",
		tag: "Resend compatible",
		summary: "Send up to 100 messages",
		headers: [
			{
				name: "x-batch-validation",
				schema: string({ enum: ["strict", "permissive"] }),
				description: "permissive sends the valid messages and lists the others",
			},
		],
		body: array(resendBody, { maxItems: 100 }),
		response: object({ data: array(object({ id: string() })) }),
		resend: true,
	},
	{
		method: "GET",
		path: "/api/resend/emails/:id",
		scope: "send",
		tag: "Resend compatible",
		summary: "Show a message with its last event",
		response: resendBody,
		resend: true,
	},
	{
		method: "PATCH",
		path: "/api/resend/emails/:id",
		scope: "send",
		tag: "Resend compatible",
		summary: "Move a scheduled message",
		body: object({ scheduled_at: string() }),
		response: object({ object: { const: "email" }, id: string() }),
		resend: true,
	},
	{
		method: "POST",
		path: "/api/resend/emails/:id/cancel",
		scope: "send",
		tag: "Resend compatible",
		summary: "Cancel a scheduled message",
		response: object({ object: { const: "email" }, id: string() }),
		resend: true,
	},
	{
		method: "GET",
		path: "/api/v1/mail/folders",
		scope: "mail:read",
		tag: "Mail",
		summary: "List folders with their message counts",
		response: object({ folders: array(ref("MailFolder")), starred: object({ total: integer(), unread: integer() }) }),
	},
	{
		method: "GET",
		path: "/api/v1/mail/messages",
		scope: "mail:read",
		tag: "Mail",
		summary: "List the messages of a folder, a label or the starred ones, newest first",
		description: "Send one of folder, label or starred. Without any the inbox is listed. Pass next as before to get the following page.",
		query: [
			{ name: "folder", schema: string({ default: "INBOX" }), description: "A folder name from the folder list" },
			{ name: "label", schema: string(), description: "A label keyword, such as $label1, across every folder except Trash and Junk" },
			{ name: "starred", schema: { const: "true" }, description: "Starred messages across every folder except Trash and Junk" },
			{ name: "limit", schema: integer({ minimum: 1, maximum: 100, default: 50 }), description: "Messages per page" },
			{ name: "before", schema: cursor, description: "Continue after the previous page" },
			...dateQuery,
		],
		response: object({
			messages: array(ref("MailListItem")),
			next: nullable(string({ description: "Pass as before to get the next page. null on the last page" })),
		}),
	},
	{
		method: "GET",
		path: "/api/v1/mail/search",
		scope: "mail:read",
		tag: "Mail",
		summary: "Search every folder",
		description:
			"Searches the subject, addresses, text and attachment names, newest first, about 2,000 messages or five seconds at a time. Words are all required, can be limited with from:, to: and subject:, and quotes search for a phrase. Pass next as offset to continue.",
		query: [
			{ name: "q", schema: string({ minLength: 1, maxLength: 500 }), description: "What to search for", required: true },
			{ name: "offset", schema: integer({ minimum: 0 }), description: "Continue where the previous page stopped" },
		],
		response: object({
			messages: array(ref("MailListItem")),
			next: nullable(integer({ description: "Pass as offset to search further. null when every message was searched" })),
			scanned: integer({ description: "Messages looked at for this page" }),
		}),
		errors: { "503": "Search is unavailable on this server" },
	},
	{
		method: "GET",
		path: "/api/v1/mail/messages/:id",
		scope: "mail:read",
		tag: "Mail",
		summary: "Open a message with its text, HTML and attachment list",
		description: "html is the message as it was sent. Treat it as untrusted and sanitize it before showing it in a browser.",
		response: object({ message: ref("MailMessage") }),
	},
	{
		method: "GET",
		path: "/api/v1/mail/messages/:id/raw",
		scope: "mail:read",
		tag: "Mail",
		summary: "Download the original message as .eml",
		download: "message/rfc822",
	},
	{
		method: "GET",
		path: "/api/v1/mail/messages/:id/attachments/:index",
		scope: "mail:read",
		tag: "Mail",
		summary: "Download an attachment by its index in the message",
		download: "application/octet-stream",
	},
	{
		method: "PATCH",
		path: "/api/v1/mail/messages/:id",
		scope: "mail:write",
		tag: "Mail",
		summary: "Mark a message read or starred, move it or change its labels",
		body: input(
			{
				read: boolean,
				starred: boolean,
				folder: string({ description: "Move the message to this folder" }),
				addLabels: array(string(), { maxItems: 50 }),
				removeLabels: array(string(), { maxItems: 50 }),
			},
			["read", "starred", "folder", "addLabels", "removeLabels"],
		),
		response: object({ message: ref("MailListItem") }),
	},
	{
		method: "DELETE",
		path: "/api/v1/mail/messages/:id",
		scope: "mail:write",
		tag: "Mail",
		summary: "Move a message to Trash, or delete it for good when it is already there",
		response: object({ id: recordId, result: string({ enum: ["trash", "deleted"] }) }),
	},
	{
		method: "PATCH",
		path: "/api/v1/mail/messages",
		scope: "mail:write",
		tag: "Mail",
		summary: "Change up to 500 messages at once",
		description: "Takes the same changes as one message. Ids that are not found are listed in missing and the rest are changed.",
		body: input(
			{
				ids: array(recordId, { minItems: 1, maxItems: 500 }),
				read: boolean,
				starred: boolean,
				folder: string({ description: "Move the messages to this folder" }),
				addLabels: array(string(), { maxItems: 50 }),
				removeLabels: array(string(), { maxItems: 50 }),
			},
			["read", "starred", "folder", "addLabels", "removeLabels"],
		),
		response: object({ updated: array(recordId), missing: array(recordId) }),
	},
	{
		method: "POST",
		path: "/api/v1/mail/messages/delete",
		scope: "mail:write",
		tag: "Mail",
		summary: "Delete up to 500 messages at once",
		description: "Messages only in Trash are deleted for good and the others are moved to Trash.",
		body: input({ ids: array(recordId, { minItems: 1, maxItems: 500 }) }),
		response: object({ trash: array(recordId), deleted: array(recordId), missing: array(recordId) }),
	},
	{
		method: "GET",
		path: "/api/v1/aliases",
		scope: "aliases",
		tag: "Aliases",
		summary: "List the mailbox's aliases and the domains that allow private aliases",
		response: ref("AliasList"),
	},
	{
		method: "POST",
		path: "/api/v1/aliases",
		scope: "aliases",
		tag: "Aliases",
		summary: "Create a private alias with a random address",
		description: "A mailbox can have 100 aliases and create 20 an hour.",
		body: input({ domain: string(), prefix: string({ description: "Letters before the random part, such as shop" }) }, ["domain", "prefix"]),
		status: 201,
		response: { allOf: [ref("AliasList"), object({ created: ref("Alias") })] },
		errors: { "429": "Too many aliases created this hour" },
	},
	{
		method: "PATCH",
		path: "/api/v1/aliases/:address",
		scope: "aliases",
		tag: "Aliases",
		summary: "Turn an alias on or off",
		body: input({ enabled: boolean }),
		response: ref("AliasList"),
	},
	{
		method: "DELETE",
		path: "/api/v1/aliases/:address",
		scope: "aliases",
		tag: "Aliases",
		summary: "Delete a private alias",
		response: ref("AliasList"),
	},
	{
		method: "GET",
		path: "/api/v1/suppressions",
		scope: "send",
		tag: "Suppression list",
		summary: "List suppressed addresses",
		description: "Newest first.",
		query: [
			{ name: "search", schema: string({ maxLength: 320 }), description: "Only addresses that contain this text" },
			{ name: "limit", schema: integer({ minimum: 1, maximum: 500 }), description: "Addresses on a page, 100 when left out" },
			{ name: "offset", schema: integer({ minimum: 0 }), description: "Addresses to skip" },
		],
		response: object({ suppressions: array(ref("Suppression")), total: integer({ minimum: 0 }) }),
	},
	{
		method: "POST",
		path: "/api/v1/suppressions",
		scope: "send",
		tag: "Suppression list",
		summary: "Suppress an address",
		description: "For addresses that unsubscribed elsewhere. The answer is 200 when the address was on the list already.",
		body: input({ email: string({ format: "email" }) }),
		status: 201,
		response: object({ suppression: ref("Suppression") }),
		errors: { "409": "The mailbox already holds 100,000 suppressed addresses" },
	},
	{
		method: "DELETE",
		path: "/api/v1/suppressions/:email",
		scope: "send",
		tag: "Suppression list",
		summary: "Send to an address again",
		status: 204,
		response: null,
	},
	{
		method: "GET",
		path: "/api/v1/reputation",
		scope: "send",
		tag: "Suppression list",
		summary: "Show the bounce and complaint rates of the last seven days",
		description: "Counts mail sent through the API. Receiving servers start to distrust a sender above 1% hard bounces or 0.3% complaints.",
		response: ref("Reputation"),
	},
	{
		method: "GET",
		path: "/api/v1/webhooks",
		scope: "webhooks",
		tag: "Webhooks",
		summary: "List webhooks",
		response: object({ webhooks: array(ref("Webhook")) }),
	},
	{
		method: "POST",
		path: "/api/v1/webhooks",
		scope: "webhooks",
		tag: "Webhooks",
		summary: "Add a webhook",
		description: "The answer holds the signing secret once. A mailbox can have five webhooks.",
		body: input(
			{ url: string({ format: "uri", pattern: "^https://" }), events: array(string({ enum: ["delivery", "received"] }), { minItems: 1, maxItems: 2 }) },
			["events"],
		),
		status: 201,
		response: object({ webhook: { allOf: [ref("Webhook"), object({ secret: string({ pattern: "^whsec_" }) })] } }),
		errors: { "409": "The mailbox already has five webhooks" },
	},
	{
		method: "POST",
		path: "/api/v1/webhooks/:id/test",
		scope: "webhooks",
		tag: "Webhooks",
		summary: "Send a webhook.test event now",
		response: object({ ok: boolean, result: string() }),
	},
	{
		method: "DELETE",
		path: "/api/v1/webhooks/:id",
		scope: "webhooks",
		tag: "Webhooks",
		summary: "Remove a webhook",
		status: 204,
		response: null,
	},
];

const address = object({ name: string(), address: string({ format: "email" }) });

const schemas: Record<string, Schema> = {
	Error: object({ error: string() }),
	ResendError: object({ statusCode: integer(), name: string(), message: string() }),
	Address: address,
	SendRequest: input(
		{
			from: string({ description: "The mailbox or an alias, optionally as Name <address>" }),
			to: addressOrList,
			cc: addressOrList,
			bcc: addressOrList,
			replyTo: addressOrList,
			subject: string({ maxLength: 998 }),
			text: string(),
			html: string(),
			headers: {
				type: "object",
				additionalProperties: string(),
				description:
					"Up to 20 X- headers or List-Unsubscribe, List-Unsubscribe-Post, List-Id, List-Help, Feedback-ID, CFBL-Address, CFBL-Feedback-ID, Auto-Submitted and Precedence. In-Reply-To and References are read as inReplyTo and references",
			},
			inReplyTo: string({
				description: "Message-ID of the message this answers, with or without angle brackets. Mail apps then show the reply in the same conversation",
			}),
			references: {
				oneOf: [array(string(), { maxItems: 50 }), string()],
				description: "Message-IDs of the conversation, oldest first, as a list or separated by spaces. Without it the inReplyTo value is used",
			},
			attachments: array(
				input({ filename: string(), content: string({ contentEncoding: "base64" }), contentType: string(), contentId: string() }, ["contentType", "contentId"]),
			),
			scheduledAt: time,
		},
		["from", "cc", "bcc", "replyTo", "text", "html", "headers", "inReplyTo", "references", "attachments", "scheduledAt"],
	),
	SendResult: {
		oneOf: [
			object({ id: trackingId, messageId: string(), status: { const: "queued" }, accepted: array(string()), rejected: array(string()) }),
			object({ id: trackingId, status: { const: "scheduled" }, scheduledAt: time }),
		],
	},
	ScheduledEmail: object({
		id: trackingId,
		status: string({ enum: ["scheduled", "sending", "failed"] }),
		scheduledAt: time,
		error: nullable(string()),
		from: nullable(string()),
		to: array(string()),
		cc: array(string()),
		bcc: array(string()),
		subject: string(),
	}),
	SentEmail: object({
		id: trackingId,
		status: string({ enum: ["queued", "deferred", "delivered", "partially_delivered", "bounced"] }),
		messageId: string(),
		createdAt: time,
		recipients: array(
			object({
				email: string({ format: "email" }),
				status: string({ enum: ["queued", "deferred", "delivered", "bounced", "suppressed", "complained"] }),
				attempts: integer(),
				detail: nullable(string()),
				updatedAt: time,
			}),
		),
	}),
	MailFolder: object({ name: string(), specialUse: nullable(string()), total: integer(), unread: integer() }),
	MailListItem: object({
		id: recordId,
		folder: string({ description: "The folder the message is in. A message filed twice lists every folder in folders" }),
		folders: array(string()),
		flags: array(string()),
		read: boolean,
		starred: boolean,
		answered: boolean,
		labels: array(string()),
		receivedAt: time,
		size: integer(),
		from: nullable(ref("Address")),
		to: array(string()),
		cc: array(string()),
		replyTo: nullable(string()),
		subject: string(),
		date: nullable(time),
		preview: string(),
		messageId: nullable(string()),
		inReplyTo: nullable(string()),
		attachments: array(object({ filename: string(), size: integer() })),
	}),
	MailMessage: object({
		id: recordId,
		folder: string(),
		folders: array(string()),
		flags: array(string()),
		read: boolean,
		starred: boolean,
		answered: boolean,
		labels: array(string()),
		receivedAt: time,
		size: integer(),
		from: nullable(ref("Address")),
		to: array(ref("Address")),
		cc: array(ref("Address")),
		bcc: array(ref("Address")),
		replyTo: array(ref("Address")),
		subject: string(),
		date: nullable(time),
		messageId: nullable(string()),
		inReplyTo: nullable(string()),
		references: array(string()),
		text: nullable(string()),
		html: nullable(string()),
		attachments: array(
			object({ index: integer(), filename: string(), contentType: string(), size: integer(), inline: boolean, contentId: nullable(string()) }),
		),
	}),
	Alias: object({
		address: string({ format: "email" }),
		createdAt: time,
		createdBy: string({ enum: ["admin", "user"] }),
		enabled: boolean,
		note: nullable({ type: "object", description: "A note the app encrypted for the mailbox owner" }),
		received: integer(),
		refused: integer(),
		lastReceivedAt: nullable(time),
	}),
	AliasList: object({ aliases: array(ref("Alias")), domains: array(string()), limit: integer() }),
	Webhook: object({
		id: string({ format: "uuid" }),
		url: string({ format: "uri" }),
		events: array(string({ enum: ["delivery", "received"] })),
		createdAt: time,
		lastAttemptAt: nullable(time),
		lastResult: nullable(string()),
	}),
	Suppression: object({
		email: string({ format: "email" }),
		reason: string({ enum: ["bounce", "complaint", "manual"] }),
		detail: nullable(string()),
		createdAt: time,
	}),
	Reputation: object({
		days: integer({ minimum: 1 }),
		sent: integer({ minimum: 0, description: "Recipients a receiving server answered for" }),
		delivered: integer({ minimum: 0 }),
		bounced: integer({ minimum: 0 }),
		hardBounced: integer({ minimum: 0, description: "Bounces because the mailbox does not exist" }),
		complained: integer({ minimum: 0 }),
		suppressed: integer({ minimum: 0, description: "Recipients left out because they were on the suppression list" }),
		hardBounceRate: { type: "number", minimum: 0, maximum: 1 },
		complaintRate: { type: "number", minimum: 0, maximum: 1 },
		hardBounceRateLimit: { type: "number", description: "The hard bounce rate above which the administrator is warned" },
		complaintRateLimit: { type: "number", description: "The complaint rate above which the administrator is warned" },
	}),
	DeliveryEvent: object({
		type: string({ enum: ["email.delivered", "email.delivery_delayed", "email.bounced", "email.suppressed", "email.complained"] }),
		timestamp: time,
		data: object({ id: trackingId, messageId: string(), to: string({ format: "email" }), attempts: integer(), detail: string() }, ["detail"]),
	}),
	ReceivedEvent: object({
		type: { const: "email.received" },
		timestamp: time,
		data: object({
			id: string({ description: "The queue id the sending server got" }),
			mailId: recordId,
			mailbox: string({ format: "email" }),
			recipient: string({ format: "email" }),
			sender: string(),
			folder: string(),
			junk: boolean,
			size: integer(),
			receivedAt: time,
			zeroAccess: boolean,
			message: nullable(
				object({
					from: nullable(ref("Address")),
					to: array(ref("Address")),
					cc: array(ref("Address")),
					replyTo: array(ref("Address")),
					subject: string(),
					date: nullable(time),
					messageId: nullable(string()),
					text: string({ maxLength: 16000 }),
					textTruncated: boolean,
					attachments: array(object({ filename: string(), contentType: string(), size: integer() })),
				}),
			),
		}),
	}),
	TestEvent: object({ type: { const: "webhook.test" }, timestamp: time, data: object({ webhookId: string({ format: "uuid" }) }) }),
};

function pathParameters(path: string): Schema[] {
	return [...path.matchAll(/:([a-zA-Z]+)/gu)].map(([, name]) => ({
		name,
		in: "path",
		required: true,
		schema: name === "address" ? string({ format: "email" }) : name === "index" ? integer({ minimum: 0 }) : path.includes("/mail/") ? recordId : string(),
	}));
}

function errorBody(description: string, resend: boolean): Schema {
	return { description, content: { "application/json": { schema: ref(resend ? "ResendError" : "Error") } } };
}

function operationObject(operation: ClientOperation): Schema {
	const status = operation.status ?? 200;
	const resend = operation.resend === true;
	const parameters = [
		...pathParameters(operation.path),
		...(operation.query ?? []).map((parameter) => ({
			name: parameter.name,
			in: "query",
			required: parameter.required === true,
			schema: parameter.schema,
			description: parameter.description,
		})),
		...(operation.headers ?? []).map((header) => ({
			name: header.name,
			in: "header",
			required: false,
			schema: header.schema,
			description: header.description,
		})),
	];
	const success = operation.download
		? { description: "The file", content: { [operation.download]: { schema: string({ contentMediaType: operation.download }) } } }
		: operation.response === null
			? { description: "Done" }
			: { description: "Done", content: { "application/json": { schema: operation.response ?? object({ success: { const: true } }) } } };
	const responses: Record<string, Schema> = {
		[String(status)]: success,
		...((operation.body || operation.query) && { "400": errorBody("The request is invalid", resend) }),
		"401": errorBody("The API key is missing, unknown or expired", resend),
		"403": errorBody(
			operation.tag === "Mail"
				? "The key lacks the scope, is used from an address it does not allow, or the mailbox is zero-access"
				: "The key lacks the scope or is used from an address it does not allow",
			resend,
		),
		...(operation.path.includes(":") && { "404": errorBody("Not found", resend) }),
		...Object.fromEntries(Object.entries(operation.errors ?? {}).map(([code, text]) => [code, errorBody(text, resend)])),
		...(operation.body && { "415": errorBody("Content-Type is not application/json", resend) }),
		...(!operation.errors?.["429"] && { "429": errorBody("Too many requests", resend) }),
	};
	return {
		operationId: `${operation.method.toLowerCase()}${operation.path
			.replace(/^\/api\/(v1\/)?/u, "")
			.split(/[/-]/u)
			.filter(Boolean)
			.map((part) => (part.startsWith(":") ? `By${part.slice(1, 2).toUpperCase()}${part.slice(2)}` : `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`))
			.join("")}`,
		summary: operation.summary,
		description: [operation.description, `Needs the \`${operation.scope}\` scope.`].filter(Boolean).join("\n\n"),
		tags: [operation.tag],
		security: [{ apiKey: [operation.scope] }],
		...(parameters.length > 0 && { parameters }),
		...(operation.body && { requestBody: { required: true, content: { "application/json": { schema: operation.body } } } }),
		responses,
	};
}

export function clientOpenApi(version: string): Schema {
	const paths: Record<string, Record<string, Schema>> = {};

	for (const operation of CLIENT_API_OPERATIONS) {
		const path = operation.path.replace(/:([a-zA-Z]+)/gu, "{$1}");
		paths[path] = { ...paths[path], [operation.method.toLowerCase()]: operationObject(operation) };
	}

	return {
		openapi: "3.1.0",
		info: {
			title: "RabbitMail API",
			version,
			description: `Send mail, read and file it, manage private aliases and get webhooks for one mailbox. Create an API key in the app under Settings, Import and apps, API keys, choose what it may do, and send it in the Authorization header as a bearer token. Keys expire after ${API_KEY_EXPIRY_DAYS.join(", ")} days or never, and can be limited to IP addresses.`,
			license: { name: "EUPL-1.2", identifier: "EUPL-1.2" },
		},
		externalDocs: { description: "Mailbox API guide", url: "https://github.com/Rabbit-Company/RabbitMail/blob/main/docs/mailboxes.md#sending-api" },
		servers: [{ url: "/", description: "The server that served this document" }],
		tags: CLIENT_API_TAGS,
		paths,
		webhooks: {
			"email.delivered": webhookOperation(
				"A message sent through the API was delivered",
				"Sent for each recipient. Needs the delivery event.",
				ref("DeliveryEvent"),
			),
			"email.delivery_delayed": webhookOperation(
				"The first delivery attempt was deferred",
				"RabbitMail keeps trying for three days. Needs the delivery event.",
				ref("DeliveryEvent"),
			),
			"email.bounced": webhookOperation(
				"A message was refused, every attempt failed, or the receiving server returned it later",
				"Needs the delivery event.",
				ref("DeliveryEvent"),
			),
			"email.suppressed": webhookOperation(
				"A recipient was left out because the address is on the suppression list",
				"Needs the delivery event.",
				ref("DeliveryEvent"),
			),
			"email.complained": webhookOperation(
				"A recipient reported the message as unwanted",
				"Comes from the feedback loop reports of the recipient's mail provider. The address is added to the suppression list. Needs the delivery event.",
				ref("DeliveryEvent"),
			),
			"email.received": webhookOperation(
				"A message arrived in the mailbox",
				"Sent for every message, also through aliases and when it is filed in Junk. mailId opens it with the mail API. Zero-access mailboxes send message as null. Needs the received event.",
				ref("ReceivedEvent"),
			),
			"webhook.test": webhookOperation("The Test button or the test endpoint was used", "Sent only to the webhook that was tested.", ref("TestEvent")),
		},
		components: {
			securitySchemes: {
				apiKey: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "rmk_ followed by 43 base64url characters",
					description: "Create an API key in the app under Settings, Import and apps, API keys",
				},
			},
			schemas,
		},
	};
}

export function registerClientOpenApiRoute(app: Web, version: string): void {
	let document: string | undefined;
	registerApiReferenceRoute(app, "/api/v1/docs", "/api/v1/openapi.json", () => clientOpenApi(version));

	app.get("/api/v1/openapi.json", () => {
		document ??= JSON.stringify(clientOpenApi(version));
		return new Response(document, {
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "public, max-age=300",
				"X-Content-Type-Options": "nosniff",
			},
		});
	});
}
