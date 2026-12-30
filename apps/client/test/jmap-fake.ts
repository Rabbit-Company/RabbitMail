import type { JmapRequest, JmapStore, JmapTransport } from "../src/local-jmap.ts";

type Fields = Record<string, unknown>;
type Invocation = [string, Fields, string];

export interface FakeEmail {
	id: string;
	blobId: string;
	mailboxIds: Record<string, boolean>;
	keywords: Record<string, boolean>;
	receivedAt: string;
	raw: string;
	attachments: Array<{ name: string; size: number; type: string; disposition: string | null; cid: string | null }>;
	text: string;
	html: boolean;
}

export interface FakeMailbox {
	id: string;
	name: string;
	parentId: string | null;
	role: string | null;
}

export class FakeJmap implements JmapTransport {
	readonly mailboxes = new Map<string, FakeMailbox>();
	readonly emails = new Map<string, FakeEmail>();
	readonly uploads = new Map<string, string>();
	readonly calls: string[] = [];
	readonly downloads: string[] = [];
	readonly sent: Array<{ emailId: string; identityId: string; from: string; to: string[]; raw: string }> = [];
	identities = [
		{ id: "i-main", email: "ana@example.com", name: "Ana" },
		{ id: "i-any", email: "*@alias.example", name: "" },
	];
	submission = true;
	queryCap = 1000;
	maxGet = 500;
	refuseSend: Fields | null = null;
	sessionState = "s1";
	sessions = 0;
	#state = 0;
	#floor = 0;
	#log: Array<{ state: number; id: string; kind: "created" | "updated" | "destroyed" }> = [];
	#next = 0;

	constructor() {
		this.addMailbox("b-inbox", "Inbox", "inbox");
		this.addMailbox("b-drafts", "Drafts", "drafts");
		this.addMailbox("b-sent", "Sent", "sent");
		this.addMailbox("b-trash", "Trash", "trash");
		this.addMailbox("b-work", "Work", null);
		this.addMailbox("b-deep", "Reports", null, "b-work");
	}

	addMailbox(id: string, name: string, role: string | null, parentId: string | null = null): void {
		this.mailboxes.set(id, { id, name, parentId, role });
	}

	deliver(mailbox: string, subject: string, receivedAt: string, extra: Partial<FakeEmail> = {}): string {
		this.#next += 1;
		const id = extra.id ?? `m${this.#next}`;
		const raw =
			extra.raw ??
			`From: Bob Builder <bob@example.org>\r\nTo: ana@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.org>\r\nDate: Wed, 30 Dec 2026 08:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBody of ${subject}\r\n`;
		this.emails.set(id, {
			id,
			blobId: `blob-${id}`,
			mailboxIds: { [mailbox]: true },
			keywords: {},
			receivedAt,
			raw,
			attachments: [],
			text: `Body of ${subject}`,
			html: false,
			...extra,
		});
		this.#note(id, "created");
		return id;
	}

	change(id: string, apply: (email: FakeEmail) => void): void {
		const email = this.emails.get(id);
		if (!email) throw new Error(`no email ${id}`);
		apply(email);
		this.#note(id, "updated");
	}

	destroy(id: string): void {
		this.emails.delete(id);
		this.#note(id, "destroyed");
	}

	forgetHistory(): void {
		this.#floor = this.#state;
		this.#log = [];
	}

	#note(id: string, kind: "created" | "updated" | "destroyed"): void {
		this.#state += 1;
		this.#log.push({ state: this.#state, id, kind });
	}

	session(): Promise<{ url: string; body: string }> {
		this.sessions += 1;
		const capabilities: Fields = {
			"urn:ietf:params:jmap:core": { maxObjectsInGet: this.maxGet, maxObjectsInSet: 500 },
			"urn:ietf:params:jmap:mail": {},
		};
		const accountCapabilities: Fields = { "urn:ietf:params:jmap:mail": {} };
		const primaryAccounts: Fields = { "urn:ietf:params:jmap:mail": "acc" };

		if (this.submission) {
			capabilities["urn:ietf:params:jmap:submission"] = {};
			accountCapabilities["urn:ietf:params:jmap:submission"] = {};
			primaryAccounts["urn:ietf:params:jmap:submission"] = "acc";
		}

		return Promise.resolve({
			url: "https://mail.example.com/jmap/session",
			body: JSON.stringify({
				capabilities,
				accounts: { acc: { name: "ana@example.com", accountCapabilities } },
				primaryAccounts,
				apiUrl: "/jmap/api",
				downloadUrl: "https://mail.example.com/jmap/download/{accountId}/{blobId}/{name}?type={type}",
				uploadUrl: "https://mail.example.com/jmap/upload/{accountId}/",
				state: this.sessionState,
			}),
		});
	}

	request(request: JmapRequest): Promise<{ status: number; body: string }> {
		if (request.url === "https://mail.example.com/jmap/upload/acc/") {
			const blob = `upload-${this.uploads.size + 1}`;
			this.uploads.set(blob, atob(request.body ?? ""));
			return Promise.resolve({ status: 201, body: JSON.stringify({ accountId: "acc", blobId: blob, type: request.contentType, size: 1 }) });
		}

		if (request.url !== "https://mail.example.com/jmap/api") {
			return Promise.resolve({ status: 404, body: "" });
		}

		const parsed = JSON.parse(request.body ?? "{}") as { using: string[]; methodCalls: Invocation[] };
		const responses: Invocation[] = [];

		for (const [name, input, tag] of parsed.methodCalls) {
			this.calls.push(name);
			const resolved: Fields = {};
			let failed = false;

			for (const [key, value] of Object.entries(input)) {
				if (!key.startsWith("#")) {
					resolved[key] = value;
					continue;
				}

				const reference = value as { resultOf: string; name: string; path: string };
				const source = responses.find((response) => response[2] === reference.resultOf && response[0] === reference.name);
				if (!source) failed = true;
				else resolved[key.slice(1)] = source[1][reference.path.slice(1)];
			}

			if (failed) {
				responses.push(["error", { type: "invalidResultReference" }, tag]);
				continue;
			}

			if (name.startsWith("Identity/") || name.startsWith("EmailSubmission/")) {
				if (!parsed.using.includes("urn:ietf:params:jmap:submission")) {
					responses.push(["error", { type: "unknownMethod" }, tag]);
					continue;
				}
			}

			responses.push(...this.#run(name, resolved, tag));
		}

		return Promise.resolve({ status: 200, body: JSON.stringify({ methodResponses: responses, sessionState: this.sessionState }) });
	}

	download(url: string): Promise<ArrayBuffer> {
		this.downloads.push(url);
		const blob = decodeURIComponent(url.split("/")[6] ?? "");
		const email = [...this.emails.values()].find((item) => item.blobId === blob);
		if (!email) return Promise.reject(new Error("The message is no longer on the server"));
		return Promise.resolve(new TextEncoder().encode(email.raw).buffer as ArrayBuffer);
	}

	#view(email: FakeEmail, input: Fields): Fields {
		const properties = (input.properties as string[] | undefined) ?? ["id", "blobId", "mailboxIds", "keywords", "receivedAt", "size"];
		const head = email.raw.slice(0, email.raw.indexOf("\r\n\r\n"));
		const all: Fields = {
			id: email.id,
			blobId: email.blobId,
			mailboxIds: email.mailboxIds,
			keywords: email.keywords,
			receivedAt: email.receivedAt,
			size: email.raw.length,
			headers: head.split("\r\n").map((line) => ({ name: line.slice(0, line.indexOf(":")), value: line.slice(line.indexOf(":") + 1) })),
			textBody: [{ partId: "1", type: email.html ? "text/html" : "text/plain" }],
			attachments: email.attachments,
			bodyValues: input.fetchTextBodyValues === true ? { "1": { value: email.text.slice(0, input.maxBodyValueBytes as number), isTruncated: false } } : {},
		};
		return Object.fromEntries([["id", email.id], ...properties.filter((property) => property in all).map((property) => [property, all[property]])]);
	}

	#run(name: string, input: Fields, tag: string): Invocation[] {
		const state = String(this.#state);

		if (name === "Mailbox/get") {
			const list = [...this.mailboxes.values()].map((mailbox) => {
				const inside = [...this.emails.values()].filter((email) => email.mailboxIds[mailbox.id]);
				return {
					...mailbox,
					totalEmails: inside.length,
					unreadEmails: inside.filter((email) => !email.keywords.$seen).length,
					myRights: { mayReadItems: true },
				};
			});
			return [[name, { accountId: "acc", state, list, notFound: [] }, tag]];
		}

		if (name === "Mailbox/set") {
			const created: Fields = {};
			for (const [key, value] of Object.entries((input.create as Record<string, FakeMailbox>) ?? {})) {
				const id = `b-new${this.mailboxes.size}`;
				this.addMailbox(id, value.name, null, value.parentId ?? null);
				created[key] = { id };
			}
			return [[name, { accountId: "acc", created }, tag]];
		}

		if (name === "Email/get") {
			const ids = (input.ids as string[] | null) ?? [...this.emails.keys()];
			if (ids.length > this.maxGet) return [["error", { type: "requestTooLarge" }, tag]];
			const list = ids.flatMap((id) => {
				const email = this.emails.get(id);
				return email ? [this.#view(email, input)] : [];
			});
			return [[name, { accountId: "acc", state, list, notFound: ids.filter((id) => !this.emails.has(id)) }, tag]];
		}

		if (name === "Email/changes") {
			const since = Number(input.sinceState);
			if (!Number.isInteger(since) || since < this.#floor || since > this.#state) return [["error", { type: "cannotCalculateChanges" }, tag]];
			const max = (input.maxChanges as number | undefined) ?? 1000;
			const entries = this.#log.filter((entry) => entry.state > since);
			const taken: typeof entries = [];
			const ids = new Set<string>();

			for (const entry of entries) {
				if (!ids.has(entry.id) && ids.size >= max) break;
				ids.add(entry.id);
				taken.push(entry);
			}

			const created: string[] = [];
			const updated: string[] = [];
			const destroyed: string[] = [];

			for (const id of ids) {
				const kinds = taken.filter((entry) => entry.id === id).map((entry) => entry.kind);
				if (kinds.includes("created") && kinds.includes("destroyed")) continue;
				if (kinds.includes("destroyed")) destroyed.push(id);
				else if (kinds.includes("created")) created.push(id);
				else updated.push(id);
			}

			const newState = taken.length === entries.length ? this.#state : taken.at(-1)!.state;
			return [
				[
					name,
					{ accountId: "acc", oldState: String(since), newState: String(newState), hasMoreChanges: taken.length < entries.length, created, updated, destroyed },
					tag,
				],
			];
		}

		if (name === "Email/query") {
			const filter = (input.filter as Fields | undefined) ?? {};
			const ascending = ((input.sort as Array<{ isAscending?: boolean }> | undefined)?.[0]?.isAscending ?? true) === true;
			const found = [...this.emails.values()]
				.filter((email) => !filter.inMailbox || email.mailboxIds[filter.inMailbox as string])
				.filter((email) => typeof filter.text !== "string" || email.raw.toLowerCase().includes(filter.text.toLowerCase()))
				.sort((left, right) => (left.receivedAt < right.receivedAt ? -1 : 1) * (ascending ? 1 : -1))
				.map((email) => email.id);
			const position = (input.position as number | undefined) ?? 0;
			const limit = Math.min((input.limit as number | undefined) ?? this.queryCap, this.queryCap);
			return [
				[
					name,
					{ accountId: "acc", queryState: state, canCalculateChanges: false, position, ids: found.slice(position, position + limit), total: found.length },
					tag,
				],
			];
		}

		if (name === "Email/set") {
			const updated: Fields = {};
			const notUpdated: Fields = {};
			const destroyed: string[] = [];

			for (const [id, patch] of Object.entries((input.update as Record<string, Fields>) ?? {})) {
				const email = this.emails.get(id);

				if (!email) {
					notUpdated[id] = { type: "notFound" };
					continue;
				}

				for (const [path, value] of Object.entries(patch)) {
					const [property, key] = path.split("/") as ["mailboxIds" | "keywords", string];
					if (value === null) delete email[property][key];
					else email[property][key] = true;
				}

				if (Object.keys(email.mailboxIds).length === 0) {
					notUpdated[id] = { type: "invalidProperties", description: "A message must be in a folder" };
					continue;
				}

				this.#note(id, "updated");
				updated[id] = null;
			}

			for (const id of (input.destroy as string[] | undefined) ?? []) {
				if (this.emails.has(id)) {
					this.destroy(id);
					destroyed.push(id);
				}
			}

			return [[name, { accountId: "acc", updated, notUpdated, destroyed }, tag]];
		}

		if (name === "Email/import") {
			const created: Fields = {};
			const notCreated: Fields = {};

			for (const [key, value] of Object.entries(
				input.emails as Record<string, { blobId: string; mailboxIds: Record<string, boolean>; keywords: Record<string, boolean> }>,
			)) {
				const raw = this.uploads.get(value.blobId);

				if (raw === undefined) {
					notCreated[key] = { type: "blobNotFound" };
					continue;
				}

				const id = this.deliver(Object.keys(value.mailboxIds)[0]!, "imported", "2026-12-30T12:00:00Z", {
					raw,
					keywords: { ...value.keywords },
					mailboxIds: { ...value.mailboxIds },
				});
				created[key] = { id, blobId: `blob-${id}` };
			}

			return [[name, { accountId: "acc", created, notCreated }, tag]];
		}

		if (name === "Identity/get") {
			return [[name, { accountId: "acc", state: "1", list: this.identities, notFound: [] }, tag]];
		}

		if (name === "EmailSubmission/set") {
			const created: Fields = {};
			const notCreated: Fields = {};
			const responses: Invocation[] = [];

			for (const [key, value] of Object.entries(
				input.create as Record<string, { emailId: string; identityId: string; envelope: { mailFrom: { email: string }; rcptTo: Array<{ email: string }> } }>,
			)) {
				const email = this.emails.get(value.emailId);

				if (this.refuseSend || !email) {
					notCreated[key] = this.refuseSend ?? { type: "invalidProperties" };
					continue;
				}

				this.sent.push({
					emailId: value.emailId,
					identityId: value.identityId,
					from: value.envelope.mailFrom.email,
					to: value.envelope.rcptTo.map((item) => item.email),
					raw: email.raw,
				});
				created[key] = { id: `sub-${this.sent.length}` };

				if ((input.onSuccessDestroyEmail as string[] | undefined)?.includes(`#${key}`)) {
					this.destroy(value.emailId);
					responses.push(["Email/set", { accountId: "acc", destroyed: [value.emailId] }, tag]);
				}
			}

			return [[name, { accountId: "acc", created, notCreated }, tag], ...responses];
		}

		return [["error", { type: "unknownMethod" }, tag]];
	}
}

export class MemoryStore implements JmapStore {
	readonly values = new Map<string, string>();
	failing = false;

	get(name: string): Promise<unknown> {
		const value = this.values.get(name);
		return Promise.resolve(value === undefined ? undefined : JSON.parse(value));
	}

	put(name: string, value: unknown): Promise<void> {
		if (this.failing) return Promise.reject(new Error("full"));
		this.values.set(name, JSON.stringify(value));
		return Promise.resolve();
	}

	remove(name: string): Promise<void> {
		this.values.delete(name);
		return Promise.resolve();
	}
}
