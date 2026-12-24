import { mailLog } from "./mail-log.ts";
import type { MemoryBudget } from "./memory-budget.ts";
import type { InboundRateLimiter } from "./inbound-rate-limit.ts";
import type { InboundEnvelope, InboundHandler, MailSubmission, SubmissionIdentity } from "./types.ts";

export interface SmtpSessionTransport {
	write(value: string): void;
	close(): void;
	startTls?(): void;
}

export interface SmtpSessionOptions {
	hostname: string;
	maxMessageBytes: number;
	maxRecipients: number;
	remoteAddress: string;
	tlsAvailable?: boolean;
	implicitTls?: boolean;
	submission?: MailSubmission;
	memory?: MemoryBudget;
	rateLimit?: InboundRateLimiter;
}

type AuthStep = { mechanism: "PLAIN" } | { mechanism: "LOGIN"; username?: string };

const MAX_AUTH_FAILURES = 3;
const LONG_LINE_SEGMENT_BYTES = 64 * 1024;

function decodeBase64(value: string): string | null {
	if (value === "=") {
		return "";
	}

	if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) {
		return null;
	}

	return Buffer.from(value, "base64").toString("utf8");
}

function envelopeAddress(value: string, allowEmpty: boolean): string | null {
	const address = value.trim().toLowerCase();

	if (allowEmpty && address === "") {
		return "";
	}

	if (address.length < 3 || address.length > 320 || !/^[\x21-\x7e]+@[\x21-\x7e]+$/u.test(address)) {
		return null;
	}

	return address;
}

function pathArgument(value: string, command: "FROM" | "TO", allowEmpty: boolean): { address: string; parameters: string } | null {
	const match = new RegExp(`^${command}:\\s*<([^>]*)>(?:\\s+(.*))?$`, "iu").exec(value);

	if (!match) {
		return null;
	}

	const address = envelopeAddress(match[1] ?? "", allowEmpty);
	return address === null ? null : { address, parameters: match[2]?.trim() ?? "" };
}

function declaredSize(parameters: string): number | null {
	if (!parameters) {
		return null;
	}

	for (const parameter of parameters.split(/\s+/u)) {
		const match = /^SIZE=(\d+)$/iu.exec(parameter);

		if (match) {
			const size = Number(match[1]);
			return Number.isSafeInteger(size) ? size : Number.POSITIVE_INFINITY;
		}
	}

	return null;
}

export class SmtpSession {
	readonly #inbound: InboundHandler;
	readonly #transport: SmtpSessionTransport;
	readonly #options: SmtpSessionOptions;
	#buffer = Buffer.alloc(0);
	#helo = "";
	#sender: string | null = null;
	#recipients: string[] = [];
	#dataChunks: Buffer[] = [];
	#dataBytes = 0;
	#dataMode = false;
	#dataTooLarge = false;
	#dataBusy = false;
	#midLine = false;
	#held = 0;
	#secure = false;
	#closed = false;
	#identity: SubmissionIdentity | null = null;
	#authStep: AuthStep | null = null;
	#authFailures = 0;

	constructor(inbound: InboundHandler, transport: SmtpSessionTransport, options: SmtpSessionOptions) {
		this.#inbound = inbound;
		this.#transport = transport;
		this.#options = options;
		this.#secure = options.implicitTls === true;
	}

	start(): void {
		this.#reply(`220 ${this.#options.hostname} ESMTP RabbitMail`);
	}

	async receive(data: Uint8Array): Promise<void> {
		if (this.#closed) {
			return;
		}

		this.#buffer = Buffer.concat([this.#buffer, Buffer.from(data)]);

		while (!this.#closed) {
			const newline = this.#buffer.indexOf(10);

			if (newline < 0) {
				if (this.#buffer.length > 1000 && !this.#dataMode) {
					this.#reply("500 5.5.2 Command line too long");
					this.#closed = true;
					this.#transport.close();
				}

				if (this.#buffer.length > LONG_LINE_SEGMENT_BYTES && this.#dataMode) {
					const cut = this.#buffer.at(-1) === 13 ? this.#buffer.length - 1 : this.#buffer.length;
					const segment = this.#buffer.subarray(0, cut);
					this.#buffer = Buffer.from(this.#buffer.subarray(cut));

					if (segment.includes(13)) {
						this.#reply("521 5.5.2 Lines must end with CRLF");
						this.#resetTransaction();
						this.#closed = true;
						this.#transport.close();
						return;
					}

					this.#keep(segment, false);
					this.#midLine = true;
				}

				return;
			}

			const rawLine = this.#buffer.subarray(0, newline);
			this.#buffer = this.#buffer.subarray(newline + 1);
			const line = rawLine.subarray(0, -1);

			if (rawLine.at(-1) !== 13 || line.includes(13)) {
				this.#reply("521 5.5.2 Lines must end with CRLF");
				this.#resetTransaction();
				this.#closed = true;
				this.#transport.close();
				return;
			}

			if (this.#dataMode) {
				await this.#dataLine(line);
			} else if (this.#authStep) {
				await this.#authLine(line);
			} else {
				await this.#commandLine(line);
			}
		}
	}

	#reply(value: string): void {
		this.#transport.write(`${value}\r\n`);
	}

	#log(event: string, result: string, fields: Record<string, string | number | string[]> = {}): void {
		mailLog(event, {
			remote: this.#options.remoteAddress,
			helo: this.#helo,
			tls: this.#secure,
			...(this.#identity && { account: this.#identity.email }),
			result,
			...fields,
		});
	}

	#canStartTls(): boolean {
		return !this.#secure && this.#options.tlsAvailable === true && this.#transport.startTls !== undefined;
	}

	#deferForRateLimit(recipients: string[]): boolean {
		if (this.#options.submission || !this.#options.rateLimit) return false;
		const reason = this.#options.rateLimit.check(this.#options.remoteAddress, recipients);
		if (!reason) return false;

		const rejected = this.#options.rateLimit.rejections[reason];
		if (rejected === 1 || rejected % 100 === 0) {
			this.#log("smtp.rate_limit", "deferred", {
				reason,
				limitPerMinute: this.#options.rateLimit.limitFor(reason),
				rejected,
				to: recipients,
			});
		}
		this.#reply("451 4.7.1 Receiving rate limit reached, retry later");
		return true;
	}

	end(): void {
		this.#closed = true;
		this.#resetTransaction();
	}

	#release(): void {
		this.#options.memory?.release(this.#held);
		this.#held = 0;
	}

	#resetTransaction(): void {
		this.#release();
		this.#sender = null;
		this.#recipients = [];
		this.#dataChunks = [];
		this.#dataBytes = 0;
		this.#dataMode = false;
		this.#dataTooLarge = false;
		this.#dataBusy = false;
		this.#midLine = false;
	}

	async #commandLine(lineBytes: Uint8Array): Promise<void> {
		if (lineBytes.byteLength > 998) {
			this.#reply("500 5.5.2 Command line too long");
			return;
		}

		const line = new TextDecoder("ascii").decode(lineBytes);
		const separator = line.indexOf(" ");
		const command = (separator < 0 ? line : line.slice(0, separator)).toUpperCase();
		const argument = separator < 0 ? "" : line.slice(separator + 1).trim();

		if (command === "EHLO" || command === "HELO") {
			if (!argument || /[\r\n\0]/u.test(argument)) {
				this.#reply("501 5.5.2 Invalid greeting");
				return;
			}

			this.#helo = argument.slice(0, 255);
			this.#resetTransaction();

			if (command === "EHLO") {
				this.#reply(`250-${this.#options.hostname}`);
				this.#reply("250-PIPELINING");
				this.#reply(`250-SIZE ${this.#options.maxMessageBytes}`);

				if (this.#canStartTls()) {
					this.#reply("250-STARTTLS");
				}

				if (this.#options.submission && this.#secure) {
					this.#reply("250-AUTH PLAIN LOGIN");
				}

				this.#reply("250-8BITMIME");
				this.#reply("250 ENHANCEDSTATUSCODES");
			} else {
				this.#reply(`250 ${this.#options.hostname}`);
			}
			return;
		}

		if (command === "NOOP") {
			this.#reply("250 2.0.0 OK");
			return;
		}

		if (command === "RSET") {
			this.#resetTransaction();
			this.#reply("250 2.0.0 Reset");
			return;
		}

		if (command === "QUIT") {
			this.#reply("221 2.0.0 Bye");
			this.#closed = true;
			this.#transport.close();
			return;
		}

		if (command === "MAIL") {
			if (!this.#helo) {
				this.#reply("503 5.5.1 Send HELO or EHLO first");
				return;
			}

			if (this.#options.submission && !this.#identity) {
				this.#reply("530 5.7.0 Authentication required");
				return;
			}

			const path = pathArgument(argument, "FROM", true);

			if (!path) {
				this.#reply("501 5.1.7 Invalid sender address");
				return;
			}

			if (this.#deferForRateLimit([])) return;

			if (this.#identity && path.address !== this.#identity.email) {
				this.#reply(`553 5.7.1 Sender address must be ${this.#identity.email}`);
				return;
			}

			const size = declaredSize(path.parameters);

			if (size !== null && size > this.#options.maxMessageBytes) {
				this.#reply("552 5.3.4 Message size exceeds fixed limit");
				return;
			}

			this.#resetTransaction();
			this.#sender = path.address;
			this.#reply("250 2.1.0 Sender accepted");
			return;
		}

		if (command === "RCPT") {
			if (this.#sender === null) {
				this.#reply("503 5.5.1 Send MAIL FROM first");
				return;
			}

			const path = pathArgument(argument, "TO", false);

			if (!path || path.parameters) {
				this.#reply("501 5.1.3 Invalid recipient address");
				return;
			}

			if (this.#recipients.includes(path.address)) {
				this.#reply("250 2.1.5 Recipient already accepted");
				return;
			}

			if (this.#deferForRateLimit([path.address])) return;

			if (this.#recipients.length >= this.#options.maxRecipients) {
				this.#reply("452 4.5.3 Too many recipients");
				return;
			}

			const decision = this.#options.submission ? "accept" : await this.#inbound.acceptsRecipient(path.address);

			if (decision !== "accept") {
				this.#log("smtp.recipient", decision === "reject" ? "refused" : "deferred", {
					from: this.#sender,
					to: [path.address],
				});
				this.#reply(decision === "reject" ? "550 5.1.1 Mailbox unavailable" : "451 4.4.1 Mailbox temporarily unavailable, retry later");
				return;
			}

			this.#recipients.push(path.address);
			this.#reply("250 2.1.5 Recipient accepted");
			return;
		}

		if (command === "DATA") {
			if (argument) {
				this.#reply("501 5.5.2 DATA does not accept arguments");
				return;
			}

			if (this.#sender === null || this.#recipients.length === 0) {
				this.#reply("503 5.5.1 Send MAIL FROM and RCPT TO first");
				return;
			}

			if (this.#options.memory?.exhausted) {
				this.#reply("452 4.3.1 Insufficient system resources, try again later");
				return;
			}

			if (this.#deferForRateLimit(this.#recipients)) return;

			this.#dataMode = true;
			this.#dataChunks = [];
			this.#dataBytes = 0;
			this.#dataTooLarge = false;
			this.#dataBusy = false;
			this.#midLine = false;
			this.#reply("354 End data with <CRLF>.<CRLF>");
			return;
		}

		if (command === "AUTH") {
			await this.#authCommand(argument);
			return;
		}

		if (command === "STARTTLS") {
			if (this.#secure) {
				this.#reply("503 5.5.1 TLS is already active");
				return;
			}

			if (!this.#canStartTls()) {
				this.#reply("454 4.7.0 TLS is not available");
				return;
			}

			if (argument) {
				this.#reply("501 5.5.2 STARTTLS does not accept arguments");
				return;
			}

			this.#buffer = Buffer.alloc(0);
			this.#helo = "";
			this.#identity = null;
			this.#resetTransaction();
			this.#reply("220 2.0.0 Ready to start TLS");
			this.#secure = true;
			this.#transport.startTls?.();
			return;
		}

		this.#reply("500 5.5.2 Command not recognized");
	}

	async #authCommand(argument: string): Promise<void> {
		if (!this.#options.submission) {
			this.#reply("502 5.5.1 Authentication is not available on the inbound service");
			return;
		}

		if (!this.#secure) {
			this.#reply("538 5.7.11 Encryption is required before authentication");
			return;
		}

		if (this.#identity || this.#sender !== null) {
			this.#reply("503 5.5.1 Authentication is not allowed now");
			return;
		}

		const [mechanismValue = "", initial] = argument.split(/\s+/u);
		const mechanism = mechanismValue.toUpperCase();

		if (mechanism === "PLAIN") {
			if (initial === undefined) {
				this.#authStep = { mechanism: "PLAIN" };
				this.#reply("334 ");
				return;
			}

			await this.#authPlain(initial);
			return;
		}

		if (mechanism === "LOGIN") {
			if (initial === undefined) {
				this.#authStep = { mechanism: "LOGIN" };
				this.#reply("334 VXNlcm5hbWU6");
				return;
			}

			const username = decodeBase64(initial);

			if (username === null) {
				this.#reply("501 5.5.2 Invalid authentication data");
				return;
			}

			this.#authStep = { mechanism: "LOGIN", username };
			this.#reply("334 UGFzc3dvcmQ6");
			return;
		}

		this.#reply("504 5.5.4 Authentication mechanism is not supported");
	}

	async #authLine(lineBytes: Uint8Array): Promise<void> {
		const step = this.#authStep;
		const line = new TextDecoder("ascii").decode(lineBytes).trim();
		this.#authStep = null;

		if (!step || line === "*") {
			this.#reply("501 5.0.0 Authentication cancelled");
			return;
		}

		if (step.mechanism === "PLAIN") {
			await this.#authPlain(line);
			return;
		}

		const value = decodeBase64(line);

		if (value === null) {
			this.#reply("501 5.5.2 Invalid authentication data");
			return;
		}

		if (step.username === undefined) {
			this.#authStep = { mechanism: "LOGIN", username: value };
			this.#reply("334 UGFzc3dvcmQ6");
			return;
		}

		await this.#authenticate(step.username, value);
	}

	async #authPlain(encoded: string): Promise<void> {
		const parts = decodeBase64(encoded)?.split("\0");

		if (!parts || parts.length !== 3) {
			this.#reply("501 5.5.2 Invalid authentication data");
			return;
		}

		await this.#authenticate(parts[1] ?? "", parts[2] ?? "");
	}

	async #authenticate(username: string, password: string): Promise<void> {
		this.#identity = (await this.#options.submission?.authenticate(username, password, this.#options.remoteAddress)) ?? null;

		if (this.#identity) {
			this.#reply("235 2.7.0 Authentication successful");
			return;
		}

		this.#authFailures += 1;
		this.#log("smtp.auth", "failed", { user: username.slice(0, 320) });

		if (this.#authFailures >= MAX_AUTH_FAILURES) {
			this.#reply("421 4.7.0 Too many authentication failures");
			this.#closed = true;
			this.#transport.close();
			return;
		}

		this.#reply("535 5.7.8 Authentication credentials are invalid");
	}

	async #dataLine(line: Uint8Array): Promise<void> {
		if (this.#midLine) {
			this.#midLine = false;
			this.#keep(line, true);
			return;
		}

		if (line.length === 1 && line[0] === 46) {
			await this.#finishData();
			return;
		}

		this.#keep(line[0] === 46 ? line.subarray(1) : line, true);
	}

	#keep(content: Uint8Array, lineEnd: boolean): void {
		if (this.#dataTooLarge || this.#dataBusy) {
			return;
		}

		const bytes = content.length + (lineEnd ? 2 : 0);

		if (this.#dataBytes + bytes > this.#options.maxMessageBytes) {
			this.#dataTooLarge = true;
			this.#dataChunks = [];
			this.#release();
			return;
		}

		if (this.#options.memory && !this.#options.memory.take(bytes)) {
			this.#dataBusy = true;
			this.#dataChunks = [];
			this.#release();
			return;
		}

		this.#held += this.#options.memory ? bytes : 0;
		this.#dataChunks.push(Buffer.from(content));

		if (lineEnd) {
			this.#dataChunks.push(Buffer.from("\r\n"));
		}

		this.#dataBytes += bytes;
	}

	async #finishData(): Promise<void> {
		if (!this.#options.submission) {
			this.#options.rateLimit?.record(this.#options.remoteAddress, this.#recipients);
		}

		if (this.#dataTooLarge) {
			this.#resetTransaction();
			this.#reply("552 5.3.4 Message size exceeds fixed limit");
			return;
		}

		if (this.#dataBusy) {
			this.#resetTransaction();
			this.#log("smtp.data", "deferred", { detail: "memory budget exhausted" });
			this.#reply("452 4.3.1 Insufficient system resources, try again later");
			return;
		}

		const envelope: InboundEnvelope = {
			sender: this.#sender ?? "",
			recipients: [...this.#recipients],
			remoteAddress: this.#options.remoteAddress,
			helo: this.#helo,
			secure: this.#secure,
		};
		const raw = Buffer.concat(this.#dataChunks, this.#dataBytes);
		this.#dataChunks = [];

		try {
			if (this.#options.submission) {
				if (!this.#identity) {
					this.#reply("530 5.7.0 Authentication required");
					return;
				}

				const submitted = await this.#options.submission.submit(this.#identity, envelope.recipients, raw);
				this.#log("smtp.submission", submitted.accepted ? "queued" : submitted.permanent ? "refused" : "deferred", {
					from: envelope.sender,
					to: envelope.recipients,
					bytes: raw.byteLength,
					detail: submitted.accepted ? submitted.id : submitted.message,
				});
				this.#reply(
					submitted.accepted
						? `250 2.0.0 Queued as ${submitted.id}`
						: submitted.permanent
							? `550 5.7.1 ${submitted.message}`
							: `451 4.3.0 ${submitted.message}`,
				);
				return;
			}

			const reply = await this.#inbound.receive(envelope, raw);
			this.#reply(`${reply.code} ${reply.text}`);
		} catch {
			this.#reply("451 4.3.0 Message could not be stored, retry later");
		} finally {
			raw.fill(0);
			this.#resetTransaction();
		}
	}
}
