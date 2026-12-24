export interface InboundEnvelope {
	sender: string;
	recipients: string[];
	remoteAddress: string;
	helo: string;
	secure?: boolean;
	junk?: boolean;
	addedHeaders?: string[];
}

export interface SmtpReply {
	code: number;
	text: string;
}

export type RecipientDecision = "accept" | "reject" | "defer";

export interface InboundHandler {
	acceptsRecipient(email: string): Promise<RecipientDecision>;
	receive(envelope: InboundEnvelope, raw: Uint8Array): Promise<SmtpReply>;
}

export interface SubmissionIdentity {
	email: string;
}

export type SubmissionResult = { accepted: true; id: string } | { accepted: false; permanent: boolean; message: string };

export interface MailSubmission {
	authenticate(username: string, password: string, remoteAddress?: string): Promise<SubmissionIdentity | null>;
	submit(identity: SubmissionIdentity, recipients: string[], raw: Uint8Array): Promise<SubmissionResult>;
}
