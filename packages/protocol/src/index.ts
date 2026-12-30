export type Identifier = string;
export {
	calendarEventUids,
	calendarObjectData,
	calendarOccurrences,
	calendarRepeats,
	calendarRule,
	calendarSequence,
	changeCalendarOccurrence,
	createCalendarData,
	parseCalendarEvent,
	removeCalendarOccurrence,
	updateCalendarData,
	type CalendarEvent,
	type CalendarOccurrence,
	type CalendarRepeat,
} from "./calendar.ts";
export { buildVCard, parseVCard, validContactInput, MAX_VCARD_BYTES, type ContactCard, type ContactCardInput } from "./vcard.ts";
export { isTimeZone } from "./calendar-time.ts";
export { invalidJsContactProperties, jsContactToVCard, patchJsContact, vcardToJsContact, type JsObject, type JsonValue } from "./jscontact.ts";
export {
	forbiddenOverride,
	icalendarToJsEvents,
	invalidJsEventProperties,
	jsAlertTime,
	jsCalendarId,
	jsDuration,
	jsEventInstance,
	jsEventOccurrences,
	jsEventOverride,
	jsEventRepeats,
	jsEventSpan,
	jsEventsToICalendar,
	localDateTime,
	utcInstant,
	withoutICalendar,
	type JsOccurrence,
} from "./jscalendar.ts";
export {
	answerCalendarInvitation,
	applyCalendarCancel,
	applyCalendarReply,
	calendarInvitationView,
	calendarPeople,
	MAX_GUESTS,
	planCalendarChange,
	validGuestAddress,
	type CalendarCancelOutcome,
	type CalendarGuest,
	type CalendarIdentity,
	type CalendarInvitationView,
	type CalendarPeople,
	type CalendarPerson,
	type CalendarReplyOutcome,
	type GuestAnswer,
	type GuestStatus,
} from "./calendar-guests.ts";
export { isOrigin, mailboxOf, schedulingMessages, type SchedulingMailbox, type SchedulingMessage, type SchedulingOptions } from "./scheduling.ts";
export {
	cleanLabelName,
	decodeModifiedUtf7,
	DEFAULT_LABEL_COLOR,
	encodeModifiedUtf7,
	fallbackLabel,
	isFlag,
	isKeyword,
	isLabelKeyword,
	keywordForLabel,
	LABEL_COLORS,
	labelKeywords,
	MAX_KEYWORD_LENGTH,
	MAX_LABEL_NAME_LENGTH,
	MAX_LABELS,
	validLabelColor,
	type MailLabel,
} from "./labels.ts";

export const VAULT_PAYLOAD_CHUNK_SIZE = 256 * 1024;
export const VAULT_MAX_PAYLOAD_CHUNKS = 16_384;

export type VaultObjectPurpose = "message" | "attachment" | "draft" | "private-key" | "public-key" | "summary" | "alias-note";

export interface VaultObjectDescriptor {
	accountId: Identifier;
	objectId: Identifier;
	purpose: VaultObjectPurpose;
}

export interface BinaryEnvelope {
	algorithm: "AES-256-GCM";
	nonce: string;
	ciphertext: string;
}

export interface PasswordKdfParameters {
	algorithm: "Argon2id";
	salt: string;
	iterations: number;
	memoryExponent: number;
	parallelism: number;
	outputLength: 32;
}

export interface PasswordKeyEnvelope extends BinaryEnvelope {
	kdf: PasswordKdfParameters;
}

export const VAULT_INGESTION_PUBLIC_KEY_LENGTH = 1624;
export const VAULT_INGESTION_PRIVATE_KEY_LENGTH = 120;
export const VAULT_ENCAPSULATED_KEY_LENGTH = 1624;

export interface WrappedKeyEnvelope {
	algorithm: "X448-MLKEM1024-HKDF-SHA512/AES-256-GCM";
	encapsulatedKey: string;
	ciphertext: string;
}

export interface EncryptedPayloadChunk {
	index: number;
	nonce: string;
	ciphertext: string;
}

export interface ChunkedPayloadEnvelope {
	algorithm: "AES-256-GCM-CHUNKED";
	chunkSize: number;
	plaintextSize: number;
	chunks: EncryptedPayloadChunk[];
}

export interface PreviousVaultKey {
	keyId: Identifier;
	encryptedPrivateIngestionKey: BinaryEnvelope;
}

export interface VaultPasskey {
	id: Identifier;
	label: string;
	credentialId: string;
	salt: string;
	wrappedRootKey: BinaryEnvelope;
	createdAt: string;
}

export interface VaultRegistration {
	version: 1;
	keyId: Identifier;
	publicIngestionKey: string;
	encryptedPrivateIngestionKey: BinaryEnvelope;
	passwordWrappedRootKey: PasswordKeyEnvelope;
	recoveryWrappedRootKey: BinaryEnvelope;
	createdAt: string;
	previousKeys?: PreviousVaultKey[];
	passkeys?: VaultPasskey[];
}

export const MAX_PREVIOUS_VAULT_KEYS = 8;
export const MAX_VAULT_PASSKEYS = 10;

export interface EncryptedVaultObject {
	version: 1;
	keyId: Identifier;
	descriptor: VaultObjectDescriptor;
	wrappedDataKey: WrappedKeyEnvelope;
	payload: ChunkedPayloadEnvelope;
}

export {
	parseEncryptedVaultObject,
	parseProtectedEnvelope,
	parseVaultRegistration,
	PROTECTED_ENVELOPE_MAX_BYTES,
	ProtocolValidationError,
	type ProtectedMessageEnvelope,
} from "./validation.ts";
export {
	decodeStoredMailMessage,
	encodeLocalStoredMailMessage,
	encodeStoredMailMessage,
	type StoredMailMessage,
	type StoredMailMessageMetadata,
} from "./mail-message.ts";
export {
	MAIL_ANALYSIS_REASONS,
	MAIL_AUTH_RESULTS,
	MAIL_RATINGS,
	MAX_ANALYSIS_ATTACHMENTS,
	MAX_ANALYSIS_SUMMARY,
	validMailAnalysis,
	type MailAiReview,
	type MailAnalysis,
	type MailAnalysisReason,
	type MailAuthResult,
	type MailRating,
} from "./mail-analysis.ts";
export {
	decodeMailSummary,
	encodeMailSummary,
	MAX_SUMMARY_BYTES,
	previewText,
	smimeEncrypted,
	summarizeMail,
	validMailSummary,
	type MailSummary,
	type MailSummaryAddress,
	type MailSummaryAttachment,
	type SummarySourceEmail,
} from "./mail-summary.ts";
export {
	applyFilterRules,
	FilterRuleError,
	MAX_FILTER_RULES,
	normalizeFilterText,
	parseFilterRules,
	type FilterActions,
	type FilterCondition,
	type FilteredMessage,
	type FilterField,
	type FilterOperator,
	type FilterOutcome,
	type FilterRule,
} from "./filter-rules.ts";
