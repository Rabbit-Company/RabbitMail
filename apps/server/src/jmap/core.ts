import type { VaultRegistration } from "@rabbitmail/protocol";
import type { AppPasswordIdentity } from "../database/app-password-repository.ts";
import type { ImapMailboxEntry } from "../imap/mailbox-store.ts";
import {
	CALENDAR_LIMITS,
	calendarChanges,
	calendarEventChanges,
	calendarEventCopy,
	calendarEventGet,
	calendarEventParse,
	calendarEventQuery,
	calendarEventQueryChanges,
	calendarEventSet,
	calendarGet,
	calendarSet,
	notificationChanges,
	notificationGet,
	notificationQuery,
	notificationQueryChanges,
	notificationSet,
	participantIdentityChanges,
	participantIdentityGet,
	participantIdentitySet,
} from "./calendars.ts";
import {
	addressBookChanges,
	addressBookGet,
	addressBookSet,
	contactCardChanges,
	contactCardCopy,
	contactCardGet,
	contactCardQuery,
	contactCardQueryChanges,
	contactCardSet,
} from "./contacts.ts";
import { emailChanges, emailCopy, emailGet, emailImport, emailParse, emailQuery, emailQueryChanges, emailSet, searchSnippetGet } from "./emails.ts";
import { mailboxChanges, mailboxGet, mailboxQuery, mailboxQueryChanges, mailboxSet } from "./mailboxes.ts";
import { hashState } from "./state.ts";
import {
	identityChanges,
	identityGet,
	identitySet,
	submissionChanges,
	submissionGet,
	submissionQuery,
	submissionQueryChanges,
	submissionSet,
} from "./submission.ts";
import { ensureThreads, threadChanges, threadGet } from "./threads.ts";
import {
	CALENDARS,
	CALENDARS_PARSE,
	CONTACTS,
	CORE,
	JmapError,
	LIMITS,
	MAIL,
	SUBMISSION,
	VACATION,
	isObject,
	type Invocation,
	type JmapCall,
	type JmapServices,
	type Json,
	type JsonObject,
	type Method,
} from "./types.ts";
import { vacationGet, vacationSet } from "./vacation.ts";

export class RequestError extends Error {
	readonly status: number;
	readonly type: string;
	readonly limit: string | undefined;

	constructor(status: number, type: string, detail: string, limit?: string) {
		super(detail);
		this.status = status;
		this.type = type;
		this.limit = limit;
	}

	problem(): JsonObject {
		return { type: `urn:ietf:params:jmap:error:${this.type}`, status: this.status, detail: this.message, ...(this.limit && { limit: this.limit }) };
	}
}

const METHODS: Record<string, { capability: string; run: Method }> = {
	"Core/echo": { capability: CORE, run: async (_call, args) => args },
	"Mailbox/get": { capability: MAIL, run: mailboxGet },
	"Mailbox/changes": { capability: MAIL, run: mailboxChanges },
	"Mailbox/query": { capability: MAIL, run: mailboxQuery },
	"Mailbox/queryChanges": { capability: MAIL, run: mailboxQueryChanges },
	"Mailbox/set": { capability: MAIL, run: mailboxSet },
	"Thread/get": { capability: MAIL, run: threadGet },
	"Thread/changes": { capability: MAIL, run: threadChanges },
	"Email/get": { capability: MAIL, run: emailGet },
	"Email/changes": { capability: MAIL, run: emailChanges },
	"Email/query": { capability: MAIL, run: emailQuery },
	"Email/queryChanges": { capability: MAIL, run: emailQueryChanges },
	"Email/set": { capability: MAIL, run: emailSet },
	"Email/import": { capability: MAIL, run: emailImport },
	"Email/parse": { capability: MAIL, run: emailParse },
	"Email/copy": { capability: MAIL, run: emailCopy },
	"SearchSnippet/get": { capability: MAIL, run: searchSnippetGet },
	"Identity/get": { capability: SUBMISSION, run: identityGet },
	"Identity/changes": { capability: SUBMISSION, run: identityChanges },
	"Identity/set": { capability: SUBMISSION, run: identitySet },
	"EmailSubmission/get": { capability: SUBMISSION, run: submissionGet },
	"EmailSubmission/changes": { capability: SUBMISSION, run: submissionChanges },
	"EmailSubmission/query": { capability: SUBMISSION, run: submissionQuery },
	"EmailSubmission/queryChanges": { capability: SUBMISSION, run: submissionQueryChanges },
	"EmailSubmission/set": { capability: SUBMISSION, run: submissionSet },
	"VacationResponse/get": { capability: VACATION, run: vacationGet },
	"VacationResponse/set": { capability: VACATION, run: vacationSet },
	"AddressBook/get": { capability: CONTACTS, run: addressBookGet },
	"AddressBook/changes": { capability: CONTACTS, run: addressBookChanges },
	"AddressBook/set": { capability: CONTACTS, run: addressBookSet },
	"ContactCard/get": { capability: CONTACTS, run: contactCardGet },
	"ContactCard/changes": { capability: CONTACTS, run: contactCardChanges },
	"ContactCard/query": { capability: CONTACTS, run: contactCardQuery },
	"ContactCard/queryChanges": { capability: CONTACTS, run: contactCardQueryChanges },
	"ContactCard/set": { capability: CONTACTS, run: contactCardSet },
	"ContactCard/copy": { capability: CONTACTS, run: contactCardCopy },
	"Calendar/get": { capability: CALENDARS, run: calendarGet },
	"Calendar/changes": { capability: CALENDARS, run: calendarChanges },
	"Calendar/set": { capability: CALENDARS, run: calendarSet },
	"CalendarEvent/get": { capability: CALENDARS, run: calendarEventGet },
	"CalendarEvent/changes": { capability: CALENDARS, run: calendarEventChanges },
	"CalendarEvent/query": { capability: CALENDARS, run: calendarEventQuery },
	"CalendarEvent/queryChanges": { capability: CALENDARS, run: calendarEventQueryChanges },
	"CalendarEvent/set": { capability: CALENDARS, run: calendarEventSet },
	"CalendarEvent/copy": { capability: CALENDARS, run: calendarEventCopy },
	"CalendarEvent/parse": { capability: CALENDARS_PARSE, run: calendarEventParse },
	"ParticipantIdentity/get": { capability: CALENDARS, run: participantIdentityGet },
	"ParticipantIdentity/changes": { capability: CALENDARS, run: participantIdentityChanges },
	"ParticipantIdentity/set": { capability: CALENDARS, run: participantIdentitySet },
	"CalendarEventNotification/get": { capability: CALENDARS, run: notificationGet },
	"CalendarEventNotification/changes": { capability: CALENDARS, run: notificationChanges },
	"CalendarEventNotification/set": { capability: CALENDARS, run: notificationSet },
	"CalendarEventNotification/query": { capability: CALENDARS, run: notificationQuery },
	"CalendarEventNotification/queryChanges": { capability: CALENDARS, run: notificationQueryChanges },
};

const SORT_OPTIONS = ["receivedAt", "size", "from", "to", "subject", "sentAt", "hasKeyword", "allInThreadHaveKeyword", "someInThreadHaveKeyword"];

function pointer(value: Json, tokens: string[]): Json {
	if (tokens.length === 0) {
		return value;
	}

	const [token, ...rest] = tokens as [string, ...string[]];

	if (Array.isArray(value)) {
		if (token === "*") {
			return value.flatMap((item) => {
				const found = pointer(item, rest);
				return Array.isArray(found) ? found : [found];
			});
		}

		if (!/^(?:0|[1-9]\d*)$/u.test(token) || Number(token) >= value.length) {
			throw new JmapError("invalidResultReference", "The path does not exist in the earlier result");
		}

		return pointer(value[Number(token)]!, rest);
	}

	if (isObject(value) && Object.hasOwn(value, token)) {
		return pointer(value[token]!, rest);
	}

	throw new JmapError("invalidResultReference", "The path does not exist in the earlier result");
}

function resolveReferences(args: JsonObject, responses: Invocation[]): JsonObject {
	const resolved: JsonObject = {};

	for (const [key, value] of Object.entries(args)) {
		if (!key.startsWith("#")) {
			resolved[key] = value;
			continue;
		}

		const name = key.slice(1);

		if (Object.hasOwn(args, name)) {
			throw new JmapError("invalidArguments", `${name} is given both directly and as a reference`);
		}

		if (!isObject(value) || typeof value.resultOf !== "string" || typeof value.name !== "string" || typeof value.path !== "string") {
			throw new JmapError("invalidResultReference", "A result reference needs resultOf, name and path");
		}

		const source = responses.find((response) => response[2] === value.resultOf);

		if (!source || source[0] !== value.name || !value.path.startsWith("/")) {
			throw new JmapError("invalidResultReference", "The earlier result does not exist");
		}

		resolved[name] = pointer(
			source[1],
			value.path
				.slice(1)
				.split("/")
				.map((token) => token.replace(/~1/gu, "/").replace(/~0/gu, "~")),
		);
	}

	return resolved;
}

export class JmapEngine {
	readonly #services: JmapServices;
	readonly #active = new Map<string, number>();

	constructor(services: JmapServices) {
		this.#services = services;
	}

	get services(): JmapServices {
		return this.#services;
	}

	capabilities(): string[] {
		return [
			CORE,
			MAIL,
			...(this.#services.mailSubmission ? [SUBMISSION] : []),
			...(this.#services.autoReplies ? [VACATION] : []),
			...(this.#services.contacts ? [CONTACTS] : []),
			...(this.#services.calendars ? [CALENDARS, CALENDARS_PARSE] : []),
		];
	}

	sessionState(identity: AppPasswordIdentity): string {
		return hashState([identity.accountId, identity.email, this.capabilities(), this.#services.maxMessageBytes()]);
	}

	session(identity: AppPasswordIdentity, origin: string): JsonObject {
		const capabilities = this.capabilities();
		const maxMessage = this.#services.maxMessageBytes();
		const account: JsonObject = {
			[CORE]: {},
			[MAIL]: {
				maxMailboxesPerEmail: null,
				maxMailboxDepth: LIMITS.maxMailboxDepth,
				maxSizeMailboxName: LIMITS.maxSizeMailboxName,
				maxSizeAttachmentsPerEmail: maxMessage,
				emailQuerySortOptions: SORT_OPTIONS,
				mayCreateTopLevelMailbox: true,
			},
			[SUBMISSION]: { maxDelayedSend: 0, submissionExtensions: {} },
			[VACATION]: {},
			[CONTACTS]: { maxAddressBooksPerCard: 1, mayCreateAddressBook: false },
			[CALENDARS]: CALENDAR_LIMITS,
			[CALENDARS_PARSE]: {},
		};
		const server: JsonObject = {
			[CORE]: {
				maxSizeUpload: Math.min(LIMITS.maxSizeUpload, maxMessage),
				maxConcurrentUpload: LIMITS.maxConcurrentUpload,
				maxSizeRequest: LIMITS.maxSizeRequest,
				maxConcurrentRequests: LIMITS.maxConcurrentRequests,
				maxCallsInRequest: LIMITS.maxCallsInRequest,
				maxObjectsInGet: LIMITS.maxObjectsInGet,
				maxObjectsInSet: LIMITS.maxObjectsInSet,
				collationAlgorithms: [],
			},
			[MAIL]: {},
			[SUBMISSION]: {},
			[VACATION]: {},
			[CONTACTS]: {},
			[CALENDARS]: {},
			[CALENDARS_PARSE]: {},
		};
		const only = (source: JsonObject) => Object.fromEntries(capabilities.map((capability) => [capability, source[capability]!]));

		return {
			capabilities: only(server),
			accounts: {
				[identity.accountId]: { name: identity.email, isPersonal: true, isReadOnly: false, accountCapabilities: only(account) },
			},
			primaryAccounts: Object.fromEntries(capabilities.filter((capability) => capability !== CORE).map((capability) => [capability, identity.accountId])),
			username: identity.email,
			apiUrl: `${origin}/jmap/api`,
			downloadUrl: `${origin}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
			uploadUrl: `${origin}/jmap/upload/{accountId}/`,
			eventSourceUrl: `${origin}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
			state: this.sessionState(identity),
		};
	}

	async open(identity: AppPasswordIdentity): Promise<JmapCall> {
		const services = this.#services;
		const vault = await services.vaultKeys.unlock(identity.accountId);

		if (!vault) {
			throw new RequestError(403, "forbidden", "This mailbox cannot be read by the server, so it has no JMAP access");
		}

		await services.mailboxStore.sync(identity.accountId, vault);
		let index: Promise<ImapMailboxEntry[]> | null = null;
		let registration: Promise<VaultRegistration> | null = null;

		return {
			identity,
			accountId: identity.accountId,
			vault,
			services,
			createdIds: new Map(),
			registration: () =>
				(registration ??= services.accounts.findById(identity.accountId).then((account) => {
					if (!account) {
						throw new JmapError("accountNotFound");
					}

					return account.vaultRegistration;
				})),
			index: () => (index ??= services.mailboxStore.entries(identity.accountId)),
			changed: () => {
				index = null;
			},
		};
	}

	async api(identity: AppPasswordIdentity, request: unknown): Promise<JsonObject> {
		const body = request as Json;

		if (!isObject(body) || !Array.isArray(body.using) || body.using.some((item) => typeof item !== "string") || !Array.isArray(body.methodCalls)) {
			throw new RequestError(400, "notRequest", "The request needs using and methodCalls");
		}

		const using = body.using as string[];
		const supported = this.capabilities();
		const unknown = using.find((capability) => !supported.includes(capability));

		if (unknown !== undefined) {
			throw new RequestError(400, "unknownCapability", `${unknown} is not supported by this server`);
		}

		if (body.methodCalls.length > LIMITS.maxCallsInRequest) {
			throw new RequestError(400, "limit", `A request can hold at most ${LIMITS.maxCallsInRequest} method calls`, "maxCallsInRequest");
		}

		const calls: Invocation[] = [];

		for (const item of body.methodCalls) {
			if (!Array.isArray(item) || item.length !== 3 || typeof item[0] !== "string" || !isObject(item[1]) || typeof item[2] !== "string") {
				throw new RequestError(400, "notRequest", "Each method call is a list of a name, arguments and a call id");
			}

			calls.push([item[0], item[1], item[2]]);
		}

		if (body.createdIds !== undefined && (!isObject(body.createdIds) || Object.values(body.createdIds).some((value) => typeof value !== "string"))) {
			throw new RequestError(400, "notRequest", "createdIds must map creation ids to ids");
		}

		const active = this.#active.get(identity.accountId) ?? 0;

		if (active >= LIMITS.maxConcurrentRequests) {
			throw new RequestError(429, "limit", "Too many requests are running for this mailbox", "maxConcurrentRequests");
		}

		this.#active.set(identity.accountId, active + 1);

		try {
			const call = await this.open(identity);

			if (isObject(body.createdIds)) {
				for (const [creationId, id] of Object.entries(body.createdIds)) {
					call.createdIds.set(creationId, id as string);
				}
			}

			if (calls.some(([name]) => name !== "Core/echo")) {
				await ensureThreads(call);
			}

			const responses: Invocation[] = [];

			for (const [name, args, id] of calls) {
				try {
					const method = METHODS[name];

					if (!method || !using.includes(method.capability)) {
						throw new JmapError("unknownMethod");
					}

					const resolved = resolveReferences(args, responses);

					if (name !== "Core/echo" && resolved.accountId !== call.accountId) {
						throw new JmapError(
							typeof resolved.accountId === "string" ? "accountNotFound" : "invalidArguments",
							typeof resolved.accountId === "string" ? undefined : "accountId is needed",
						);
					}

					const result = await method.run(call, resolved, name, id);

					if (Array.isArray(result)) {
						responses.push(...result);
					} else {
						responses.push([name, result, id]);
					}
				} catch (error) {
					if (error instanceof JmapError) {
						responses.push(["error", { type: error.type, ...error.extra }, id]);
					} else {
						console.error(`JMAP ${name} failed`, error);
						responses.push(["error", { type: "serverFail" }, id]);
					}
				}
			}

			return {
				methodResponses: responses,
				...(isObject(body.createdIds) && { createdIds: Object.fromEntries(call.createdIds) }),
				sessionState: this.sessionState(identity),
			};
		} finally {
			const left = (this.#active.get(identity.accountId) ?? 1) - 1;

			if (left <= 0) {
				this.#active.delete(identity.accountId);
			} else {
				this.#active.set(identity.accountId, left);
			}
		}
	}
}
