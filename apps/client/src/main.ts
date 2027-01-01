import { chooseLanguage, formatNumber, languageChoice, languages, locale, plural, systemLanguage, t } from "./i18n.ts";
import { demoMode, leaveDemo, startDemo } from "./demo.ts";
import "./styles.css";
import {
	decodeMailSummary,
	decodeStoredMailMessage,
	encodeMailSummary,
	labelKeywords,
	summarizeMail,
	type EncryptedVaultObject,
	type MailAnalysisReason,
	type MailRating,
	type MailSummary,
	type StoredMailMessageMetadata,
	type SchedulingMessage,
} from "@rabbitmail/protocol";
import { SummaryCache } from "./summary-cache.ts";
import { UnifiedInbox, unifiedHorizon, type UnifiedRow, type UnifiedSource } from "./unified.ts";
import {
	LocalMailbox,
	discoverLocal,
	forgetLocalCache,
	localErrorText,
	localOAuthProviders,
	localOAuthSignIn,
	localUnsubscribe,
	localBackgroundEnabled,
	setLocalBackground,
	removeLocalAccount,
	saveLocalAccount,
	untrustedCertificate,
	type LocalAccount,
	type LocalAuth,
	type LocalSecurity,
	type LocalSuggestion,
	type OAuthProvider,
	type UntrustedCertificate,
	type WatchEvent,
} from "./local-mail.ts";
import { davErrorText, LocalDav, trustQuestion, untrustedDav } from "./local-dav.ts";
import { cancelDialog, confirmDialog, passphraseDialog, promptDialog, type DialogOptions } from "./dialog.ts";
import { useBackends } from "./backends.ts";
import { composeMime, newMessageId, parseAddress, type PgpSignedBody, type SmimeBody } from "./mime-compose.ts";
import clientPackage from "../package.json";
import {
	androidOpenedMailbox,
	backgroundSettings,
	setCloseToTray,
	setStartAtLogin,
	type BackgroundSettings,
	moveAndroidToBack,
	nativeAndroid,
	nativeApp,
	openPgpUnlockKey,
	rememberOpenPgpUnlockKey,
	routeExternalLinks,
	saveAndroidFile,
	setAndroidBadge,
	forgetOpenPgpUnlockKey,
	forgetSessionToken,
	sessionSlot,
	setSessionSlot,
} from "./native.ts";
import {
	activeMailboxSlot,
	addingMailbox,
	canAddMailbox,
	forgetMailbox,
	mailboxInitials,
	moveMailbox,
	newMailboxSlot,
	rememberMailbox,
	savedMailboxes,
	selectMailbox,
	startAddingMailbox,
	type SavedMailbox,
} from "./mailboxes.ts";
import { onBackButtonPress } from "@tauri-apps/api/app";
import { checkDesktopUpdates, desktopUpdateSettings, startDesktopUpdates } from "./updater.ts";
import { connectLiveUpdates, type LiveConnection } from "./live-updates.ts";
import { type BadgeNavigator, readUnread, sameUnread, showBadge, type UnreadCounts, writeUnread } from "./app-badge.ts";
import {
	closeMailNotifications,
	desktopNotificationsEnabled,
	disablePush,
	enablePush,
	noticeUnread,
	pushSetting,
	pushSupport,
	refreshPush,
	registerServiceWorker,
	setDesktopNotifications,
	setPushPreview,
	testPush,
} from "./notifications.ts";
import { LOGO_SVG } from "./logo.ts";
import { enableRailReorder } from "./rail-reorder.ts";
import { distrustSender, trustedMessage, trustedSenders, trustSender, verifiedSender } from "./remote-content.ts";
import {
	accountIcon,
	connectSenderIcons,
	disconnectSenderIcons,
	senderIcon,
	senderIconPreferences,
	senderIconsUnavailable,
	setSenderIconPreference,
	type SenderIconPreferences,
	type SenderIconView,
} from "./sender-icons.ts";
import { SEND_DELAY_CHOICES, sendDelaySeconds, setSendDelaySeconds } from "./send-delay.ts";
import { defaultMessageWrap, messageWrapEnabled, setDefaultMessageWrap, toggleMessageWrap } from "./message-wrap.ts";
import {
	dateFormatPreference,
	displayDate,
	displayDateTime,
	displayTime,
	setDateFormatPreference,
	setTimeFormatPreference,
	timeFormatPreference,
} from "./date-time-format.ts";
import { buildContacts, currentToken, insertContact, listedAddresses, suggestContacts, type Contact } from "./contacts.ts";
import { firstHeader, formatDelay, messageDetails, type MessageDetails } from "./message-details.ts";
import { setThemePreference, startTheme, themePreference, type ThemePreference } from "./theme.ts";
import {
	emailDocumentFragment,
	escapeHtml,
	hasHtmlFormatting,
	htmlToText,
	isHtmlDocument,
	isVisualEditorDocument,
	messageHtml,
	sanitizeComposeHtml,
	sanitizeEmailDocument,
	textToHtml,
} from "./compose-html.ts";
import {
	addPasskey,
	answerKeyChallenge,
	changeMasterPassword,
	createStandardVault,
	createVault,
	recoverVault,
	removePasskey,
	decryptVaultObject as decryptVaultObjectNow,
	deriveLocalStorageKey,
	encryptVaultObject,
	rotateVault,
	sealProtectedMessage,
	unlockVault,
	unlockVaultWithKey,
	unlockVaultWithPasskey,
	type UnlockedVault,
} from "@rabbitmail/vault";
import { createSignInPasskey, evaluatePasskey, passkeySignInSalt, passkeySignInSupported, passkeysSupported, useSignInPasskey } from "./passkeys.ts";
import { hasRemoteContent, mailFrameDocument, resolveInlineMailImages, sanitizeMailHtml } from "./html-mail.ts";
import PostalMime, { type Address, type Attachment, type Email, type Mailbox } from "postal-mime";
import { toSVG } from "@rabbit-company/qrcode";
import { addSignInPasskey, passkeySignIn, passkeySignInOptions, removeSignInPasskey, signInPasskeyOptions, signInPasskeys, type SignInPasskey } from "./api.ts";
import { completeSso, linkSso, ssoIdentities, ssoProviders, startSso, unlinkSso, type SsoIdentity, type SsoProvider } from "./api.ts";
import { beginSso, readSsoReturn, ssoReturnUrl, takeSsoVerifier, type SsoReturn } from "./sso.ts";
import {
	ApiError,
	beginTwoFactor,
	confirmTwoFactor,
	disableTwoFactor,
	deleteAccount,
	regenerateRecoveryCodes,
	twoFactorStatus,
	signInHistory,
	sharedMailboxes as fetchSharedMailboxes,
	openSharedMailbox,
	setSharedNotifications,
	sharedActivity,
	type SharedActivityEntry,
	listDomainSharedMailboxes,
	createDomainSharedMailbox,
	setDomainSharedMember,
	removeDomainSharedMember,
	setDomainSharedMemberName,
	type DomainSharedMailbox,
	type SharedMembership,
	type SharedRole,
	type SignInHistory,
	type SignInProtocol,
	mailRules as fetchMailRules,
	requestForwarding,
	confirmForwarding,
	removeForwarding,
	saveAutoReply,
	type MailRules,
	type TwoFactorEnrollment,
	type TwoFactorStatus,
	createDomainInvitation,
	createMailAccount,
	deleteMailAccount,
	updateMailAccount,
	currentAccount,
	updateAccountDisplayName,
	getDomainUsage,
	getDomainDns,
	getLicenseEntitlements,
	getVaultObject,
	fetchSummaries,
	putMessageSummary,
	saveDraft,
	getSignature,
	putSignature,
	deleteVaultObject,
	listDomainInvitations,
	listDomainMailboxes,
	listManagedDomains,
	listVaultObjects,
	listMailAccounts,
	changePassword,
	updateVaultRegistration,
	changeMailboxFlags,
	changeConnectedFlags,
	getConnectedMessages,
	moveConnectedMessages,
	unsubscribeOneClick,
	type ConnectedMessageState,
	deleteMailboxMessages,
	emptyMailboxTrash,
	getMailboxOverview,
	getMailboxState,
	getMailboxStorageUsage,
	getMailboxPage,
	indexMailboxMessages,
	moveMailboxMessages,
	mailReminders,
	snoozeMessages,
	unsnoozeMessages,
	setFollowUp,
	cancelFollowUp,
	type MailReminders,
	type DateRange,
	type MailboxEntry,
	type MailboxOverview,
	type MailboxStorageUsage,
	listAppPasswords,
	createAppPassword,
	deleteAppPassword,
	mailAppSettings,
	type AppPassword,
	type CreatedAppPassword,
	type MailAppSettings,
	listApiKeys,
	createApiKey,
	API_KEY_SCOPE_ORDER,
	deleteApiKey,
	type ApiKey,
	type ApiKeyScope,
	type CreatedApiKey,
	listWebhooks,
	createWebhook,
	testWebhook,
	deleteWebhook,
	type Webhook,
	type CreatedWebhook,
	type WebhookEvent,
	listSuppressions,
	addSuppression,
	removeSuppression,
	sendingReputation,
	type Suppression,
	type SendingReputation,
	fetchVaultKey,
	nativeMailStatus,
	sendNativeMail,
	scheduledMessages,
	scheduleNativeMail,
	scheduledMessage,
	rescheduleMessage,
	cancelScheduledMessage,
	type ScheduledMessage,
	login,
	logout,
	serverVersion,
	redeemLicense,
	redeemDomainManagerInvitation,
	register,
	revokeDomainInvitation,
	sendMail,
	setDomainMailboxEnabled,
	setDomainMailboxLimits,
	syncMailAccount,
	setMailAccountSyncInterval,
	testMailAccount,
	verifyManagedDomain,
	type CreatedDomainMailboxInvitation,
	type CreateServerMailAccount,
	type DomainMailbox,
	type DomainMailboxInvitation,
	type DomainDnsGuide,
	type DomainUsage,
	type LicenseEntitlements,
	type MailTransportSecurity,
	type ManagedDomain,
	type ServerMailAccount,
	type ServerAccount,
	type VaultObjectRecord,
	type MailboxMode,
} from "./api.ts";
import { filterRules, inboxUnread, saveFilterRules, searchMailbox, type FilterField, type FilterOperator, type FilterRule } from "./api.ts";
import { beginMailboxSession, currentSessionOnly } from "./api.ts";
import {
	UNREACHABLE,
	UnreachableError,
	hasStoredVaultObject,
	isOffline,
	onConnectionChange,
	reachAccount,
	sendQueuedMail,
	setOffline,
	useOfflineSource,
} from "./api.ts";
import {
	MAX_QUEUED_CHANGES,
	applyQueued,
	newChangeId,
	parseQueued,
	queuedMessageIds,
	sortQueued,
	waitingText,
	type QueuedChange,
	type QueuedSend,
} from "./offline-queue.ts";
import {
	OFFLINE_MESSAGE_CHOICES,
	OfflineCopy,
	destroyOfflineCopy,
	dropShell,
	keepOffline,
	keepShell,
	loadOfflineAccount,
	offlineKept,
	offlineMessages,
	saveOfflineAccount,
	setOfflineMessages,
	type OfflineAccount,
} from "./offline.ts";
import { forgetImport, importState, runImport, startImport, stopImport, updateImport, type ImportState } from "./api.ts";
import { listVaultObjectsByKey, putVaultObject, replaceVaultKey, retireVaultKey, vaultKeyChallenge, vaultKeyStatus } from "./api.ts";
import { publishedKeys, publishKey, unpublishKey, type PublishedKey } from "./api.ts";
import { createProtectedMessage } from "./api.ts";
import type { MailAccount, MailMessage } from "./data.ts";
import {
	addInvitation,
	answerInvitation,
	inspectInvitation,
	recordInvitationReply,
	removeCancelledEvent,
	updateInvitedEvent,
	setCalendarMailer,
	type InvitationInfo,
	calendarScreen,
	captureCalendarView,
	closeCalendarDialog,
	eventSchedule,
	handleCalendarAction,
	loadCalendar,
	refreshCalendarQuietly,
	rememberCalendarFields,
	resetCalendar,
	setConnectionUser,
	restoreCalendarView,
	showCalendarDay,
	submitCalendarForm,
} from "./calendar.ts";
import { installSelectMenus } from "./select-menu.ts";
import { morph } from "./morph.ts";
import { installDatePickers } from "./date-picker.ts";
import { calendarInvitation } from "./calendar-invitation.ts";
import { exportMailbox, safeName, type ExportFormat, type ExportItem, type ExportProgress, type ExportSink } from "./mailbox-export.ts";
import {
	addressBookScreen,
	closeContactDialog,
	handleAddressBookAction,
	loadAddressBook,
	refreshAddressBook,
	openContactDraft,
	rememberContactField,
	resetAddressBook,
	savedContacts,
	submitContactForm,
} from "./address-book.ts";
import {
	handleAliasAction,
	loadPrivateAliases,
	reencryptAliasNotes,
	privateAliasesSection,
	rememberAliasField,
	resetPrivateAliases,
	submitAliasForm,
	type AliasContext,
} from "./private-aliases.ts";
import { handleProtectedAction, loadProtectedLinks, protectedLinksSection, resetProtectedLinks } from "./protected-links.ts";
import {
	encodeProtectedPayload,
	protectedPayloadBytes,
	PROTECTED_DEFAULT_DAYS,
	PROTECTED_EXPIRY_CHOICES,
	PROTECTED_MAX_PAYLOAD_BYTES,
	PROTECTED_MAX_RECIPIENTS,
	PROTECTED_MIN_PASSWORD,
} from "./protected-mail.ts";
import { icon } from "./icons.ts";
import { toast } from "./toast.ts";
import {
	addLabel,
	countLocalLabels,
	editLabel,
	labelChips,
	labelFor,
	labelFormKey,
	labelMenu,
	labelNavigation,
	labelSettingsSection,
	labelState,
	labelView,
	labelViewId,
	rememberLabelField,
	removeLabel,
	setServerLabels,
	useLocalLabels,
} from "./labels.ts";
import type { KeyUse } from "@rabbitmail/openpgp";
import { previewWithoutQuote, splitQuotedHtml, splitQuotedText } from "./quotes.ts";
import { conversationViewEnabled, groupConversations, setConversationView, type Conversation } from "./threads.ts";
import {
	MIN_KEY_PASSPHRASE,
	canSignWithKey,
	clearKeyringPassphrase,
	contactKeyText,
	createOwnKey,
	describeState,
	encryptDraft,
	findRecipientKeys,
	forgetProtectedKeys,
	importContactKeys,
	importOwnKeys,
	keepKeysOnDevice,
	keyring,
	keyringUnlockKey,
	markKeyBackedUp,
	missingKeys,
	openProtected,
	ownAutocrypt,
	privateKeyBackup,
	protectedPrivateKey,
	publicKeyText,
	removeContactKey,
	removeOwnKey,
	resetKeyring,
	setKeyringPassphrase,
	signDraftOpenPgp,
	startKeyring,
	startStoredKeyring,
	storeKeysOnServer,
	unlockKeyring,
	unlockKeyringWithKey,
	type ListedKey,
	type PgpState,
} from "./openpgp.ts";
import { closeLocalKeyStore, localKeyStore } from "./local-openpgp.ts";
import {
	canSignAs,
	contactCertificateText,
	contactCertificateViews,
	encryptDraftSmime,
	exportOwnCertificate,
	importContactCertificates,
	importOwnCertificate,
	openSmime,
	ownCertificateText,
	ownCertificateViews,
	removeContactCertificate,
	removeOwnCertificate,
	setCertificateTrusted,
	signDraft,
	smimeCandidate,
	smimeReadiness,
	syncSmime,
	type CertificateFacts,
} from "./smime.ts";
import { destroyDeviceKeys, deviceKeys, deviceKeysExist } from "./device-keys.ts";
import { LocalFilters } from "./local-filters.ts";
import { LocalSnooze } from "./local-snooze.ts";

type Folder = MailMessage["folder"];
type MobileView = "navigation" | "messages" | "reader";

interface ComposeState {
	open: boolean;
	sent: boolean;
	busy: boolean;
	error: string;
	accountId: string;
	to: string;
	cc: string;
	bcc: string;
	showCopies: boolean;
	subject: string;
	html: string;
	htmlMode: boolean;
	result: string;
	inReplyTo: string;
	references: string[];
	attachments: ComposeAttachment[];
	attaching: boolean;
	draftId: string;
	dirty: boolean;
	draftSaving: boolean;
	draftStatus: string;
	encrypt: boolean;
	sign: "default" | "off" | SignMethod;
	keyStatus: string;
	countdown: number;
	scheduling: boolean;
	scheduleAt: string;
	scheduledFor: string;
	protect: boolean;
	protectPassword: string;
	protectConfirm: string;
	protectHint: string;
	protectDays: number;
	remind: boolean;
	remindDays: number;
	waiting: boolean;
}

interface ComposeAttachment {
	name: string;
	type: string;
	content: Uint8Array;
}

const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_COMPOSE_ATTACHMENTS = 50;

const BUILT_IN_FOLDERS: Record<string, string> = {
	inbox: "INBOX",
	snoozed: "Snoozed",
	sent: "Sent",
	drafts: "Drafts",
	archive: "Archive",
	junk: "Junk",
	trash: "Trash",
};

function folderIdFor(name: string): string {
	const lower = name.toLowerCase();
	return lower in BUILT_IN_FOLDERS ? lower : `custom:${name}`;
}

function folderNameFor(id: string): string {
	return BUILT_IN_FOLDERS[id] ?? id.replace(/^custom:/u, "");
}

type AuthStage = "checking" | "login" | "register" | "unlock" | "recover" | "recovery" | "ready" | "local" | "connect";

interface AuthState {
	stage: AuthStage;
	serverUrl: string;
	email: string;
	authenticationPassword: string;
	masterPassword: string;
	confirmMasterPassword: string;
	invitationCode: string;
	mode: MailboxMode;
	busy: boolean;
	error: string;
	notice: string;
	account?: ServerAccount;
	recoveryCode: string;
	recoverySaved: boolean;
	twoFactorRequired: boolean;
	twoFactorCode: string;
}

interface SyncState {
	status: "idle" | "syncing" | "ready" | "error";
	objectCount: number;
	error: string;
	storage: MailboxStorageUsage | null;
}

interface MailAccountsState {
	items: ServerMailAccount[];
	nativeSending: boolean;
	nativeAddresses: string[];
	maxMessageBytes: number;
	scheduledLimit: number;
	protectedMessages: boolean;
	loading: boolean;
	testingId: string;
	syncingId: string;
	message: string;
	error: string;
}

interface MailAccountDraft {
	open: boolean;
	editingId: string;
	busy: boolean;
	error: string;
	label: string;
	email: string;
	displayName: string;
	imapHost: string;
	imapPort: string;
	imapSecurity: MailTransportSecurity;
	imapUsername: string;
	imapPassword: string;
	smtpHost: string;
	smtpPort: string;
	smtpSecurity: MailTransportSecurity;
	smtpUsername: string;
	smtpPassword: string;
}

interface DomainManagementState {
	open: boolean;
	loading: boolean;
	busy: boolean;
	domains: ManagedDomain[];
	selectedDomainId: string;
	mailboxes: DomainMailbox[];
	invitations: DomainMailboxInvitation[];
	usage: DomainUsage;
	dns?: DomainDnsGuide;
	entitlements: LicenseEntitlements;
	invitationEmail: string;
	invitationDays: string;
	invitationStorageMiB: string;
	invitationMonthlySends: string;
	licenseKey: string;
	managerInvitationCode: string;
	createdInvitation?: CreatedDomainMailboxInvitation;
	message: string;
	error: string;
}

function defaultServerUrl(): string {
	if (nativeApp) {
		return location.port === "3001" ? "http://localhost:3000" : "";
	}

	return location.port === "3001" ? "http://localhost:3000" : location.origin;
}

function normalizeServerUrl(value: string): string {
	try {
		const url = new URL(value);
		const pageHost = window.location.hostname;
		const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

		if (loopbackHosts.has(pageHost) && loopbackHosts.has(url.hostname)) {
			url.hostname = pageHost;
		}

		return url.origin;
	} catch {
		return value.trim().replace(/\/+$/u, "");
	}
}

const builtInFolderItems: Array<{ id: Folder; label: string; icon: string }> = [
	{ id: "inbox", label: t("Inbox"), icon: "inbox" },
	{ id: "snoozed", label: t("Snoozed"), icon: "clock" },
	{ id: "sent", label: t("Sent"), icon: "send" },
	{ id: "drafts", label: t("Drafts"), icon: "draft" },
	{ id: "archive", label: t("Archive"), icon: "archive" },
	{ id: "junk", label: t("Junk"), icon: "shield" },
	{ id: "trash", label: t("Trash"), icon: "trash" },
];

const STARRED_VIEW = "starred";

function crossFolderView(folder: string): boolean {
	return folder === STARRED_VIEW || labelView(folder) !== null;
}

function navigationItems(): Array<{ id: Folder; label: string; icon: string }> {
	const items = folderItems();
	const after = items.findIndex((item) => item.id === "snoozed") + 1 || items.findIndex((item) => item.id === "inbox") + 1;
	return [...items.slice(0, after), { id: STARRED_VIEW, label: t("Starred"), icon: "star" }, ...items.slice(after)];
}

function folderItems(): Array<{ id: Folder; label: string; icon: string }> {
	if (localMode()) {
		const map = local.mailbox?.map;
		return [
			...builtInFolderItems.filter((item) => item.id === "inbox" || map?.roles.has(item.id as never)),
			...(map?.custom ?? []).map((folder) => ({ id: folder.id, label: folder.label, icon: "folder" })),
		];
	}

	const builtIn = remindersAvailable() ? builtInFolderItems : builtInFolderItems.filter((item) => item.id !== "snoozed");
	return [...builtIn, ...state.customFolders.map((name) => ({ id: `custom:${name}`, label: name, icon: "folder" }))];
}

function localDay(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function rangeActive(): boolean {
	return state.range.from !== "" || state.range.to !== "";
}

function rangeDay(value: string): string {
	return displayDate(new Date(`${value}T00:00:00`));
}

function rangeText(): string {
	const { from, to } = state.range;
	if (from && to) return t("{from} to {until}", { from: rangeDay(from), until: rangeDay(to) });
	return from ? t("Since {date}", { date: rangeDay(from) }) : t("Until {date}", { date: rangeDay(to) });
}

function rangeChip(): string {
	if (serverless() || !rangeActive()) return "";
	const text = rangeText();
	return `<button type="button" class="range-chip" data-action="clear-range" aria-label="${t("Only showing mail in this range: {range}. Show mail from every date", { range: escape(text) })}" title="${t("Show mail from every date")}">${icon("calendar", 13)}<span>${escape(text)}</span>${icon("x", 13)}</button>`;
}

function rangePanel(): string {
	if (serverless() || !rangeOpen) return "";
	return `<div class="range-bar"><label for="range-from"><span>${t("From")}</span><input id="range-from" name="range-from" data-change="range-from" type="date" value="${escape(state.range.from)}" max="${escape(state.range.to || localDay(new Date()))}"></label><label for="range-to"><span>${t("To")}</span><input id="range-to" name="range-to" data-change="range-to" type="date" value="${escape(state.range.to)}" min="${escape(state.range.from)}"></label>${rangeActive() ? `<button type="button" data-action="clear-range">${t("Clear")}</button>` : ""}</div>`;
}

function selectedRange(): DateRange {
	const from = /^\d{4}-\d{2}-\d{2}$/u.test(state.range.from) ? new Date(`${state.range.from}T00:00:00`) : null;
	const to = /^\d{4}-\d{2}-\d{2}$/u.test(state.range.to) ? new Date(`${state.range.to}T00:00:00`) : null;

	if (to) {
		to.setDate(to.getDate() + 1);
	}

	return {
		...(from && Number.isFinite(from.valueOf()) && { since: from.toISOString() }),
		...(to && Number.isFinite(to.valueOf()) && { until: to.toISOString() }),
	};
}

const resettable: Array<{ target: Record<string, unknown>; initial: Record<string, unknown> }> = [];

function fresh<T extends object>(value: T): T {
	resettable.push({ target: value as Record<string, unknown>, initial: structuredClone(value) as Record<string, unknown> });
	return value;
}

function restoreFresh(): void {
	for (const { target, initial } of resettable) {
		for (const key of Object.keys(target)) {
			if (!(key in initial)) {
				delete target[key];
			}
		}

		Object.assign(target, structuredClone(initial));
	}
}

function decryptVaultObject(...values: Parameters<typeof decryptVaultObjectNow>): ReturnType<typeof decryptVaultObjectNow> {
	return currentSessionOnly(decryptVaultObjectNow(...values));
}

function parseMail(...values: Parameters<typeof PostalMime.parse>): ReturnType<typeof PostalMime.parse> {
	return currentSessionOnly(PostalMime.parse(...values));
}

let refreshingMail = false;
let rangeOpen = false;
let localChanges = 0;
let refreshing = false;
const messageCache = new Map<string, MailMessage>();
const vaultMetadata = new Map<string, MailboxEntry>();
const mailboxEntries = new Map<string, MailboxEntry>();
const pagedRecords = new Map<string, VaultObjectRecord>();
let otherAccountRecords: VaultObjectRecord[] = [];
const connectedEntries = new Map<string, ConnectedMessageState>();
const CONNECTED_FOLDERS = new Set(["inbox", "archive", "junk", "trash"]);
const folderPages = new Map<string, { next: string | null; pages: number }>();

function pageKey(folder: string): string {
	return crossFolderView(folder) ? `\u0000${folder}` : folderNameFor(folder);
}
const folderTotals = new Map<string, { total: number; unread: number }>();
let starredTotals: { total: number; unread: number } | null = null;
let pageLoading = "";
const fullMessages = new Map<string, MailMessage>();
const calendarInviteStatus = new Map<string, { text: string; state: "busy" | "added" | "failed"; answer?: string }>();
const calendarInviteInfo = new Map<string, InvitationInfo | null>();
type DetailsTab = "overview" | "route" | "headers" | "source";
const details: {
	open: boolean;
	messageId: string;
	tab: DetailsTab;
	loading: boolean;
	error: string;
	query: string;
	data: MessageDetails | null;
	raw: Uint8Array<ArrayBuffer> | null;
} = fresh({
	open: false,
	messageId: "",
	tab: "overview",
	loading: false,
	error: "",
	query: "",
	data: null,
	raw: null,
});
const loadingMessages = new Set<string>();
const messageErrors = new Map<string, string>();
const FULL_MESSAGE_CACHE = 40;
const SUMMARY_BATCH = 100;
const BACKFILL_WORKERS = 3;
const LIST_PAGE = 100;
const DRAFT_DELAY = 2500;
let summaryCache: SummaryCache | undefined;
let offlineCopy: OfflineCopy | undefined;
const UNIFIED_KEY = "rabbitmail.allInboxes";
const KEEP_UNLOCKED_KEY = "rabbitmail.keepUnlocked";
const UNIFIED_REFRESH_MS = 5 * 60 * 1000;
let unifiedOn = localStorage.getItem(UNIFIED_KEY) === "on";
let unifiedSession = "";
let unifiedTimer: ReturnType<typeof setInterval> | undefined;
let unifiedOlderLoading = false;
const PENDING_PAGES = 25;
let pendingOpen: { slot: string; id: string; pages: number } | null = null;
const keptVaults = new Map<string, UnlockedVault>();
const unified = new UnifiedInbox({ keptVault: (slot) => keptVaults.get(slot), entry: summaryEntry, changed: unifiedChanged });
let queued: QueuedChange[] = [];
let flushing: { copy: OfflineCopy; work: Promise<void> } | undefined;
const composeKeys = new WeakMap<ComposeState, string>();
const OFFLINE_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
const OFFLINE_REFRESH_MS = 10 * 60 * 1000;
const KEPT_REFRESH_DELAY_MS = 4000;
let keptRefresh: ReturnType<typeof setTimeout> | undefined;
let changesInFlight = 0;
let offlineRefresh: ReturnType<typeof setInterval> | undefined;
const notKeptOffline = new Set<string>();
const offlineDownload = { run: 0, done: 0, wanted: 0 };
let standardVaultKey: string | undefined;
const frameHeights = new Map<string, number>();

const state = fresh({
	view: "mail" as "mail" | "calendar" | "scheduled" | "contacts",
	customFolders: [] as string[],
	range: { from: "", to: "" },
	readerMenuOpen: false,
	securityMessageId: "",
	storageDetailsOpen: false,
	remoteImagesFor: "",
	messages: [] as MailMessage[],
	profileId: "all",
	accountFilter: "",
	folder: "inbox" as Folder,
	selectedId: "m1",
	listLimit: LIST_PAGE,
	query: "",
	mobileView: "messages" as MobileView,
	auth: {
		stage: "checking",
		serverUrl: normalizeServerUrl(localStorage.getItem("rabbitmail.serverUrl") ?? defaultServerUrl()),
		email: "",
		authenticationPassword: "",
		masterPassword: "",
		confirmMasterPassword: "",
		invitationCode: "",
		mode: "zero-access",
		busy: false,
		error: "",
		notice: "",
		recoveryCode: "",
		recoverySaved: false,
		twoFactorRequired: false,
		twoFactorCode: "",
	} as AuthState,
	sync: {
		status: "idle",
		objectCount: 0,
		error: "",
		storage: null,
	} as SyncState,
	mailAccounts: {
		items: [],
		nativeSending: false,
		nativeAddresses: [],
		maxMessageBytes: DEFAULT_MAX_MESSAGE_BYTES,
		scheduledLimit: 0,
		protectedMessages: false,
		loading: false,
		testingId: "",
		syncingId: "",
		message: "",
		error: "",
	} as MailAccountsState,
	mailAccountDraft: {
		open: false,
		busy: false,
		error: "",
		label: "",
		email: "",
		displayName: "",
		imapHost: "",
		imapPort: "993",
		imapSecurity: "tls",
		imapUsername: "",
		imapPassword: "",
		smtpHost: "",
		smtpPort: "587",
		smtpSecurity: "starttls",
		smtpUsername: "",
		smtpPassword: "",
	} as MailAccountDraft,
	domainManagement: {
		open: false,
		loading: false,
		busy: false,
		domains: [],
		selectedDomainId: "",
		mailboxes: [],
		invitations: [],
		usage: {
			accountCount: 0,
			activeInvitations: 0,
			storageUsedBytes: 0,
			sentThisMonth: 0,
		},
		entitlements: {
			scope: "account",
			domainId: null,
			activeStorageBytes: 0,
			storageGrants: [],
			sendCreditsTotal: 0,
			sendCreditsUsed: 0,
			sendCreditsRemaining: 0,
		},
		invitationEmail: "",
		invitationDays: "7",
		invitationStorageMiB: "",
		invitationMonthlySends: "",
		licenseKey: "",
		managerInvitationCode: "",
		message: "",
		error: "",
	} as DomainManagementState,
	compose: {
		open: false,
		sent: false,
		busy: false,
		error: "",
		accountId: "",
		to: "",
		cc: "",
		bcc: "",
		showCopies: false,
		subject: "",
		html: "",
		htmlMode: false,
		result: "",
		inReplyTo: "",
		references: [],
		attachments: [],
		attaching: false,
		draftId: "",
		dirty: false,
		draftSaving: false,
		draftStatus: "",
		encrypt: false,
		sign: "default",
		keyStatus: "",
		countdown: 0,
		scheduling: false,
		scheduleAt: "",
		scheduledFor: "",
		protect: false,
		protectPassword: "",
		protectConfirm: "",
		protectHint: "",
		protectDays: PROTECTED_DEFAULT_DAYS,
		remind: false,
		remindDays: 3,
		waiting: false,
	} as ComposeState,
});

let unlockedVault: UnlockedVault | undefined;

interface ConnectForm {
	slot: string;
	editing: boolean;
	email: string;
	displayName: string;
	password: string;
	smtpPassword: string;
	advanced: boolean;
	imapHost: string;
	imapPort: string;
	imapSecurity: LocalSecurity;
	imapUsername: string;
	smtpHost: string;
	smtpPort: string;
	smtpSecurity: LocalSecurity;
	smtpUsername: string;
	protocol: "imap" | "jmap";
	jmapUrl: string;
	jmapUsername: string;
	pinned: { imap?: string; smtp?: string; jmap?: string };
	trust: UntrustedCertificate | null;
	note: string;
	auth: LocalAuth;
	oauth: OAuthProvider | "";
	providers: OAuthProvider[];
	detectedFor: string;
	busy: boolean;
	status: string;
	error: string;
}

function blankConnect(): ConnectForm {
	return {
		slot: "",
		editing: false,
		email: "",
		displayName: "",
		password: "",
		smtpPassword: "",
		advanced: false,
		imapHost: "",
		imapPort: "993",
		imapSecurity: "tls",
		imapUsername: "",
		smtpHost: "",
		smtpPort: "465",
		smtpSecurity: "tls",
		smtpUsername: "",
		protocol: "imap",
		jmapUrl: "",
		jmapUsername: "",
		pinned: {},
		trust: null,
		note: "",
		auth: "password",
		oauth: "",
		providers: [],
		detectedFor: "",
		busy: false,
		status: "",
		error: "",
	};
}

const connect: ConnectForm = blankConnect();
const local = {
	mailbox: null as LocalMailbox | null,
	dav: null as LocalDav | null,
	filters: null as LocalFilters | null,
	snooze: null as LocalSnooze | null,
	wakeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
	automationError: "",
	extra: new Set<string>(),
	countsAt: 0,
};

function localMode(): boolean {
	return state.auth.stage === "local";
}

function serverless(): boolean {
	return state.auth.stage === "local";
}

function localAccountView(): MailAccount | null {
	const account = local.mailbox?.account;

	if (!account) {
		return null;
	}

	const name = account.displayName.trim();
	const words = name.split(/\s+/u).filter(Boolean);
	const initials = words.length > 1 ? `${words[0]![0] ?? ""}${words.at(-1)?.[0] ?? ""}`.toUpperCase() : name.slice(0, 2).toUpperCase();
	return {
		id: `local:${account.id}`,
		address: account.email,
		label: name || account.email,
		color: accountColor(account.id),
		initials: initials || account.email.slice(0, 2).toUpperCase(),
	};
}

const mailApps = fresh({
	items: [] as AppPassword[],
	settings: { submission: null, imap: null, jmap: null } as MailAppSettings,
	label: "",
	created: null as CreatedAppPassword | null,
	busy: false,
	error: "",
});

const sendApi = fresh({
	items: [] as ApiKey[],
	label: "",
	scopes: ["send"] as ApiKeyScope[],
	expiry: "90",
	addresses: "",
	created: null as CreatedApiKey | null,
	webhooks: [] as Webhook[],
	webhookUrl: "",
	webhookEvents: ["delivery"] as WebhookEvent[],
	createdWebhook: null as CreatedWebhook | null,
	suppressionsShown: false,
	suppressions: [] as Suppression[],
	suppressionTotal: 0,
	suppressionSearch: "",
	suppressionSearched: "",
	suppressionPage: 0,
	suppressionEmail: "",
	reputation: null as SendingReputation | null,
	busy: false,
	message: "",
	error: "",
});

const twoFactor = fresh({
	status: null as TwoFactorStatus | null,
	enrollment: null as TwoFactorEnrollment | null,
	recoveryCodes: null as string[] | null,
	password: "",
	code: "",
	busy: false,
	message: "",
	error: "",
});

const signature = fresh({
	saved: "",
	draft: "",
	htmlMode: false,
	loaded: false,
	busy: false,
	message: "",
	error: "",
});

const rules = fresh({
	state: null as MailRules | null,
	target: "",
	code: "",
	autoReply: { enabled: false, subject: "", body: "", startsOn: "", endsOn: "" },
	busy: false,
	message: "",
	error: "",
});

const security = fresh({
	currentPassword: "",
	newPassword: "",
	confirmPassword: "",
	currentMaster: "",
	newMaster: "",
	confirmMaster: "",
	recoveryCode: "",
	busy: false,
	message: "",
	error: "",
});

const accountDeletion = fresh({
	password: "",
	code: "",
	busy: false,
	error: "",
});

const accountProfile = fresh({
	draft: "",
	busy: false,
	message: "",
	error: "",
});

const passkeyForm = fresh({
	label: "",
	master: "",
	password: "",
	code: "",
	busy: false,
	message: "",
	error: "",
	signIn: null as SignInPasskey[] | null,
	loadError: "",
});

const singleSignOn = {
	providers: [] as SsoProvider[],
	providersFor: "",
	timer: 0,
	pending: null as { handoff: string; verifier: string } | null,
	returned: null as SsoReturn | null,
};

const ssoForm = fresh({
	identities: null as SsoIdentity[] | null,
	providers: [] as SsoProvider[],
	provider: "",
	password: "",
	code: "",
	busy: false,
	loadError: "",
});

function scheduleSsoProviders(): void {
	if (nativeApp || singleSignOn.providersFor === normalizeServerUrl(state.auth.serverUrl)) {
		return;
	}

	clearTimeout(singleSignOn.timer);

	if (!singleSignOn.providersFor) {
		void loadSsoProviders();
		return;
	}

	singleSignOn.timer = window.setTimeout(() => void loadSsoProviders(), 400);
}

async function loadSsoProviders(): Promise<void> {
	const serverUrl = normalizeServerUrl(state.auth.serverUrl);

	if (nativeApp || singleSignOn.providersFor === serverUrl) {
		return;
	}

	singleSignOn.providers = [];

	singleSignOn.providersFor = serverUrl;

	try {
		const providers = await ssoProviders(serverUrl);

		if (singleSignOn.providersFor === serverUrl) {
			singleSignOn.providers = providers;
			render();
		}
	} catch {
		if (singleSignOn.providersFor === serverUrl) {
			singleSignOn.providers = [];
		}
	}
}

async function submitSsoSignIn(providerId: string): Promise<void> {
	state.auth.serverUrl = normalizeServerUrl(state.auth.serverUrl);
	state.auth.busy = true;
	state.auth.error = "";
	state.auth.notice = "";
	render();

	try {
		localStorage.setItem("rabbitmail.serverUrl", state.auth.serverUrl);
		const challenge = await beginSso(state.auth.serverUrl, sessionSlot());
		location.assign(await startSso(state.auth.serverUrl, providerId, challenge, ssoReturnUrl()));
	} catch (error) {
		state.auth.error = error instanceof Error ? error.message : t("Single sign-on could not be started");
		state.auth.busy = false;
		render();
	}
}

async function finishSsoSignIn(handoff: string): Promise<void> {
	const saved = takeSsoVerifier();

	if (!saved || saved.slot !== sessionSlot()) {
		state.auth.stage = "login";
		state.auth.error = t("This sign-in was started in another tab or has expired. Start it again");
		render();
		return;
	}

	state.auth.serverUrl = normalizeServerUrl(saved.serverUrl);
	singleSignOn.pending = { handoff, verifier: saved.verifier };
	await submitSsoCode();
}

async function submitSsoCode(): Promise<void> {
	const pending = singleSignOn.pending;

	if (!pending) {
		return;
	}

	state.auth.busy = true;
	state.auth.error = "";
	render();

	try {
		const account = await completeSso(state.auth.serverUrl, pending.handoff, pending.verifier, state.auth.twoFactorRequired ? state.auth.twoFactorCode : "");
		singleSignOn.pending = null;
		rememberActiveMailbox(account);
		state.auth.account = account;
		state.auth.email = account.email;
		state.auth.stage = "unlock";
		state.auth.authenticationPassword = "";
		state.auth.masterPassword = "";
		state.auth.twoFactorRequired = false;
		state.auth.twoFactorCode = "";

		if (account.mode === "standard") {
			await openStandardVault(account);
		}
	} catch (error) {
		const asked = error instanceof ApiError && error.twoFactorRequired;
		const firstPrompt = asked && !state.auth.twoFactorRequired;
		state.auth.stage = "login";
		state.auth.twoFactorCode = "";

		if (asked) {
			state.auth.twoFactorRequired = true;
		} else {
			singleSignOn.pending = null;
			state.auth.twoFactorRequired = false;
		}

		state.auth.error = firstPrompt ? "" : error instanceof Error ? error.message : t("Single sign-on failed");
	} finally {
		state.auth.busy = false;
		render();
	}
}

function cancelSsoSignIn(): void {
	singleSignOn.pending = null;
	state.auth.twoFactorRequired = false;
	state.auth.twoFactorCode = "";
	state.auth.error = "";
	state.auth.stage = "login";
}

async function loadSsoIdentities(): Promise<void> {
	if (serverless() || nativeApp) {
		return;
	}

	try {
		const loaded = await ssoIdentities(state.auth.serverUrl);
		ssoForm.identities = loaded.identities;
		ssoForm.providers = loaded.providers;
		ssoForm.provider = loaded.providers.some((provider) => provider.id === ssoForm.provider) ? ssoForm.provider : (loaded.providers[0]?.id ?? "");
		ssoForm.loadError = "";
	} catch (error) {
		ssoForm.loadError = error instanceof Error ? error.message : t("Linked sign-ins could not be loaded");
	}

	render();
}

async function submitLinkSso(): Promise<void> {
	if (!ssoForm.provider) {
		return;
	}

	ssoForm.busy = true;
	render();

	try {
		location.assign(await linkSso(state.auth.serverUrl, ssoForm.provider, ssoReturnUrl(), ssoForm.password, twoFactor.status?.enabled ? ssoForm.code : ""));
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The sign-in could not be linked"), "error");
		ssoForm.busy = false;
		render();
	}
}

async function removeSsoIdentity(id: string): Promise<void> {
	const identity = ssoForm.identities?.find((entry) => entry.id === id);

	if (
		!identity ||
		!(await confirmDialog({
			title: t("Remove the {providerName} sign-in?", { providerName: identity.providerName }),
			message: t("Sessions started with it are signed out at once. You can link it again later."),
			confirm: t("Remove sign-in"),
			danger: true,
		}))
	) {
		return;
	}

	ssoForm.busy = true;
	render();

	try {
		ssoForm.identities = await unlinkSso(state.auth.serverUrl, id);
		toast(t("The {providerName} sign-in was removed.", { providerName: identity.providerName }));
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The sign-in could not be removed"), "error");
	} finally {
		ssoForm.busy = false;
		render();
	}
}

function ssoSection(): string {
	if (nativeApp || !state.auth.account || (ssoForm.providers.length === 0 && !ssoForm.identities?.length)) {
		return "";
	}

	const zeroAccess = state.auth.account.mode === "zero-access";
	const disabled = ssoForm.busy ? "disabled" : "";
	const linked = ssoForm.identities ?? [];
	const unlinked = ssoForm.providers.filter((provider) => !linked.some((identity) => identity.providerId === provider.id));
	const field = (label: string, name: string, value: string, type: string, autocomplete: string) =>
		`<label for="${name}"><span>${label}</span><input id="${name}" name="${name}" data-input="${name}" type="${type}" value="${escape(value)}" autocomplete="${autocomplete}" spellcheck="false" autocapitalize="off" required></label>`;
	const items = linked.map(
		(identity) =>
			`<li><span><strong>${escape(identity.providerName)}</strong><small>${escape(identity.label)}</small><small>${identity.lastUsedAt ? t("Linked {date}, last used {used}", { date: escape(displayDate(new Date(identity.createdAt))), used: escape(displayDate(new Date(identity.lastUsedAt))) }) : t("Linked {date}", { date: escape(displayDate(new Date(identity.createdAt))) })}</small></span><button type="button" class="text-button" data-action="sso-unlink" data-identity="${escape(identity.id)}" ${disabled}>${t("Remove")}</button></li>`,
	);
	const selected = unlinked.find((provider) => provider.id === ssoForm.provider) ?? unlinked[0];
	const form = selected
		? `
      <form class="license-redeem-form security-form" data-form="link-sso">
        ${
					unlinked.length > 1
						? `<label for="sso-provider"><span>${t("Provider")}</span><select id="sso-provider" name="sso-provider" data-input="sso-provider">${unlinked.map((provider) => `<option value="${escape(provider.id)}" ${provider.id === selected.id ? "selected" : ""}>${escape(provider.name)}</option>`).join("")}</select></label>`
						: ""
				}
        ${field(t("Your password"), "sso-password", ssoForm.password, "password", "current-password")}
        ${twoFactor.status?.enabled ? field(t("Code or recovery code"), "sso-code", ssoForm.code, "text", "one-time-code") : ""}
        <button class="secondary-button" type="submit" ${disabled}>${ssoForm.busy ? t("Opening the provider") : t("Link {name}", { name: escape(selected.name) })}</button>
      </form>`
		: "";

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Sign in")}</span><h3>${t("Single sign-on")}</h3></div></div>
      <p class="domain-help">${t("Sign in to this mailbox with your organization's account instead of your password.")}${zeroAccess ? ` ${t("The master password is still needed to unlock the mailbox, because the provider never sees your keys.")}` : ""}${twoFactor.status?.enabled ? ` ${t("The code from your authenticator app is still asked for.")}` : ""} ${twoFactor.status?.enabled ? t("Mail apps keep using app passwords. Linking asks for your password and a code and sends you an email.") : t("Mail apps keep using app passwords. Linking asks for your password and sends you an email.")}</p>
      ${ssoForm.loadError ? `<p class="domain-help">${escape(ssoForm.loadError)}</p>` : ""}
      ${items.length > 0 ? `<ul class="passkey-list">${items.join("")}</ul>` : ""}
      ${form}
    </section>`;
}

async function loadPasskeys(): Promise<void> {
	if (serverless()) {
		return;
	}

	try {
		passkeyForm.signIn = await signInPasskeys(state.auth.serverUrl);
		passkeyForm.loadError = "";
	} catch (error) {
		passkeyForm.loadError = error instanceof Error ? error.message : t("Passkeys could not be loaded");
	}

	render();
}

const keyRotation = fresh({
	open: false,
	currentMaster: "",
	newMaster: "",
	confirmMaster: "",
	busy: false,
	running: false,
	remaining: null as number | null,
	failed: new Set<string>(),
	recoveryCode: "",
	message: "",
	error: "",
});

const rootElement = document.querySelector<HTMLDivElement>("#root");

if (!rootElement) {
	throw new Error(t("RabbitMail root element is missing"));
}

const root = rootElement;
installSelectMenus();
installDatePickers();

function escape(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function accountById(id: string): MailAccount {
	const account = activeAccounts().find((item) => item.id === id);

	if (!account) {
		return {
			id,
			address: t("Unknown account"),
			label: t("Unknown account"),
			color: accountColor(id),
			initials: "?",
		};
	}

	return account;
}

function serverAccountView(account: ServerMailAccount): MailAccount {
	return {
		id: account.id,
		address: account.email,
		label: account.label,
		color: accountColor(account.id),
		initials: accountInitials(account),
	};
}

function nativeAccountView(): MailAccount | null {
	const account = state.auth.account;

	if (!account) {
		return null;
	}

	const displayName = account.displayName?.trim() ?? "";
	const words = displayName.split(/\s+/u).filter(Boolean);
	const initials = words.length > 1 ? `${words[0]![0] ?? ""}${words.at(-1)?.[0] ?? ""}`.toUpperCase() : displayName.slice(0, 2).toUpperCase();

	return {
		id: `native:${account.id}`,
		address: account.email,
		label: displayName || t("RabbitMail mailbox"),
		color: accountColor(account.id),
		initials: initials || account.email.slice(0, 2).toUpperCase(),
	};
}

function activeAccounts(): MailAccount[] {
	if (localMode()) {
		const view = localAccountView();
		return view ? [view] : [];
	}

	const native = nativeAccountView();
	return [...(native ? [native] : []), ...state.mailAccounts.items.map(serverAccountView)];
}

function aliasContext(): AliasContext | null {
	const account = state.auth.account;

	if (state.auth.stage !== "ready" || !account) {
		return null;
	}

	return {
		serverUrl: state.auth.serverUrl,
		accountId: account.id,
		registration: account.vaultRegistration,
		vault: unlockedVault,
		changed: () => {
			void nativeMailStatus(state.auth.serverUrl)
				.then((status) => {
					state.mailAccounts.nativeAddresses = status.addresses;
				})
				.catch(() => undefined);
		},
	};
}

function sharedAccess() {
	return state.auth.account?.shared;
}

function canWrite(): boolean {
	return sharedAccess()?.role !== "read";
}

const SHARED_ROLES: Record<SharedRole, string> = { read: t("Read and sort"), reply: t("Read and reply"), manage: t("Manage") };

const shared = fresh({
	memberships: [] as SharedMembership[],
	activity: [] as SharedActivityEntry[],
	busy: "",
	error: "",
});

function plainMessageId(value: string | undefined): string {
	return (value ?? "").trim().replace(/^<|>$/gu, "").toLowerCase();
}

function sharedActivityNote(message: MailMessage): string {
	if (!sharedAccess() || shared.activity.length === 0) {
		return "";
	}

	const messageId = plainMessageId(message.messageId);
	const entry = shared.activity.find(
		(item) =>
			(item.targetKind === "message" && messageId !== "" && plainMessageId(item.target) === messageId) ||
			(item.targetKind === "record" && item.target === message.id && item.action === "trashed" && message.folder === "trash"),
	);

	if (!entry) {
		return "";
	}

	const who = entry.member.toLowerCase() === sharedAccess()?.memberEmail.toLowerCase() ? t("you") : entry.member;
	const when = new Date(entry.createdAt).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });
	return `<p class="shared-activity">${icon("user", 14)}<span>${entry.action === "sent" ? t("Sent by {who}, {date}", { who: escape(who), date: escape(when) }) : t("Moved to Trash by {who}, {date}", { who: escape(who), date: escape(when) })}</span></p>`;
}

async function loadSharedActivity(): Promise<void> {
	if (!sharedAccess()) {
		return;
	}

	try {
		shared.activity = await sharedActivity(state.auth.serverUrl);
		render();
	} catch {
		shared.activity = [];
	}
}

async function loadSharedMemberships(): Promise<void> {
	if (serverless() || sharedAccess() || !state.auth.account || state.auth.account.mode !== "standard") {
		return;
	}

	try {
		shared.memberships = await fetchSharedMailboxes(state.auth.serverUrl);
		shared.error = "";
	} catch (error) {
		shared.error = error instanceof Error ? error.message : t("Shared mailboxes could not be loaded");
	}

	render();
}

async function openShared(sharedId: string): Promise<void> {
	const membership = shared.memberships.find((item) => item.accountId === sharedId);

	if (!membership || shared.busy) {
		return;
	}

	const saved = savedMailboxes().find((mailbox) => mailbox.accountId === sharedId && mailbox.serverUrl === state.auth.serverUrl);

	if (saved) {
		openMailbox(saved.slot);
		return;
	}

	if (!canAddMailbox()) {
		toast(t("Remove a mailbox from the list before opening another one."), "error");
		return;
	}

	if (state.compose.open) {
		toast(t("Send or close the message you are writing before opening another mailbox."), "error");
		return;
	}

	shared.busy = sharedId;
	render();

	try {
		const slot = newMailboxSlot();
		await openSharedMailbox(state.auth.serverUrl, sharedId, slot);
		rememberMailbox({ slot, serverUrl: state.auth.serverUrl, email: membership.email, accountId: sharedId, shared: true });
		shared.busy = "";
		void switchMailbox(slot);
	} catch (error) {
		shared.busy = "";
		toast(error instanceof Error ? error.message : t("The shared mailbox could not be opened"), "error");
		render();
	}
}

async function toggleSharedNotifications(sharedId: string): Promise<void> {
	const membership = shared.memberships.find((item) => item.accountId === sharedId);

	if (!membership || shared.busy) {
		return;
	}

	shared.busy = sharedId;
	render();

	try {
		await setSharedNotifications(state.auth.serverUrl, sharedId, !membership.notify);
		membership.notify = !membership.notify;
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The setting could not be saved"), "error");
	}

	shared.busy = "";
	render();
}

const domainShared = { domainId: "", items: [] as DomainSharedMailbox[], busy: false, error: "" };

async function loadDomainShared(domainId: string): Promise<void> {
	try {
		const items = await listDomainSharedMailboxes(state.auth.serverUrl, domainId);

		if (state.domainManagement.selectedDomainId === domainId) {
			Object.assign(domainShared, { domainId, items, error: "" });
		}
	} catch (error) {
		Object.assign(domainShared, { domainId, items: [], error: error instanceof Error ? error.message : t("Shared mailboxes could not be loaded") });
	}

	render();
}

async function changeDomainShared(task: (domainId: string) => Promise<DomainSharedMailbox>, message: string, form?: HTMLFormElement): Promise<void> {
	const domainId = state.domainManagement.selectedDomainId;

	if (!domainId || domainShared.busy) {
		return;
	}

	domainShared.busy = true;
	render();

	try {
		const updated = await task(domainId);
		const known = domainShared.items.some((item) => item.id === updated.id);
		domainShared.items = known ? domainShared.items.map((item) => (item.id === updated.id ? updated : item)) : [...domainShared.items, updated];
		form?.reset();
		toast(message);
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The change could not be saved"), "error");
	}

	domainShared.busy = false;
	render();
}

function domainSharedSection(domainName: string): string {
	const disabled = domainShared.busy ? "disabled" : "";
	const cards = domainShared.items
		.map((item) => {
			const members = item.members
				.map(
					(member) =>
						`<tr><td>${escape(member.email)}</td><td><select data-domain-shared-role="${escape(item.id)}" data-member-email="${escape(member.email)}" aria-label="${t("Access for {email}", { email: escape(member.email) })}" ${disabled}>${(Object.keys(SHARED_ROLES) as SharedRole[]).map((role) => `<option value="${role}" ${role === member.role ? "selected" : ""}>${SHARED_ROLES[role]}</option>`).join("")}</select></td><td><button type="button" class="text-button" data-action="domain-shared-remove" data-shared="${escape(item.id)}" data-member="${escape(member.id)}" data-member-email="${escape(member.email)}" ${disabled}>${t("Remove")}</button></td></tr>`,
				)
				.join("");
			return `
        <div class="domain-shared-card">
          <div class="domain-section-heading"><div><h4>${escape(item.email)}</h4>${item.displayName ? `<p class="domain-help">${t("Sends as {displayName}", { displayName: escape(item.displayName) })}</p>` : ""}</div></div>
          <div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Member")}</th><th>${t("Access")}</th><th></th></tr></thead><tbody>${members || `<tr><td colspan="3">${t("Nobody can open it yet")}</td></tr>`}</tbody></table></div>
          <form class="domain-invite-form" data-form="domain-shared-member" data-shared="${escape(item.id)}">
            <label><span>${t("Mailbox")}</span><input name="email" type="email" placeholder="name@${escape(domainName)}" required autocomplete="off"></label>
            <label><span>${t("Access")}</span><select name="role">${(Object.keys(SHARED_ROLES) as SharedRole[]).map((role) => `<option value="${role}" ${role === "reply" ? "selected" : ""}>${SHARED_ROLES[role]}</option>`).join("")}</select></label>
            <button class="secondary-button" type="submit" ${disabled}>${t("Add member")}</button>
          </form>
          <label class="shared-notify"><input type="checkbox" data-action="domain-shared-name" data-shared="${escape(item.id)}" ${item.showMemberName ? "checked" : ""} ${disabled}><span>${t("Show who replied, for example Ana from {displayName}", { displayName: escape(item.displayName || item.email.slice(0, item.email.indexOf("@"))) })}</span></label>
        </div>`;
		})
		.join("");
	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Shared mailboxes")}</span><h3>${t("Addresses your team reads together")}</h3></div></div>
      <p class="domain-help">${t("Members open a shared mailbox from their own standard mailbox on {domainName}. Read status, folders and drafts are the same for everyone, and replies come from the shared address.", { domainName: escape(domainName) })}</p>
      ${domainShared.error ? `<p class="auth-error">${escape(domainShared.error)}</p>` : cards}
      <form class="domain-invite-form" data-form="domain-shared-create">
        <label><span>${t("Address")}</span><input name="email" type="email" placeholder="support@${escape(domainName)}" required autocomplete="off"></label>
        <label><span>${t("Name on sent mail")}</span><input name="displayName" type="text" maxlength="200" placeholder="${t("Support")}" autocomplete="off"></label>
        <button class="primary-button" type="submit" ${disabled}>${t("Add shared mailbox")}</button>
      </form>
    </section>`;
}

function sharedMailboxesSection(): string {
	if (sharedAccess() || (shared.memberships.length === 0 && !shared.error)) {
		return "";
	}

	const rows = shared.memberships
		.map(
			(item) => `
        <li>
          <div><strong>${escape(item.displayName || item.email)}</strong><span>${escape(item.email)}, ${escape(SHARED_ROLES[item.role])}</span></div>
          <label class="shared-notify"><input type="checkbox" data-action="shared-notify" data-shared="${escape(item.accountId)}" ${item.notify ? "checked" : ""} ${shared.busy ? "disabled" : ""}><span>${t("Notify me")}</span></label>
          <button type="button" class="secondary-button" data-action="open-shared" data-shared="${escape(item.accountId)}" ${shared.busy ? "disabled" : ""}>${shared.busy === item.accountId ? t("Opening") : t("Open")}</button>
        </li>`,
		)
		.join("");
	return `
    <section class="domain-section shared-mailboxes">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Team")}</span><h3>${t("Shared mailboxes")}</h3></div></div>
      <p class="domain-help">${t("Mailboxes your team reads together. Read status, folders and drafts are the same for everyone, and replies come from the shared address.")}</p>
      ${shared.error ? `<p class="auth-error">${escape(shared.error)}</p>` : `<ul class="shared-mailbox-list">${rows}</ul>`}
    </section>`;
}

function sendingAccounts(): MailAccount[] {
	if (localMode()) {
		const view = localAccountView();
		return view ? [view] : [];
	}

	const native = state.mailAccounts.nativeSending ? nativeAccountView() : null;
	const aliases = native
		? state.mailAccounts.nativeAddresses
				.filter((address) => address !== native.address)
				.map((address) => ({ ...native, id: `${native.id}:${address}`, address, label: t("Alias") }))
		: [];
	return [...(native ? [native, ...aliases] : []), ...state.mailAccounts.items.map(serverAccountView)];
}

function activeProfiles() {
	return [
		{
			id: "all",
			name: t("All accounts"),
			initials: "RM",
			color: "#2f6fec",
			accountIds: activeAccounts().map((account) => account.id),
		},
	];
}

const ACCOUNT_FILTER_KEY = "rabbitmail.accountFilter";

function filterableAccounts(): MailAccount[] {
	return state.auth.stage === "ready" ? activeAccounts() : [];
}

function filteredAccount(): MailAccount | null {
	const accounts = filterableAccounts();
	return accounts.length > 1 ? (accounts.find((account) => account.id === state.accountFilter) ?? null) : null;
}

function shownAccountIds(accountIds: string[]): string[] {
	const account = filteredAccount();
	return account && accountIds.includes(account.id) ? [account.id] : accountIds;
}

function savedAccountFilters(): Record<string, string> {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(ACCOUNT_FILTER_KEY) ?? "{}");
		return saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, string>) : {};
	} catch {
		return {};
	}
}

function restoreAccountFilter(owner: string): void {
	const saved = savedAccountFilters()[owner];
	state.accountFilter = typeof saved === "string" ? saved : "";
}

function filterAccount(id: string): void {
	const owner = state.auth.account?.id;
	state.accountFilter = state.accountFilter === id ? "" : id;

	if (owner) {
		const saved = savedAccountFilters();

		if (state.accountFilter) {
			saved[owner] = state.accountFilter;
		} else {
			delete saved[owner];
		}

		localStorage.setItem(ACCOUNT_FILTER_KEY, JSON.stringify(saved));
	}

	const ids = shownAccountIds(activeProfiles()[0]?.accountIds ?? []);
	state.view = "mail";
	state.listLimit = LIST_PAGE;
	state.selectedId = state.messages.find((message) => ids.includes(message.accountId) && message.folder === state.folder)?.id ?? "";
	state.mobileView = "messages";
}

function emptyFolderHint(account: MailAccount | null): string {
	if (!serverless() && rangeActive() && !state.query.trim()) {
		return t("No mail in this range: {range}. Clear the date filter to see mail from every date.", { range: rangeText() });
	}

	if (state.folder === STARRED_VIEW && !state.query.trim()) {
		return t("Star a message to find it here. Starred mail from every folder shows up, except Trash and Junk.");
	}

	if (!account || account.id.startsWith("native:") || state.query.trim()) {
		return t("Try another folder or clear your search.");
	}

	if (state.folder === "inbox") {
		return t("No mail from {label} yet. The server checks it on its own, or use the refresh button next to it.", { label: account.label });
	}

	if (state.folder === "sent") {
		return t("Mail you send through {label} from RabbitMail is kept here. Its Sent folder at the provider is not copied.", { label: account.label });
	}

	return t("Only the inbox of {label} is copied, so {folderLabel} holds just the {label2} mail you move here.", {
		label: account.label,
		folderLabel: folderLabel(state.folder),
		label2: account.label,
	});
}

function accountColor(id: string): string {
	const colors = ["#2f6fec", "#e7773d", "#246f62", "#3474c5", "#a44e76", "#af6b26"];
	const index = [...id].reduce((total, character) => total + character.codePointAt(0)!, 0);
	return colors[index % colors.length]!;
}

function accountInitials(account: ServerMailAccount): string {
	const source = account.displayName.trim() || account.label.trim() || account.email;
	const words = source.split(/\s+/u).filter(Boolean);

	if (words.length > 1) {
		return `${words[0]![0] ?? ""}${words.at(-1)?.[0] ?? ""}`.toUpperCase();
	}

	return source.slice(0, 2).toUpperCase();
}

function accountPicture(address: string): string | null {
	return state.auth.stage === "ready" ? accountIcon(address) : null;
}

function avatar(account: Pick<MailAccount, "address" | "color" | "initials">, small = false, fade = false): string {
	const picture = accountPicture(account.address);
	const marker = `data-account-avatar="${escape(account.address)}" data-account-color="${escape(account.color)}" data-account-initials="${escape(account.initials)}" data-picture="${escape(picture ?? "")}"`;

	if (picture) {
		return `<span class="avatar avatar-picture avatar-account${small ? " avatar-small" : ""}${fade ? " avatar-fade" : ""}" ${marker}><img src="${escape(picture)}" alt="" referrerpolicy="no-referrer" draggable="false"></span>`;
	}

	return `<span class="avatar${small ? " avatar-small" : ""}" ${marker} style="background-color:${account.color}">${escape(account.initials)}</span>`;
}

function mailboxBadge(email: string, fade = false): string {
	const picture = accountPicture(email);
	const marker = `data-mailbox-avatar="${escape(email)}" data-picture="${escape(picture ?? "")}"`;

	if (picture) {
		return `<span class="profile-picture${fade ? " avatar-fade" : ""}" ${marker}><img src="${escape(picture)}" alt="" referrerpolicy="no-referrer" draggable="false"></span>`;
	}

	return `<span ${marker} style="background-color:${accountColor(email)}">${escape(mailboxInitials(email))}</span>`;
}

function senderAvatar(message: MailMessage, small = false): string {
	const words = message.sender
		.replace(/[^\p{L}\p{N}\s@.]/gu, " ")
		.trim()
		.split(/[\s@.]+/u)
		.filter(Boolean);
	const initials = ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? "")).toUpperCase();
	const picture = senderIcon(message);

	if (picture) {
		return `<span class="avatar avatar-picture avatar-${picture.kind}${small ? " avatar-small" : ""}" data-avatar="${escape(message.id)}" ${iconTipAttributes(picture)}><img src="${escape(picture.image)}" alt="" referrerpolicy="no-referrer" draggable="false">${iconBadge(picture)}</span>`;
	}

	return `<span class="avatar${small ? " avatar-small" : ""}" data-avatar="${escape(message.id)}" style="background-color:${accountColor(message.senderAddress)}">${escape(initials)}</span>`;
}

function iconTipAttributes(picture: SenderIconView): string {
	return `data-icon-tip="${escape(JSON.stringify([picture.heading, ...picture.details]))}" data-icon-kind="${picture.kind}" aria-label="${escape([picture.heading, ...picture.details].join(" "))}"`;
}

const BADGE_MARKS: Record<SenderIconView["kind"], string> = {
	verified: '<path d="m5.5 12.5 4.2 4.2 8.8-9.2" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>',
	unverified:
		'<path d="M12 5.5v8" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/><circle cx="12" cy="18.6" r="2" fill="currentColor"/>',
	gravatar: '<circle cx="12" cy="8.6" r="4.4" fill="currentColor"/><path d="M3.8 21c.9-4.6 4.1-7.2 8.2-7.2s7.3 2.6 8.2 7.2z" fill="currentColor"/>',
};

function iconBadge(picture: SenderIconView): string {
	return `<span class="avatar-badge badge-${picture.kind}" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false">${BADGE_MARKS[picture.kind]}</svg></span>`;
}

function unreadForAccount(accountId: string): number {
	return folderCount([accountId], "inbox", true);
}

function unreadBadge(unread: number | null | undefined): string {
	if (unread === null) {
		return "<b>!</b>";
	}

	return unread && unread > 0 ? `<b>${unread > 99 ? "99+" : unread}</b>` : "";
}

function mailboxRailButtons(): string {
	const active = sessionSlot();
	const native = nativeAccountView();
	const saved = savedMailboxes();
	const reorderable = saved.length > 1;
	const buttons = saved
		.map((mailbox) => {
			const current = mailbox.slot === active;
			const unread = current
				? localMode()
					? (local.mailbox?.count("inbox", true) ?? unreadForAccount(localAccountView()?.id ?? ""))
					: native
						? unreadForAccount(native.id)
						: 0
				: mailbox.kind === "imap"
					? (unified.source(mailbox.slot)?.unread ?? undefined)
					: otherMailboxUnread.get(mailbox.slot);
			const status = unread === null ? t("signed out") : t("{count} unread", { count: unread ?? 0 });
			return `
      <button class="profile-button${current ? " profile-active" : ""}${mailbox.shared ? " profile-shared" : ""}" data-action="open-mailbox" data-slot="${escape(mailbox.slot)}" ${reorderable ? 'data-reorder aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"' : ""} aria-label="${escape(mailbox.email)}, ${status}" aria-current="${current ? "true" : "false"}" title="${escape(mailbox.email)}">
        ${mailboxBadge(mailbox.email)}
        ${unreadBadge(unread)}
      </button>`;
		})
		.join("");
	const savedKeys = new Set(saved.map((mailbox) => `${mailbox.serverUrl}|${mailbox.accountId}`));
	const unopened = shared.memberships
		.filter((item) => !savedKeys.has(`${state.auth.serverUrl}|${item.accountId}`))
		.map(
			(item) => `
      <button class="profile-button profile-shared profile-unopened" data-action="open-shared" data-shared="${escape(item.accountId)}" aria-label="${t("Open shared mailbox {email}", { email: escape(item.email) })}" title="${t("Open shared mailbox {email}", { email: escape(item.email) })}">
        ${mailboxBadge(item.email)}
      </button>`,
		)
		.join("");
	const add =
		!demoMode && canAddMailbox()
			? `<button class="profile-button add-profile" data-action="add-mailbox" aria-label="${t("Add mailbox")}" title="${t("Add mailbox")}"><span>${icon("plus", 17)}</span></button>`
			: "";
	return `${buttons}${unopened}${add}`;
}

function profileRail(): string {
	const buttons = mailboxRailButtons();
	return `
    <aside class="profile-rail">
      <div class="logo" role="img" aria-label="RabbitMail">${LOGO_SVG}</div>
      <div class="profile-stack" aria-label="${t("Mailboxes")}">
        ${buttons}
      </div>
      <button class="rail-settings" data-action="open-domain-management" aria-label="${t("Account and domain settings")}" title="${t("Account and domain settings")}">${icon("settings", 20)}</button>
    </aside>`;
}

function navigation(): string {
	const availableProfiles = activeProfiles();
	const profile = availableProfiles.find((item) => item.id === state.profileId) ?? availableProfiles[0]!;
	const together = unifiedShown();
	const everyUnread = unifiedAvailable() ? unifiedUnread(folderCount(shownAccountIds(profile.accountIds), "inbox", true)) : 0;
	const allInboxesHtml = unifiedAvailable()
		? `
      <button class="${together ? "folder-active" : ""}" data-action="all-inboxes" title="${t("The inbox of every mailbox in this app")}">
        ${icon("mail")}<span>${t("All inboxes")}</span>${everyUnread > 0 ? `<b>${everyUnread}</b>` : ""}
      </button>`
		: "";
	const folderHtml =
		allInboxesHtml +
		navigationItems()
			.map((item) => {
				const count = folderCount(shownAccountIds(profile.accountIds), item.id, item.id === "inbox");
				return `
      <button class="${state.view === "mail" && state.folder === item.id && !(together && item.id === "inbox") ? "folder-active" : ""}" data-action="folder" data-folder="${escape(item.id)}">
        ${icon(item.icon)}<span>${escape(item.label)}</span>${count > 0 ? `<b>${count}</b>` : ""}
      </button>`;
			})
			.join("");
	const filterable = filterableAccounts().length > 1;
	const selected = filteredAccount();
	const accountRow = (account: MailAccount, unread: number, actions = "") => {
		const details = `${avatar(account, true)}<span><strong>${escape(account.label)}</strong><small>${escape(account.address)}</small></span>${unread > 0 ? `<b>${unread}</b>` : ""}`;
		return filterable
			? `
      <div class="account-row account-filterable${selected?.id === account.id ? " account-selected" : ""}">
        <button type="button" class="account-select" data-action="filter-account" data-account="${escape(account.id)}" aria-pressed="${selected?.id === account.id}" title="${t("Show only mail of {label}", { label: escape(account.label) })}">${details}</button>
        ${actions}
      </div>`
			: `
      <div class="account-row">
        ${details}
        ${actions}
      </div>`;
	};
	const serverAccountHtml = state.mailAccounts.items
		.map((account) => {
			const testing = state.mailAccounts.testingId === account.id;
			const syncing = state.mailAccounts.syncingId === account.id;
			return accountRow(
				serverAccountView(account),
				unreadForAccount(account.id),
				`<span class="account-actions">
          <button class="account-icon-button${testing ? " account-working" : ""}" data-action="test-mail-account" data-mail-account="${escape(account.id)}" aria-label="${t("Test {label} connections", { label: escape(account.label) })}" title="${t("Test IMAP and SMTP")}" ${testing || syncing ? "disabled" : ""}>${icon("shield", 14)}</button>
          <button class="account-icon-button${syncing ? " account-working" : ""}" ${syncing ? spinOffset() : ""} data-action="sync-mail-account" data-mail-account="${escape(account.id)}" aria-label="${t("Synchronize {label}", { label: escape(account.label) })}" title="${t("Synchronize INBOX. {status}", { status: escape(mailAccountSyncStatus(account)) })}" ${testing || syncing ? "disabled" : ""}>${icon("refresh", 14)}</button>
          <button class="account-icon-button" data-action="edit-mail-account" data-mail-account="${escape(account.id)}" aria-label="${t("Edit {label}", { label: escape(account.label) })}" title="${t("Edit account")}" ${testing || syncing ? "disabled" : ""}>${icon("pen", 14)}</button>
        </span>`,
			);
		})
		.join("");
	const nativeAccount = nativeAccountView();
	const nativeAccountHtml = nativeAccount ? accountRow(nativeAccount, unreadForAccount(nativeAccount.id)) : "";
	const allAccountsHtml = filterable
		? `
      <div class="account-row account-filterable${selected ? "" : " account-selected"}">
        <button type="button" class="account-select" data-action="filter-account" data-account="" aria-pressed="${!selected}" title="${t("Show mail of every account")}"><span class="avatar avatar-small account-all-avatar">${icon("inbox", 15)}</span><span><strong>${t("All accounts")}</strong><small>${plural(filterableAccounts().length, "{count} account together", "{count} accounts together")}</small></span></button>
      </div>`
		: "";
	const localView = localAccountView();
	const accountHtml =
		localMode() && localView
			? accountRow(
					localView,
					local.mailbox?.count("inbox", true) ?? unreadForAccount(localView.id),
					`<span class="account-actions"><button class="account-icon-button" data-action="local-edit" aria-label="${t("Change server settings of {address}", { address: escape(localView.address) })}" title="${t("Server settings")}">${icon("pen", 14)}</button></span>`,
				)
			: `${allAccountsHtml}${nativeAccountHtml}${serverAccountHtml}` ||
				`<div class="account-empty">${state.mailAccounts.loading ? t("Loading accounts") : t("No mail accounts yet")}</div>`;
	const syncTitle = isOffline()
		? t("Offline")
		: state.sync.status === "syncing"
			? t("Syncing")
			: state.sync.status === "error"
				? localMode()
					? t("Offline")
					: t("Sync issue")
				: failedSends().length > 0
					? t("Not sent")
					: t("Synced");
	const storage = state.auth.stage === "ready" ? state.sync.storage : null;
	const storagePercent = storage ? Math.min(100, Math.max(0, Math.round((storage.usedBytes / Math.max(1, storage.limitBytes)) * 100))) : 0;
	const storageHtml = storage
		? `<span class="sync-status-meter" aria-hidden="true"><span style="width:${storagePercent}%"></span></span><span class="sync-status-percent">${storagePercent}%</span>`
		: "";

	return `
    <aside class="mail-navigation">
      <div class="profile-heading">
        ${
					localMode() && localView
						? `<div><span class="eyebrow">${t("Mail server")}</span><h1 title="${escape(localView.address)}">${escape(localView.address)}</h1></div>`
						: !state.auth.account
							? `<div><span class="eyebrow">${t("Current profile")}</span><h1>${escape(profile.name)}</h1></div>`
							: `<div><span class="eyebrow">${sharedAccess() ? t("Shared mailbox") : t("Mailbox")}</span><h1 title="${escape(state.auth.account.email)}">${escape(state.auth.account.email)}</h1>${sharedAccess() ? `<p class="shared-role">${t("{role} as {member}", { role: escape(SHARED_ROLES[sharedAccess()!.role]), member: escape(sharedAccess()!.memberEmail) })}</p>` : ""}</div>`
				}
      </div>
      ${canWrite() ? `<button class="compose-button" data-action="compose">${icon("pen")}${t("Compose")}</button>` : ""}
      ${
				sharedAccess()
					? ""
					: `<button class="calendar-nav-button${state.view === "calendar" ? " active" : ""}" data-action="open-calendar">${icon("calendar")}${t("Calendar")}</button>
      <button class="calendar-nav-button contacts-nav-button${state.view === "contacts" ? " active" : ""}" data-action="open-contacts">${icon("contacts")}${t("Contacts")}</button>`
			}
      ${showScheduledNav() ? `<button class="calendar-nav-button scheduled-nav-button${state.view === "scheduled" ? " active" : ""}" data-action="open-scheduled">${icon("clock")}<span>${t("Scheduled")}</span>${scheduledState.items.length > 0 ? `<b>${scheduledState.items.length}</b>` : ""}</button>` : ""}
      <nav class="folder-list" aria-label="${t("Mail folders")}">${folderHtml}</nav>
      ${labelNavigation(state.folder, (keyword) => labelCount(shownAccountIds(profile.accountIds), keyword, true), labelsEditable() && (localMode() || state.auth.stage === "ready"))}
      <div class="accounts-heading"><span>${t("Accounts")}</span>${serverless() || sharedAccess() ? "" : `<button data-action="add-mail-account" aria-label="${t("Add account")}">${icon("plus", 15)}</button>`}</div>
      <div class="account-list">${accountHtml}</div>
			<div class="sync-status">${demoMode ? `<div class="demo-notice" title="${t("Nothing you do here leaves this page, and it all resets when you close it.")}"><p>${t("<strong>Demo</strong> with sample mail")}</p><button type="button" data-action="leave-demo">${t("Leave")}</button></div>` : ""}<button type="button" class="sync-status-button${syncTrouble() ? " sync-status-error" : ""}" data-action="open-storage-details" aria-label="${escape(syncTitle)}. ${storage ? t("{storagePercent}% storage used.", { storagePercent }) : ""} ${t("View vault and storage details")}"><span class="sync-status-icon">${icon(syncTrouble() ? "x" : "check", 13)}</span><strong>${escape(syncTitle)}</strong>${storageHtml}</button></div>
    </aside>`;
}

const deepSearch: {
	query: string;
	status: "idle" | "running" | "done" | "error";
	mode: "server" | "local";
	ids: Set<string>;
	next: number | null;
	scanned: number;
	error: string;
	token: number;
} = fresh({ query: "", status: "idle", mode: "server", ids: new Set(), next: null, scanned: 0, error: "", token: 0 });
const searchRecords = new Map<string, VaultObjectRecord>();
let rangeRecords: VaultObjectRecord[] = [];
let extraIds = new Set<string>();

function rangedMessages(): MailMessage[] {
	return extraIds.size === 0 ? state.messages : state.messages.filter((message) => !extraIds.has(message.id));
}

function deepSearchActive(): boolean {
	const query = state.query.trim();
	return query !== "" && deepSearch.query === query && deepSearch.status !== "idle";
}

function searchText(value: string): string {
	return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function profileMessages(): MailMessage[] {
	const availableProfiles = activeProfiles();
	const profile = availableProfiles.find((item) => item.id === state.profileId) ?? availableProfiles[0]!;
	const ids = shownAccountIds(profile.accountIds);
	return state.messages.filter((message) => ids.includes(message.accountId) && !extraIds.has(message.id));
}

function conversationsActive(): boolean {
	return conversationViewEnabled() && !deepSearchActive() && state.folder !== "drafts";
}

let conversationMemo: { key: unknown[]; value: Array<Conversation<MailMessage>> } | null = null;

function listConversations(): Array<Conversation<MailMessage>> {
	const active = conversationsActive();
	const key = [state.messages, state.folder, state.query, state.profileId, state.accountFilter, extraIds, active, deepSearch.ids, deepSearch.status];

	if (conversationMemo && conversationMemo.key.every((value, index) => value === key[index])) {
		return conversationMemo.value;
	}

	const listed = visibleMessages();
	const value = active
		? groupConversations(listed, profileMessages(), state.folder)
		: listed.map((message) => ({ id: message.id, members: [message], inFolder: [message], latest: message }));
	conversationMemo = { key, value };
	return value;
}

function conversationOf(id: string): Conversation<MailMessage> | undefined {
	const listed = listConversations().find((conversation) => conversation.members.some((member) => member.id === id));

	if (listed) {
		return listed;
	}

	const message = state.messages.find((item) => item.id === id);
	return message ? { id: message.id, members: [message], inFolder: [message], latest: message } : undefined;
}

const threadView = { id: "", known: new Set<string>(), expanded: new Set<string>() };

function syncThreadView(conversation: Conversation<MailMessage>): void {
	if (threadView.id !== conversation.id) {
		threadView.id = conversation.id;
		threadView.known = new Set(conversation.members.map((member) => member.id));
		threadView.expanded = new Set([
			conversation.id,
			conversation.latest.id,
			...conversation.members.filter((member) => member.unread).map((member) => member.id),
		]);
		return;
	}

	for (const member of conversation.members) {
		if (!threadView.known.has(member.id)) {
			threadView.known.add(member.id);
			threadView.expanded.add(member.id);
		}
	}
}

function ownMessage(message: MailMessage): boolean {
	return message.folder === "sent" || message.senderAddress.toLowerCase() === accountById(message.accountId).address.toLowerCase();
}

function threadTargets(actionable: HTMLElement, id: string): string[] {
	if (!actionable.dataset.thread) {
		return [id];
	}

	return conversationOf(id)?.inFolder.map((member) => member.id) ?? [id];
}

function visibleMessages(): MailMessage[] {
	const availableProfiles = activeProfiles();
	const profile = availableProfiles.find((item) => item.id === state.profileId) ?? availableProfiles[0]!;
	const query = searchText(state.query.trim());
	const everywhere = deepSearchActive();
	const ids = shownAccountIds(profile.accountIds);

	return state.messages.filter((message) => {
		if (!ids.includes(message.accountId)) {
			return false;
		}

		const local = !query || searchText(`${message.sender} ${message.senderAddress} ${message.subject} ${message.preview}`).includes(query);

		if (everywhere) {
			return deepSearch.ids.has(message.id) || local;
		}

		return !extraIds.has(message.id) && inView(message) && local;
	});
}

function inView(message: MailMessage): boolean {
	if (state.folder === STARRED_VIEW) {
		return message.folder !== "trash" && message.folder !== "junk" && message.starred;
	}

	const keyword = labelView(state.folder);

	if (keyword) {
		return message.folder !== "trash" && message.folder !== "junk" && (message.labels?.includes(keyword) ?? false);
	}

	return message.folder === state.folder || (state.folder === "inbox" && dueFollowUp(message) !== undefined);
}

function canLabel(message: MailMessage): boolean {
	return !message.connected && (localMode() || (state.auth.stage === "ready" && message.indexed === true));
}

function labelTotal(keyword: string): number {
	return labelCount(
		activeAccounts().map((account) => account.id),
		keyword,
		false,
	);
}

function labelsEditable(): boolean {
	const access = sharedAccess();
	return !access || access.role === "manage";
}

function labelSets(members: readonly MailMessage[]): { all: Set<string>; some: Set<string> } {
	const some = new Set(members.flatMap((member) => member.labels ?? []));
	const all = new Set([...some].filter((keyword) => members.every((member) => member.labels?.includes(keyword))));
	return { all, some };
}

function resetDeepSearch(): void {
	deepSearch.token += 1;
	deepSearch.query = "";
	deepSearch.status = "idle";
	deepSearch.ids = new Set();
	deepSearch.next = null;
	deepSearch.scanned = 0;
	deepSearch.error = "";

	if (local.extra.size > 0) {
		local.extra.clear();
		publishLocal();
	}

	if (searchRecords.size > 0) {
		searchRecords.clear();
		void loadVaultMessages(rangeRecords).then(render);
	}
}

async function runDeepSearch(more = false): Promise<void> {
	const query = state.query.trim();

	if (!query || (state.auth.stage !== "ready" && !localMode()) || deepSearch.status === "running") {
		return;
	}

	if (!more) {
		resetDeepSearch();
		deepSearch.query = query;
		deepSearch.mode = state.auth.account?.mode === "zero-access" ? "local" : "server";
	}

	const token = deepSearch.token;
	deepSearch.status = "running";
	deepSearch.error = "";
	render();

	try {
		if (localMode() && local.mailbox) {
			const mailbox = local.mailbox;
			const found = await mailbox.search(query);

			if (token !== deepSearch.token) {
				return;
			}

			for (const id of found) {
				deepSearch.ids.add(id);

				if (!mailbox.inWindow(id)) {
					local.extra.add(id);
				}
			}

			deepSearch.next = null;
			deepSearch.scanned = 0;
			deepSearch.status = "done";
			publishLocal();
			render();
			return;
		}

		if (deepSearch.mode === "server") {
			const page = await searchMailbox(state.auth.serverUrl, query, more ? (deepSearch.next ?? 0) : 0);

			if (token !== deepSearch.token) {
				return;
			}

			for (const record of page.records) {
				deepSearch.ids.add(record.id);

				if (!extraIds.has(record.id) && !rangeRecords.some((item) => item.id === record.id)) {
					searchRecords.set(record.id, record);
				}
			}

			deepSearch.next = page.next;
			deepSearch.scanned += page.scanned;
		} else {
			const records = await listVaultObjects(state.auth.serverUrl);

			if (token !== deepSearch.token) {
				return;
			}

			const listed = new Set(rangeRecords.map((record) => record.id));

			for (const record of records) {
				if (record.descriptor.purpose === "message" && !listed.has(record.id)) {
					searchRecords.set(record.id, record);
				}
			}

			deepSearch.next = null;
			deepSearch.scanned = records.length;
		}

		await loadVaultMessages(rangeRecords, () => {
			if (token === deepSearch.token) {
				render();
			}
		});

		if (token === deepSearch.token) {
			deepSearch.status = "done";
		}
	} catch (error) {
		if (token === deepSearch.token) {
			deepSearch.status = "error";
			deepSearch.error = error instanceof Error ? error.message : t("Search failed");
		}
	}

	if (token === deepSearch.token) {
		render();
	}
}

function deepSearchBar(count: number): string {
	if (!state.query.trim() || (state.auth.stage !== "ready" && !localMode())) {
		return "";
	}

	const zeroAccess = state.auth.account?.mode === "zero-access";

	if (!deepSearchActive()) {
		return `<div class="search-scope"><p>${zeroAccess ? t("Only the mail shown above the list is searched.") : t("Only sender, subject and preview of the mail shown above the list are searched.")}</p><button type="button" class="secondary-button" data-action="deep-search">${zeroAccess ? t("Search all dates") : t("Search all mail")}</button></div>`;
	}

	if (deepSearch.status === "running") {
		return `<div class="search-scope search-running"><p>${deepSearch.mode === "server" ? (deepSearch.scanned ? plural(deepSearch.scanned, "Searching message text on the server, {count} message checked", "Searching message text on the server, {count} messages checked") : t("Searching message text on the server")) : t("Loading every date to search it")}</p></div>`;
	}

	if (deepSearch.status === "error") {
		return `<div class="search-scope search-failed"><p>${escape(deepSearch.error)}</p><button type="button" class="secondary-button" data-action="deep-search">${t("Try again")}</button></div>`;
	}

	const scope =
		deepSearch.mode === "server"
			? deepSearch.next !== null
				? plural(
						count,
						"{count} result in all folders, searched in message text too, {scanned} messages checked so far.",
						"{count} results in all folders, searched in message text too, {scanned} messages checked so far.",
						{ scanned: formatNumber(deepSearch.scanned) },
					)
				: plural(count, "{count} result in all folders, searched in message text too.", "{count} results in all folders, searched in message text too.")
			: plural(
					count,
					"{count} result in all folders and dates. A zero-access mailbox can only be searched by sender, subject and preview.",
					"{count} results in all folders and dates. A zero-access mailbox can only be searched by sender, subject and preview.",
				);
	return `<div class="search-scope"><p>${scope}</p>${deepSearch.next !== null ? `<button type="button" class="secondary-button" data-action="deep-search-more">${t("Search older mail")}</button>` : ""}</div>`;
}

const RATING_LABELS: Record<MailRating, string> = {
	trusted: t("Trusted sender"),
	neutral: t("No strong signals"),
	suspicious: t("Suspicious"),
	dangerous: t("Dangerous"),
};

const REASON_TEXT: Record<MailAnalysisReason, string> = {
	"dangerous-attachment": t("It carries a file that can run programs on your computer."),
	"blocked-sender": t("Your administrator blocked this sender."),
	"prompt-injection": t("It contains text that tries to give instructions to an AI filter, a common trick in attacks."),
	"ai-phishing": t("The AI review found signs of phishing."),
	"ai-malware": t("The AI review found signs of malware."),
	"ai-spam": t("The AI review rated it as spam."),
	"ai-untrusted": t("The AI review has little trust in it."),
	"high-spam-score": t("The spam filter score is very high."),
	"spam-score": t("The spam filter score is high."),
	"authentication-failed": t("The sender's domain did not confirm this message, so the From address may be forged."),
	"not-scanned": t("No spam filter checked this message."),
	"allowed-sender": t("Your administrator marked this sender as trusted."),
	authenticated: t("The sender's domain confirmed that it sent this message."),
};

function riskBadge(message: MailMessage): string {
	const rating = message.analysis?.rating;

	if (rating !== "suspicious" && rating !== "dangerous") {
		return "";
	}

	return `<span class="risk-badge risk-${rating}" title="${escape(RATING_LABELS[rating])}">${icon(rating === "dangerous" ? "alert" : "shieldAlert", 12)}${escape(RATING_LABELS[rating])}</span>`;
}

function scoreBar(label: string, value: number, inverse = false): string {
	const level = inverse ? 100 - value : value;
	const tone = level >= 80 ? "high" : level >= 50 ? "medium" : "low";
	return `<div class="trust-score"><span>${escape(label)}</span><div class="trust-track" role="meter" aria-label="${escape(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}"><i class="trust-${tone}" style="width:${value}%"></i></div><strong>${value}</strong></div>`;
}

function trustSection(message: MailMessage): string {
	const analysis = message.analysis;

	if (!analysis) {
		return "";
	}

	const rating = analysis.rating;
	const reasons = analysis.reasons.map((reason) => REASON_TEXT[reason]);
	const auth = (["spf", "dkim", "dmarc"] as const)
		.map((name) => `<span class="auth-chip auth-${analysis.auth[name]}">${name.toUpperCase()} ${escape(analysis.auth[name])}</span>`)
		.join("");
	const ai = analysis.ai
		? `<div class="trust-ai"><p class="trust-ai-title">${icon("sparkle", 14)}${t("AI review by {model}", { model: escape(analysis.ai.model) })}</p>${analysis.ai.summary ? `<p class="trust-ai-summary">${escape(analysis.ai.summary)}</p>` : ""}<div class="trust-scores">${scoreBar(t("Spam"), analysis.ai.spam)}${scoreBar(t("Phishing"), analysis.ai.phishing)}${scoreBar(t("Malware"), analysis.ai.malware)}${scoreBar(t("Trust"), analysis.ai.trust, true)}</div></div>`
		: "";
	const attachments =
		analysis.attachments.length > 0
			? `<p class="trust-files">${icon("alert", 14)}${t("Do not open:")} ${analysis.attachments.map((name) => `<code>${escape(name)}</code>`).join(", ")}</p>`
			: "";

	return `
    <section class="trust-panel trust-${rating}">
      <div class="trust-panel-heading">${icon(rating === "dangerous" ? "alert" : rating === "suspicious" ? "shieldAlert" : "shield", 16)}<strong>${escape(RATING_LABELS[rating])}</strong>${analysis.score === null ? "" : `<span class="trust-score-value">${t("Spam score {score}", { score: escape(String(analysis.score)) })}</span>`}</div>
      <div class="trust-body">
        ${reasons.length > 0 ? `<ul>${reasons.map((reason) => `<li>${escape(reason)}</li>`).join("")}</ul>` : ""}
        ${attachments}
        <div class="auth-chips">${auth}</div>
        ${ai}
      </div>
    </section>`;
}

function conversationNames(conversation: Conversation<MailMessage>): string {
	const names: string[] = [];

	for (const member of conversation.members) {
		const name = ownMessage(member) ? t("me") : (member.sender.split(/\s+/u)[0] ?? member.sender);

		if (!names.includes(name)) {
			names.push(name);
		}
	}

	return names.length > 3 ? t("{names} and {count} more", { names: names.slice(0, 2).join(", "), count: names.length - 2 }) : names.join(", ");
}

function messageCard(conversation: Conversation<MailMessage>): string {
	const message = conversation.inFolder.at(-1) ?? conversation.latest;
	const latest = conversation.latest;
	const thread = conversation.members.length > 1;
	const account = accountById(message.accountId);
	const selected = conversation.members.some((member) => member.id === state.selectedId);
	const unread = conversation.members.some((member) => member.unread);
	const starred = conversation.members.some((member) => member.starred);
	const sender = thread ? conversationNames(conversation) : message.sender;
	const avatar = thread && ownMessage(message) ? latest : message;
	const replied = thread && ownMessage(latest) && !ownMessage(message);
	return `
    <article class="${selected ? "message-selected " : ""}${unread ? "message-unread" : ""}" data-action="message" data-message="${message.id}">
      <span class="unread-marker"></span>${unread ? `<span class="visually-hidden">${t("Unread.")} </span>` : ""}
      <div class="message-topline"><div class="sender-wrap">${senderAvatar(avatar, true)}<strong>${escape(sender)}</strong>${thread ? `<span class="thread-count" aria-label="${plural(conversation.members.length, "{count} message", "{count} messages")}">${conversation.members.length}</span>` : ""}</div><time>${escape(latest.time)}</time></div>
      <h3>${escape(conversation.members[0]?.subject ?? message.subject)}</h3>
      <p>${replied ? `<span class="replied-note">${icon("reply", 13)}${t("You replied")}</span>` : ""}${escape(previewWithoutQuote(latest.preview))}</p>
      <div class="message-meta">
        <span class="account-pill"><i style="background-color:${account.color}"></i>${escape(unifiedShown() && message.accountId === (localMode() ? localAccountView() : nativeAccountView())?.id ? account.address : account.label)}</span>
        ${conversation.members.some((member) => member.encrypted) ? icon("lock", 14) : ""}
        ${conversation.members.some((member) => member.attachment) ? icon("paperclip", 14) : ""}
        ${labelChips([...labelSets(conversation.inFolder).some], 3)}
        ${reminderTag(conversation)}
        ${deepSearchActive() ? `<span class="tag folder-tag">${escape(folderItems().find((item) => item.id === message.folder)?.label ?? folderNameFor(message.folder))}</span>` : ""}
        ${riskBadge(message)}
        <button class="${starred ? "star-active" : ""}" data-action="star" data-message="${message.id}"${thread ? ` data-thread="1"` : ""} aria-label="${t("Toggle star")}">${icon("star", 15, starred)}</button>
      </div>
    </article>`;
}

let emptyTrashBusy = false;

function messageColumn(): string {
	const messages = listConversations();
	const together = unifiedShown() && !deepSearchActive() ? unifiedList(messages) : null;
	const viewLabel = labelView(state.folder);
	const label = together
		? t("All inboxes")
		: deepSearchActive()
			? t("Search results")
			: viewLabel
				? labelFor(viewLabel).name
				: (navigationItems().find((item) => item.id === state.folder)?.label ?? t("Mail"));
	const loading = state.sync.status === "syncing" && state.messages.length < state.sync.objectCount;
	const availableProfiles = activeProfiles();
	const profile = availableProfiles.find((item) => item.id === state.profileId) ?? availableProfiles[0]!;
	const shownIds = shownAccountIds(profile.accountIds);
	const older =
		!deepSearchActive() &&
		((localMode() && local.mailbox?.hasOlder(state.folder)) ||
			(state.auth.stage === "ready" && shownIds.includes(nativeAccountId()) && folderPages.get(pageKey(state.folder))?.next));
	const more =
		messages.length > state.listLimit
			? `<button class="list-more" data-action="show-more-messages">${t("Show more messages")}</button>`
			: pageLoading === state.folder
				? `<p class="list-progress">${t("Loading messages")}</p>`
				: older
					? `<button class="list-more" data-action="load-older-messages">${t("Load older messages")}</button>`
					: loading
						? `<p class="list-progress">${t("Loading messages, {messages} of {objectCount}", { messages: state.messages.length, objectCount: state.sync.objectCount })}</p>`
						: "";
	const shown = messages.reduce((count, conversation) => count + conversation.inFolder.length, 0);
	const total = together
		? together.cards.length
		: deepSearchActive() || state.query.trim()
			? shown
			: Math.max(shown, folderCount(shownIds, state.folder, false));
	const filtered = together ? null : filteredAccount();
	const canEmptyTrash = (state.auth.stage === "ready" || localMode()) && state.folder === "trash" && !state.query.trim();
	const content = together
		? together.notices +
			(together.cards.length > 0
				? together.cards
						.slice(0, state.listLimit)
						.map((card) => card.html())
						.join("") + together.more
				: together.loading
					? `<p class="list-progress">${t("Loading messages")}</p>`
					: `<div class="empty-state"><span>${icon("inbox", 24)}</span><h3>${t("No messages here")}</h3><p>${t("New mail in any of your mailboxes shows here.")}</p></div>${together.more}`)
		: messages.length > 0
			? messages.slice(0, state.listLimit).map(messageCard).join("") + more
			: loading || pageLoading === state.folder
				? `<p class="list-progress">${t("Loading messages")}</p>`
				: notKeptOffline.has(state.folder) && isOffline()
					? `<div class="empty-state"><span>${icon("inbox", 24)}</span><h3>${t("Not kept for offline use")}</h3><p>${t("This folder shows again when RabbitMail Server can be reached.")}</p></div>`
					: `<div class="empty-state"><span>${icon("inbox", 24)}</span><h3>${t("No messages here")}</h3><p>${escape(emptyFolderHint(filtered))}</p></div>`;

	const headingCount = filtered
		? plural(total, "{count} message in {account}", "{count} messages in {account}", { account: escape(filtered.label) })
		: plural(total, "{count} message", "{count} messages");

	return `
    <section class="message-column">
      <header class="message-toolbar">
        <button class="mobile-menu icon-button" data-action="mobile-navigation" aria-label="${t("Open navigation")}">${icon("menu", 20)}</button>
        <label class="search-box" for="mail-search">${icon("search")}<input id="mail-search" name="mail-search" data-input="search" value="${escape(state.query)}" placeholder="${t("Search mail")}"></label>${serverless() ? "" : `<button type="button" class="icon-button range-toggle${rangeActive() ? " active" : ""}" data-action="toggle-range" aria-label="${t("Filter by date")}" title="${t("Filter by date")}" aria-expanded="${rangeOpen}">${icon("calendar", 18)}</button>`}
      </header>
      ${rangePanel()}
		<div class="list-heading"><div><h2 title="${escape(label)}">${escape(label)}</h2><span>${isOffline() && !localMode() ? t("{summary}, offline", { summary: headingCount }) : headingCount}</span>${rangeChip()}</div><div class="list-heading-actions">${canEmptyTrash ? `<button type="button" class="empty-trash-button" data-action="empty-trash" title="${t("Permanently delete the RabbitMail mailbox's Trash")}" ${emptyTrashBusy ? "disabled" : ""}>${emptyTrashBusy ? t("Emptying") : t("Empty Trash")}</button>` : ""}<button class="icon-button${refreshingMail ? " refreshing" : ""}" ${refreshingMail ? spinOffset() : ""} data-action="refresh-mail" aria-label="${refreshingMail ? t("Synchronizing") : t("Synchronize all accounts")}" title="${refreshingMail ? t("Synchronizing") : t("Synchronize all accounts")}" aria-busy="${refreshingMail}" ${refreshingMail ? "disabled" : ""}>${icon("refresh", 17)}</button></div></div>
		${state.folder === "trash" && !deepSearchActive() ? `<p class="trash-retention">${t("Messages stay in Trash until you delete them.")}</p>` : ""}
      ${deepSearchBar(messages.length)}
      <div class="message-list">${content}</div>
      <div class="column-resizer" role="separator" aria-orientation="vertical" aria-label="${t("Width of the message list")}" aria-valuemin="${LIST_WIDTH_MIN}" aria-valuemax="${LIST_WIDTH_MAX}" aria-valuenow="${savedListWidth() ?? LIST_WIDTH_DEFAULT}" tabindex="0" title="${t("Drag to resize the message list. Double-click to reset")}"></div>
    </section>`;
}

function canMove(message: MailMessage): boolean {
	return serverless() || message.indexed === true || message.connected === true;
}

function canMoveTo(message: MailMessage, folder: string): boolean {
	return (
		canMove(message) &&
		folder !== "snoozed" &&
		(message.connected !== true || CONNECTED_FOLDERS.has(folder)) &&
		(!localMode() || local.mailbox?.pathOf(folder) !== undefined)
	);
}

const pendingFrames = new Map<string, () => string>();
const frameDocuments = new Map<string, string>();

function frameDocument(key: string): string | null {
	const cached = frameDocuments.get(key);

	if (cached) {
		return cached;
	}

	const build = pendingFrames.get(key);

	if (!build) {
		return null;
	}

	if (frameDocuments.size >= 12) {
		frameDocuments.delete(frameDocuments.keys().next().value!);
	}

	const document = build();
	frameDocuments.set(key, document);
	return document;
}

function contentOwner(): string {
	return state.auth.account?.id ?? (localMode() ? `local:${sessionSlot()}` : "demo");
}

const quotedShown = new Set<string>();
const quoteCache = new Map<string, { source: string; main: string | null }>();

function htmlWithoutQuote(message: MailMessage): string | null {
	const source = message.html ?? "";
	const cached = quoteCache.get(message.id);

	if (cached?.source === source) {
		return cached.main;
	}

	let main: string | null = null;

	try {
		main = splitQuotedHtml(source);
	} catch {
		main = null;
	}

	quoteCache.delete(message.id);
	quoteCache.set(message.id, { source, main });

	if (quoteCache.size > 60) {
		quoteCache.delete(quoteCache.keys().next().value!);
	}

	return main;
}

function quoteToggle(id: string, open: boolean): string {
	const label = open ? t("Hide quoted text") : t("Show quoted text");
	return `<button type="button" class="quote-toggle" data-action="toggle-quoted" data-message="${escape(id)}" aria-expanded="${open}" aria-label="${label}" title="${label}">${icon("more", 16)}</button>`;
}

function messageDisplayControls(message: MailMessage): string {
	const wrap = messageWrapEnabled(message.id);
	const quote = message.html ? htmlWithoutQuote(message) !== null : splitQuotedText(message.body) !== null;
	return `<div class="message-display-controls">${quote ? quoteToggle(message.id, quotedShown.has(message.id)) : ""}<button type="button" class="message-wrap-toggle" data-action="toggle-message-wrap" data-message="${escape(message.id)}" aria-label="${t("Wrap text")}" aria-pressed="${wrap}" title="${wrap ? t("Show original layout") : t("Wrap text")}">${icon("wrapText", 16)}</button></div>`;
}

function messageContent(message: MailMessage): string {
	const open = quotedShown.has(message.id);
	const wrap = messageWrapEnabled(message.id);

	if (!message.html) {
		const split = splitQuotedText(message.body);
		const paragraphs = split && !open ? split.main : message.body;
		return `<div class="message-body${wrap ? "" : " message-body-original"}">${paragraphs.map((paragraph) => `<p>${escape(paragraph)}</p>`).join("")}</div>`;
	}

	const trimmed = htmlWithoutQuote(message);
	const shortened = trimmed !== null && !open;

	const remote = hasRemoteContent(message.html);
	const unchecked = withoutIntegrity(message.id);
	const trusted = remote && !unchecked && trustedMessage(contentOwner(), message);
	const showImages = !unchecked && (trusted || state.remoteImagesFor === message.id);
	const sender = escape(message.senderAddress);
	const notice = !remote
		? ""
		: unchecked
			? `<div class="remote-notice"><span>${icon("shield", 15)}${t("Remote content stays blocked, because this message was encrypted in a way that does not detect changes made to it.")}</span></div>`
			: trusted
				? `<div class="remote-notice"><span>${icon("shield", 15)}${t("Remote content is loaded because you trust {sender}.", { sender })}</span><div class="remote-actions"><button data-action="distrust-sender" data-address="${sender}">${t("Stop trusting")}</button></div></div>`
				: showImages
					? `<div class="remote-notice"><span>${icon("shield", 15)}${t("Remote content is loaded for this message only.")}</span>${verifiedSender(message) ? `<div class="remote-actions"><button data-action="trust-sender" data-address="${sender}">${t("Always load from {sender}", { sender })}</button></div>` : ""}</div>`
					: `<div class="remote-notice"><span>${icon("shield", 15)}${verifiedSender(message) ? t("Remote content is blocked so the sender cannot see when you open this message.") : t("Remote content is blocked so the sender cannot see when you open this message. The sender is not verified, so it can only be loaded once.")}</span><div class="remote-actions"><button data-action="show-remote-images" data-message="${message.id}">${t("Load once")}</button>${verifiedSender(message) ? `<button data-action="trust-sender" data-address="${sender}">${t("Always load from {sender}", { sender })}</button>` : ""}</div></div>`;
	const key = `${message.id}:${showImages}:${shortened ? "short" : "full"}:${wrap ? "wrap" : "original"}`;
	const height = frameHeights.get(key) ?? 240;
	const html = shortened ? trimmed : (message.html ?? "");
	pendingFrames.set(key, () => mailFrameDocument(html, showImages, wrap));
	return `${notice}<iframe class="mail-frame" title="${t("Message content")}" data-frame="${escape(key)}" style="height:${height}px" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe>`;
}

function readerMenu(message: MailMessage, conversation?: Conversation<MailMessage>): string {
	if (!state.readerMenuOpen) {
		return "";
	}

	const scope = conversation ? ` data-thread="1"` : "";
	const item = (action: string, label: string, name: string, attributes = scope) =>
		`<button data-action="${action}" data-message="${message.id}"${attributes}>${icon(name, 15)}<span class="menu-text">${label}</span></button>`;
	const unread = conversation ? conversation.inFolder.some((member) => member.unread) : message.unread;
	const items = [unread ? item("mark-read", t("Mark as read"), "check") : item("mark-unread", t("Mark as unread"), "mail")];

	const followed = followUpTarget(message, conversation);

	if (followed) {
		items.push(
			followUpFor(followed)
				? item("follow-up-cancel", t("Cancel the reply reminder"), "bell", ` data-hash="${escape(followUpHash(followed) ?? "")}"`)
				: `<button data-action="follow-up-message" data-message="${followed.id}">${icon("bell", 15)}<span class="menu-text">${t("Remind me if nobody replies")}</span></button>`,
		);
	}

	if (canMove(message)) {
		if (message.folder !== "inbox" && message.folder !== "snoozed") {
			items.push(item("move-inbox", message.folder === "junk" ? t("Not junk") : t("Move to Inbox"), "inbox"));
		}

		if (message.folder !== "junk" && message.folder !== "sent" && message.folder !== "drafts") {
			items.push(item("move-junk", t("Mark as junk"), "shield"));
		}

		for (const name of message.connected ? [] : state.customFolders) {
			if (message.folder !== `custom:${name}`) {
				items.push(
					`<button data-action="move-folder" data-message="${message.id}"${scope} data-folder="custom:${escape(name)}" title="${t("Move to {name}", { name: escape(name) })}">${icon("folder", 15)}<span class="menu-text">${t("Move to {name}", { name: escape(name) })}</span></button>`,
				);
			}
		}
	}
	const sender = message.senderAddress.trim().toLowerCase();
	if (filterOwner() && message.folder !== "sent" && message.folder !== "drafts" && /^[^\s<>@"']+@[^\s<>@"']+$/u.test(sender)) {
		const blocked = filters.rules.some((rule) => rule.enabled && blockedSenderRuleAddress(rule) === sender);
		items.push(
			item(
				blocked ? "unblock-sender" : "block-sender",
				`${blocked ? t("Unblock") : t("Block")} ${escape(sender)}`,
				"shield",
				` data-address="${escape(sender)}" title="${blocked ? t("Unblock") : t("Block")} ${escape(sender)}"`,
			),
		);
	}

	if (state.auth.stage === "ready" && message.folder !== "sent" && message.folder !== "drafts" && /^[^\s<>@"']+@[^\s<>@"']+$/u.test(sender)) {
		const saved = savedContacts().some((contact) => contact.emails.includes(sender));
		items.push(item("add-contact", saved ? t("Edit contact") : t("Add to contacts"), "contacts", ""));
	}

	items.push(item("show-details", t("View details and headers"), "info", ""), item("download-original", t("Download original (.eml)"), "download", ""));
	return `<div class="reader-menu" role="menu">${items.join("")}</div>`;
}

const DETAILS_TABS: Array<[DetailsTab, string]> = [
	["overview", t("Overview")],
	["route", t("Route")],
	["headers", t("Headers")],
	["source", t("Source")],
];

function domainOf(value: string): string {
	return (/@([^\s>]+)>?\s*$/u.exec(value)?.[1] ?? "").toLowerCase();
}

function organizational(domain: string): string {
	return domain.split(".").slice(-2).join(".");
}

function authChip(result: string, label = result): string {
	const kind = result === "pass" ? "pass" : result === "fail" || result === "softfail" || result === "permerror" ? "fail" : "neutral";
	return `<span class="auth-chip auth-${kind}">${escape(label)}</span>`;
}

function detailsOverview(data: MessageDetails): string {
	const from = firstHeader(data, "from");
	const replyTo = firstHeader(data, "reply-to");
	const returnPath = firstHeader(data, "return-path");
	const fromDomain = domainOf(from);
	const notes: string[] = [];

	if (replyTo && fromDomain && organizational(domainOf(replyTo)) !== organizational(fromDomain)) {
		notes.push(t("Replies go to {domainOf}, not to {fromDomain}.", { domainOf: domainOf(replyTo), fromDomain }));
	}

	if (returnPath && returnPath !== "<>" && fromDomain && organizational(domainOf(returnPath)) !== organizational(fromDomain)) {
		notes.push(
			t("Bounces go to {domainOf}. This is normal for newsletters and mail services, but unusual for personal mail.", { domainOf: domainOf(returnPath) }),
		);
	}

	const rows: Array<[string, string]> = [
		[t("From"), from],
		[t("To"), firstHeader(data, "to")],
		[t("Cc"), firstHeader(data, "cc")],
		["Reply-To", replyTo],
		["Return-Path", returnPath],
		[t("Date"), firstHeader(data, "date")],
		[t("Subject"), firstHeader(data, "subject")],
		["Message-ID", firstHeader(data, "message-id")],
		["In-Reply-To", firstHeader(data, "in-reply-to")],
		[t("Mailer"), firstHeader(data, "x-mailer") || firstHeader(data, "user-agent")],
		[t("Size"), t("{size}, headers {headerBytes}", { size: humanSize(data.size), headerBytes: humanSize(data.headerBytes) })],
	];
	const summary = `<dl class="details-summary">${rows
		.filter(([, value]) => value)
		.map(([name, value]) => `<dt>${escape(name)}</dt><dd>${escape(value)}</dd>`)
		.join("")}</dl>`;
	const warnings = notes.length > 0 ? `<ul class="details-warnings">${notes.map((note) => `<li>${icon("alert", 14)}${escape(note)}</li>`).join("")}</ul>` : "";
	const authentication =
		data.authentication.length > 0
			? `<table class="details-table"><thead><tr><th>${t("Check")}</th><th>${t("Result")}</th><th>${t("Details")}</th><th>${t("Checked by")}</th></tr></thead><tbody>${data.authentication
					.map(
						(result) =>
							`<tr><td>${escape(result.method.toUpperCase())}</td><td>${authChip(result.result)}</td><td class="details-wide"><code>${escape([...result.properties, result.comment ? `(${result.comment})` : ""].filter(Boolean).join(" "))}</code></td><td>${escape(result.server)}</td></tr>`,
					)
					.join(
						"",
					)}</tbody></table><p class="details-empty">${t("These results were recorded in the message headers. RabbitMail does not use historical headers as its own sender verification for imported mail.")}</p>`
			: `<p class="details-empty">${t("This message has no Authentication-Results header.")}</p>`;
	const dkim =
		data.dkim.length > 0
			? `<table class="details-table"><thead><tr><th>${t("Domain")}</th><th>${t("Selector")}</th><th>${t("Algorithm")}</th><th>${t("Signed headers")}</th></tr></thead><tbody>${data.dkim
					.map(
						(signature) =>
							`<tr><td>${escape(signature.domain)}${fromDomain && organizational(signature.domain.toLowerCase()) !== organizational(fromDomain) ? ` <span class="auth-chip auth-neutral">${t("not the From domain")}</span>` : ""}</td><td><code>${escape(signature.selector)}</code></td><td>${escape(signature.algorithm)}</td><td class="details-wide"><code>${escape(signature.headers.join(", "))}</code></td></tr>`,
					)
					.join("")}</tbody></table>`
			: `<p class="details-empty">${t("The message is not DKIM signed.")}</p>`;
	const spam =
		data.spam.length > 0
			? `<dl class="details-summary">${data.spam.map((header) => `<dt>${escape(header.name)}</dt><dd><code>${escape(header.value)}</code></dd>`).join("")}</dl>`
			: `<p class="details-empty">${t("No spam filter headers.")}</p>`;
	const parts = `<ol class="details-parts">${data.parts
		.map(
			(part) =>
				`<li style="--depth:${part.depth}"><code>${escape(part.type)}</code>${part.charset ? `<span>${escape(part.charset)}</span>` : ""}${part.encoding ? `<span>${escape(part.encoding)}</span>` : ""}${part.disposition ? `<span>${escape(part.disposition)}</span>` : ""}${part.filename ? `<strong>${escape(part.filename)}</strong>` : ""}<small>${escape(humanSize(part.size))}</small></li>`,
		)
		.join("")}</ol>${data.partsTruncated ? `<p class="details-empty">${t("Only the first {parts} parts are shown.", { parts: data.parts.length })}</p>` : ""}`;

	return `
    ${warnings}
    <section><h3>${t("Summary")}</h3>${summary}</section>
    <section><h3>${t("Authentication")}</h3>${authentication}</section>
    <section><h3>${t("DKIM signatures")}</h3>${dkim}</section>
    <section><h3>${t("Spam filter")}</h3>${spam}</section>
    <section><h3>${t("MIME structure")}</h3>${parts}</section>`;
}

function detailsRoute(data: MessageDetails): string {
	if (data.route.length === 0) {
		return `<p class="details-empty">${t("This message has no Received headers, so its route is unknown.")}</p>`;
	}

	const times = data.route.map((hop) => hop.time).filter((time): time is number => time !== null);
	const total = times.length > 1 ? times[times.length - 1]! - times[0]! : null;
	const hops = data.route
		.map(
			(hop, index) => `
      <li class="${hop.warnings.length > 0 ? "hop-warning" : ""}">
        <span class="hop-number">${index + 1}</span>
        <div>
          <p class="hop-path"><strong>${escape(hop.from || t("unknown"))}</strong>${hop.address ? ` <code>${escape(hop.address)}</code>` : ""} ${icon("arrowLeft", 13).replace("<svg", '<svg class="hop-arrow"')} <strong>${escape(hop.by || t("unknown"))}</strong></p>
          <p class="hop-meta">${[hop.protocol && `<span>${escape(hop.protocol)}</span>`, hop.tls && `<span>${escape(hop.tls)}</span>`, hop.id && `<span>${t("id {id}", { id: escape(hop.id) })}</span>`, hop.recipient && `<span>${t("for {recipient}", { recipient: escape(hop.recipient) })}</span>`].filter(Boolean).join("")}</p>
          <p class="hop-time">${escape(hop.date || t("No time"))}${hop.delay !== null ? ` <b>${escape(formatDelay(hop.delay))}</b>` : ""}</p>
          ${hop.warnings.map((warning) => `<p class="hop-alert">${icon("alert", 13)}${escape(warning)}</p>`).join("")}
        </div>
      </li>`,
		)
		.join("");

	return `
    <p class="details-help">${t("From the first server to yours. Only the last hops, added by your own server, can be trusted. Earlier hops are written by servers along the way and can be forged.")}${total !== null ? ` ${t("Total time {duration}.", { duration: escape(formatDelay(total).replace(/^\+/u, "")) })}` : ""}</p>
    <ol class="details-route">${hops}</ol>`;
}

function highlighted(text: string, query: string): { html: string; matches: number } {
	if (query.length < 2) {
		return { html: escape(text), matches: 0 };
	}

	const lowerText = text.toLowerCase();
	const lowerQuery = query.toLowerCase();
	let html = "";
	let position = 0;
	let matches = 0;

	while (matches < 1000) {
		const found = lowerText.indexOf(lowerQuery, position);

		if (found < 0) {
			break;
		}

		html += `${escape(text.slice(position, found))}<mark>${escape(text.slice(found, found + query.length))}</mark>`;
		position = found + query.length;
		matches++;
	}

	return { html: html + escape(text.slice(position)), matches };
}

function detailsHeaders(data: MessageDetails): string {
	const query = details.query.trim().toLowerCase();
	const rows = data.headers.filter((header) => !query || header.name.toLowerCase().includes(query) || header.value.toLowerCase().includes(query));
	return rows.length > 0
		? `<table class="details-table details-headers"><tbody>${rows.map((header) => `<tr><th>${highlighted(header.name, details.query.trim()).html}</th><td>${highlighted(header.value, details.query.trim()).html}</td></tr>`).join("")}</tbody></table>`
		: `<p class="details-empty">${t("No header matches.")}</p>`;
}

function detailsSource(data: MessageDetails): string {
	const { html, matches } = highlighted(data.source, details.query.trim());
	const status =
		details.query.trim().length >= 2
			? `<p class="details-help">${matches === 1000 ? t("1000 or more matches") : plural(matches, "{count} match", "{count} matches")}</p>`
			: "";
	const truncated = data.sourceTruncated ? `<p class="details-help">${t("Only the first 2 MB are shown. Download the original to see everything.")}</p>` : "";
	return `${status}${truncated}<pre class="details-source">${html}</pre>`;
}

function detailsContent(): string {
	if (details.loading) {
		return `<div class="message-loading"><span class="auth-spinner"></span>${t("Decrypting the original message")}</div>`;
	}

	if (details.error || !details.data) {
		return `<p class="auth-error">${escape(details.error || t("The message could not be read"))}</p>`;
	}

	return details.tab === "overview"
		? detailsOverview(details.data)
		: details.tab === "route"
			? detailsRoute(details.data)
			: details.tab === "headers"
				? detailsHeaders(details.data)
				: detailsSource(details.data);
}

function detailsDialog(): string {
	if (!details.open) {
		return "";
	}

	const message = state.messages.find((item) => item.id === details.messageId);
	const searchable = details.tab === "headers" || details.tab === "source";
	const tabs = DETAILS_TABS.map(
		([tab, label]) =>
			`<button type="button" role="tab" aria-selected="${details.tab === tab}" class="${details.tab === tab ? "active" : ""}" data-action="details-tab" data-tab="${tab}">${label}</button>`,
	).join("");
	const tools = `${searchable ? `<label class="search-box details-search" for="details-query">${icon("search", 16)}<input id="details-query" name="details-query" data-input="details-query" value="${escape(details.query)}" placeholder="${details.tab === "headers" ? t("Filter headers") : t("Find in source")}" spellcheck="false" autocomplete="off"></label>` : ""}<button type="button" class="secondary-button" data-action="copy-details" ${details.data ? "" : "disabled"}>${details.tab === "source" ? t("Copy source") : t("Copy headers")}</button><button type="button" class="secondary-button" data-action="download-original" data-message="${escape(details.messageId)}">${icon("download", 15)}${t("Download .eml")}</button>`;

	return `
    <div class="compose-overlay">
      <section class="compose-card details-card" role="dialog" aria-modal="true" aria-labelledby="details-title">
        <div class="compose-header"><div><span class="eyebrow">${t("Message details")}</span><h2 id="details-title">${escape(message?.subject ?? t("Message"))}</h2></div><button class="icon-button" data-action="close-details" aria-label="${t("Close details")}">${icon("x", 19)}</button></div>
        <div class="details-bar"><div class="details-tabs" role="tablist">${tabs}</div><div class="details-tools">${tools}</div></div>
        <div class="details-content">${detailsContent()}</div>
      </section>
    </div>`;
}

async function originalMessage(id: string): Promise<Uint8Array<ArrayBuffer>> {
	const listed = state.messages.find((item) => item.id === id);

	if (!listed) {
		throw new Error(t("The message was not found"));
	}

	if (localMode()) {
		if (!local.mailbox) throw new Error(t("The mailbox is not open"));
		return local.mailbox.raw(id);
	}

	if (!unlockedVault) {
		throw new Error(t("Vault is locked"));
	}

	const stored = await getVaultObject(state.auth.serverUrl, id);
	const plaintext = await decryptVaultObject(unlockedVault, stored.object);

	try {
		return decodeStoredMailMessage(plaintext).raw.slice();
	} finally {
		plaintext.fill(0);
	}
}

function closeDetails(): void {
	details.raw?.fill(0);
	details.open = false;
	details.data = null;
	details.raw = null;
	details.query = "";
	details.error = "";
}

async function showDetails(id: string): Promise<void> {
	closeDetails();
	Object.assign(details, { open: true, messageId: id, tab: "overview", loading: true });
	render();

	try {
		const raw = await originalMessage(id);

		if (!details.open || details.messageId !== id) {
			raw.fill(0);
			return;
		}

		details.raw = raw;
		details.data = messageDetails(raw);
	} catch (error) {
		details.error = error instanceof Error ? error.message : t("The message could not be read");
	} finally {
		details.loading = false;
	}

	if (details.open && details.messageId === id) {
		render();
	}
}

function refreshDetailsContent(): void {
	const content = root.querySelector(".details-content");

	if (content) {
		content.innerHTML = detailsContent();
		content.querySelector("mark")?.scrollIntoView({ block: "center" });
	}
}

function emlName(subject: string): string {
	return `${
		(subject || "message")
			.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_")
			.slice(0, 80)
			.trim() || "message"
	}.eml`;
}

async function downloadOriginal(id: string): Promise<void> {
	try {
		const raw = details.open && details.messageId === id && details.raw ? details.raw.slice() : await originalMessage(id);
		if (nativeAndroid) {
			try {
				await saveAndroidFile(emlName(state.messages.find((item) => item.id === id)?.subject ?? ""), "message/rfc822", raw);
			} finally {
				raw.fill(0);
			}
			return;
		}
		const url = URL.createObjectURL(new Blob([raw], { type: "message/rfc822" }));
		raw.fill(0);
		const link = document.createElement("a");
		link.href = url;
		link.download = emlName(state.messages.find((item) => item.id === id)?.subject ?? "");
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	} catch (error) {
		reportActionError(error);
	}
}

function fullMessage(message: MailMessage): MailMessage | undefined {
	return fullMessages.get(message.id) ?? (message.body.length > 0 ? message : undefined);
}

function readerBody(message: MailMessage, full: MailMessage | undefined): string {
	if (full) {
		return messageContent(full);
	}

	const error = messageErrors.get(message.id);
	return error
		? `<div class="message-loading message-loading-error"><p>${escape(error)}</p><button data-action="retry-message" data-message="${message.id}">${t("Try again")}</button></div>`
		: `<div class="message-loading"><span class="auth-spinner"></span><p>${t("Opening message")}</p></div>`;
}

function securityButton(message: MailMessage): string {
	const pgp = pgpStates.get(message.id);
	const rating = message.analysis?.rating;
	const logo = senderIcon(message);
	const logoUnverified = logo?.kind === "unverified";
	const signature = pgp?.signature.status;
	const scheme = pgp?.smime ? "S/MIME" : "OpenPGP";
	let label =
		pgp?.kind === "signed"
			? t("{scheme} signed", { scheme })
			: message.encrypted
				? pgp
					? t("{scheme} encrypted", { scheme })
					: t("Encrypted")
				: localMode()
					? t("Fetched over TLS")
					: t("Vault protected");
	let tone = "good";
	let symbol = message.encrypted ? "lock" : "shield";

	if (pgp?.kind === "decrypted" && signature === "verified") label = t("Encrypted & signed");
	if (pgp?.kind === "signed" && signature === "verified") label = t("Signature verified");
	if (rating === "dangerous" || rating === "suspicious") {
		label = RATING_LABELS[rating];
		tone = rating === "dangerous" ? "bad" : "warn";
		symbol = rating === "dangerous" ? "alert" : "shieldAlert";
	} else if (pgp?.kind === "locked") {
		label = pgp.needsUnlock ? t("Keys locked") : pgp.needsKey ? t("Key not on this device") : t("Cannot decrypt");
		tone = "warn";
		symbol = "shieldAlert";
	} else if (signature === "invalid" || signature === "mismatch") {
		label = signature === "mismatch" ? t("Signer mismatch") : t("Invalid signature");
		tone = "bad";
		symbol = "alert";
	} else if (pgp?.smime && signature === "unknown") {
		label = t("Signature not trusted");
		tone = "warn";
		symbol = "shieldAlert";
	} else if (logoUnverified) {
		label = logo.certified ? t("Sender unverified") : t("Logo unverified");
		tone = "warn";
		symbol = "shieldAlert";
	}

	return `<div class="message-security-row" data-message-security="${escape(message.id)}"><button type="button" class="message-security-button security-${tone}" data-action="open-security" data-message="${escape(message.id)}" aria-haspopup="dialog" title="${t("{label}. Open security details", { label: escape(label) })}"><span class="message-security-main">${icon(symbol, 15)}<span>${escape(label)}</span></span><span class="message-security-separator" aria-hidden="true">|</span><span class="message-security-action">${t("Security details")}</span></button></div>`;
}

function securityFingerprint(label: string, fingerprint: string): string {
	const grouped = fingerprint.match(/.{1,4}/gu)?.join(" ") ?? fingerprint;
	return `<div><dt>${escape(label)}</dt><dd class="security-fingerprint"><code>${escape(grouped)}</code><button type="button" class="text-button" data-action="copy-pgp-fingerprint" data-fingerprint="${escape(fingerprint)}" aria-label="${t("Copy {label}", { label: escape(label.toLowerCase()) })}">${t("Copy")}</button></dd></div>`;
}

function securityKeyFacts(key: KeyUse): string {
	return `<dl class="security-key-facts">
		<div><dt>${t("Key format")}</dt><dd>${t("OpenPGP v{version}", { version: key.version })}</dd></div>
		<div><dt>${t("Algorithm")}</dt><dd>${escape(key.algorithm)}</dd></div>
		<div><dt>${t("Quantum status")}</dt><dd><span class="security-quantum ${key.postQuantum ? "security-quantum-hybrid" : ""}">${key.postQuantum ? t("Hybrid post-quantum algorithm") : t("Classical algorithm")}</span></dd></div>
		${securityFingerprint(t("Key fingerprint"), key.fingerprint)}
		${key.primaryFingerprint !== key.fingerprint ? securityFingerprint(t("Primary key fingerprint"), key.primaryFingerprint) : ""}
	</dl>`;
}

function certificateFacts(facts: CertificateFacts): string {
	return `<dl class="security-key-facts">
		<div><dt>${t("Issued to")}</dt><dd>${escape(facts.name)}</dd></div>
		<div><dt>${t("Addresses")}</dt><dd>${escape(facts.emails.join(", ") || t("None"))}</dd></div>
		<div><dt>${t("Issued by")}</dt><dd>${escape(facts.issuer)}</dd></div>
		<div><dt>${t("Valid")}</dt><dd>${t("{from} to {until}", { from: escape(keyDate(facts.notBefore)), until: escape(keyDate(facts.notAfter)) })}</dd></div>
		<div><dt>${t("Key")}</dt><dd>${escape(facts.key)}</dd></div>
		${securityFingerprint(t("SHA-256 fingerprint"), facts.fingerprint)}
	</dl>`;
}

function smimeSecurity(messageId: string, held: PgpState): string {
	const details = held.smime;

	if (!details) return "";

	const signers = details.signers
		.map((signer, index) => {
			const status =
				signer.status === "verified"
					? signer.trust === "you"
						? t("Verified, trusted by you")
						: t("Verified signature")
					: signer.status === "mismatch"
						? t("Valid signature, sender mismatch")
						: signer.status === "invalid"
							? t("Invalid signature")
							: signer.status === "untrusted"
								? t("Signature not trusted")
								: t("Signature could not be checked");
			const tone = signer.status === "verified" ? "good" : signer.status === "invalid" ? "bad" : "warn";
			const fingerprint = signer.certificate?.fingerprint ?? "";
			const action = signer.canTrust
				? `<p><button type="button" class="secondary-button" data-action="smime-trust" data-fingerprint="${escape(fingerprint)}">${t("Trust this certificate")}</button></p><p class="security-key-note">${t("Trust it only after you compared the fingerprint with the sender in another way, such as a phone call.")}</p>`
				: signer.trust === "you"
					? `<p><button type="button" class="secondary-button" data-action="smime-distrust" data-fingerprint="${escape(fingerprint)}">${t("Stop trusting this certificate")}</button></p>`
					: "";
			return `<section class="security-modal-section${signer.status === "invalid" ? " security-modal-invalid" : signer.status === "verified" ? "" : " security-modal-warning"}"><h3>${details.signers.length > 1 ? `${t("Signature")} ${index + 1}` : t("Signature")}</h3><p class="security-signature-summary"><span class="security-proof-status security-proof-${tone}">${escape(status)}</span>${signer.certificate?.emails[0] ? `<span>${escape(signer.certificate.emails[0])}</span>` : ""}</p>${signer.reason ? `<p>${escape(signer.reason)}</p>` : ""}${signer.certificate ? certificateFacts(signer.certificate) : ""}<dl class="security-key-facts"><div><dt>${t("Signature")}</dt><dd>${escape(signer.algorithm)}</dd></div>${signer.signedAt ? `<div><dt>${t("Signed")}</dt><dd>${escape(displayDateTime(new Date(signer.signedAt)))}</dd></div>` : ""}${signer.chain.length > 0 ? `<div><dt>${t("Issued through")}</dt><dd>${escape(signer.chain.join(", "))}</dd></div>` : ""}</dl>${action}</section>`;
		})
		.join("");
	const encryption = details.cipher
		? `<section class="security-modal-section${details.authenticated || !withoutIntegrity(messageId) ? "" : " security-modal-warning"}"><h3>${t("Encryption")}</h3><p>${t("This copy was decrypted with your certificate.")}</p><dl class="security-key-facts"><div><dt>${t("Cipher")}</dt><dd>${escape(details.cipher)}</dd></div>${details.keyAlgorithm ? `<div><dt>${t("Key exchange")}</dt><dd>${escape(details.keyAlgorithm)}</dd></div>` : ""}</dl>${details.authenticated ? "" : `<p class="security-key-note">${t("This cipher does not detect changes made to the message on the way.")} ${withoutIntegrity(messageId) ? t("Remote content stays blocked for this message.") : t("The verified signature shows that this message was not changed.")}</p>`}${details.recipient ? certificateFacts(details.recipient) : ""}</section>`
		: "";
	return `${encryption}${signers}`;
}

function withoutIntegrity(id: string): boolean {
	const held = pgpStates.get(id);
	return held?.kind === "decrypted" && held.smime?.authenticated === false && held.signature.status !== "verified";
}

function reopenCertificateMail(fingerprint: string): void {
	for (const [id, held] of pgpStates) {
		if (held.smime?.signers.some((signer) => signer.certificate?.fingerprint === fingerprint)) {
			pgpStates.delete(id);
			fullMessages.delete(id);
			messageErrors.delete(id);
		}
	}

	render();
}

function securityDialog(): string {
	const message = state.messages.find((item) => item.id === state.securityMessageId);

	if (!message || state.view !== "mail") return "";

	const pgp = pgpStates.get(message.id);
	const described = pgp ? describeState(pgp) : null;
	const protectionLabel = described?.label ?? (message.encrypted ? t("OpenPGP encrypted") : localMode() ? t("Fetched over TLS") : t("Vault protected"));
	const protectionDetail =
		described?.detail ??
		(message.encrypted
			? localMode()
				? t("This message is OpenPGP encrypted. Mail servers you sign in to directly cannot use your RabbitMail OpenPGP keys, so it cannot be opened here.")
				: t("OpenPGP details are not available yet.")
			: localMode()
				? t("This device read it from {host} over an encrypted connection. Your mail provider stores it and can read it.", {
						host: local.mailbox?.account.imap.host ?? t("your mail server"),
					})
				: t("This message is protected in your vault."));
	const encryption = pgp?.decryptionKey
		? `<section class="security-modal-section"><h3>${t("Encryption key")}</h3><p>${t("This copy was decrypted with your key.")}</p>${securityKeyFacts(pgp.decryptionKey)}${pgp.decryptionKey.postQuantum ? `<p class="security-key-note">${t("This describes your recipient key. Other recipients may have received copies encrypted to different algorithms.")}</p>` : ""}</section>`
		: "";
	const evidence = pgp?.signature.evidence ?? [];
	const signatures = evidence
		.map((proof, index) => {
			const status =
				proof.valid === true
					? proof.matchesSender === false
						? t("Valid signature, sender mismatch")
						: t("Verified signature")
					: proof.valid === false
						? t("Invalid signature")
						: t("Signer key unavailable");
			const statusTone = proof.valid === false ? "bad" : proof.valid !== true || proof.matchesSender === false ? "warn" : "good";
			const facts = proof.signingKey
				? securityKeyFacts(proof.signingKey)
				: `<dl class="security-key-facts"><div><dt>${t("Claimed algorithm")}</dt><dd>${escape(proof.signatureAlgorithm)}</dd></div>${proof.fingerprint ? securityFingerprint(t("Claimed fingerprint"), proof.fingerprint) : proof.keyId ? `<div><dt>${t("Claimed key ID")}</dt><dd><code>${escape(proof.keyId)}</code></dd></div>` : ""}</dl>`;
			return `<section class="security-modal-section${proof.valid === false ? " security-modal-invalid" : proof.matchesSender === false ? " security-modal-warning" : ""}"><h3>${evidence.length > 1 ? `${t("Signature")} ${index + 1}` : t("Signature")}</h3><p class="security-signature-summary"><span class="security-proof-status security-proof-${statusTone}">${escape(status)}</span>${proof.signerEmail ? `<span>${escape(proof.signerEmail)}</span>` : ""}</p>${facts}<dl class="security-key-facts"><div><dt>${t("Signature packet")}</dt><dd>${t("OpenPGP v{signatureVersion}", { signatureVersion: proof.signatureVersion })}</dd></div><div><dt>${t("Hash")}</dt><dd>${escape(proof.hashAlgorithm)}</dd></div>${proof.created ? `<div><dt>${t("Signed at")}</dt><dd>${escape(displayDateTime(new Date(proof.created)))}</dd></div>` : ""}</dl>${proof.valid !== true ? `<p class="security-key-note">${t("These signature fields do not establish the sender’s identity until the signature is verified.")}</p>` : ""}</section>`;
		})
		.join("");
	const formatNote =
		pgp && (encryption || signatures)
			? `<p class="security-format-note">${t("OpenPGP v6 describes the key format. Post-quantum protection depends on the algorithm used, not the version number.")}</p>`
			: "";
	const picture = senderIcon(message);
	const logo = picture
		? `<section class="security-modal-section${picture.kind === "unverified" ? " security-modal-warning" : ""}"><h3>${t("Sender logo")}</h3><p>${escape(picture.heading)}</p>${picture.details.length > 0 ? `<ul>${picture.details.map((detail) => `<li>${escape(detail)}</li>`).join("")}</ul>` : ""}</section>`
		: "";

	return `<div class="compose-overlay security-modal-overlay"><section class="compose-card security-modal-card" role="dialog" aria-modal="true" aria-labelledby="security-modal-title"><div class="compose-header"><div><span class="eyebrow">${t("Message details")}</span><h2 id="security-modal-title">${t("Security and sender")}</h2></div><button type="button" class="icon-button" data-action="close-security" aria-label="${t("Close security details")}">${icon("x", 19)}</button></div><div class="security-modal-content"><section class="security-modal-section"><h3>${t("Message protection")}</h3><p><strong>${escape(protectionLabel)}</strong></p><p>${escape(protectionDetail)}</p></section>${encryption}${signatures}${pgp ? smimeSecurity(message.id, pgp) : ""}${formatNote}${trustSection(message)}${logo}</div><div class="security-modal-footer"><button type="button" class="primary-button" data-action="close-security">${t("Done")}</button></div></section></div>`;
}

function invitationCard(message: MailMessage, invite: NonNullable<MailMessage["calendarInvite"]>): string {
	const id = escape(message.id);
	const status = calendarInviteStatus.get(message.id);
	const busy = status?.state === "busy";
	const start = new Date(invite.event.allDay ? `${invite.event.start}T00:00:00` : invite.event.start);
	const day = Number.isFinite(start.valueOf()) ? localDay(start) : "";

	if (!calendarInviteInfo.has(message.id)) {
		calendarInviteInfo.set(message.id, null);

		if (!ownMessage(message)) {
			void inspectInvitation(state.auth.serverUrl, invite.ical, message.senderAddress, message.analysis?.reasons.includes("authentication-failed") === true)
				.then((info) => {
					calendarInviteInfo.set(message.id, info);
					render();
				})
				.catch(() => undefined);
		}
	}

	const info: InvitationInfo = calendarInviteInfo.get(message.id) ?? { kind: "event", answer: null, note: "", action: "" };
	const kind = info.kind === "event" && invite.method === "cancel" ? "cancel" : info.kind === "event" && invite.method === "reply" ? "reply" : info.kind;
	const answer = status?.answer ?? info.answer;
	const open = day ? `<button type="button" class="secondary-button" data-action="open-calendar" data-day="${day}">${t("Open calendar")}</button>` : "";
	const choice = (value: string, label: string) =>
		`<button type="button" class="${answer === value ? "primary-button" : "secondary-button"}" data-action="calendar-invite-answer" data-message="${id}" data-answer="${value}" aria-pressed="${answer === value}" ${busy ? "disabled" : ""}>${label}</button>`;
	const name = message.sender || message.senderAddress;
	const answers: Record<string, string> = {
		accepted: t("{name} accepted", { name }),
		declined: t("{name} declined", { name }),
		tentative: t("{name} answered maybe", { name }),
		delegated: t("{name} sent someone else", { name }),
	};
	const headline = kind === "reply" ? (answers[info.answer ?? ""] ?? t("{name} answered", { name })) : kind === "cancel" ? t("This event was cancelled") : "";
	const actions =
		kind === "request"
			? `${info.action === "update" && !status ? `<button type="button" class="primary-button" data-action="calendar-invite-update" data-message="${id}">${t("Update calendar")}</button>` : ""}${choice("accepted", t("Accept"))}${choice("tentative", t("Maybe"))}${choice("declined", t("Decline"))}${answer === "accepted" || answer === "tentative" ? open : ""}`
			: kind === "outdated"
				? open
				: kind === "reply"
					? info.action === "record" && status?.state !== "added"
						? `<button type="button" class="primary-button" data-action="calendar-invite-record" data-message="${id}" ${busy ? "disabled" : ""}>${t("Record answer")}</button>`
						: open
					: kind === "cancel"
						? info.action === "remove" && status?.state !== "added"
							? `<button type="button" class="primary-button" data-action="calendar-invite-remove" data-message="${id}" ${busy ? "disabled" : ""}>${t("Remove from calendar")}</button>`
							: ""
						: status?.state === "added" || ownMessage(message)
							? open
							: `<button type="button" class="primary-button" data-action="calendar-add-invite" data-message="${id}" ${busy ? "disabled" : ""}>${busy ? t("Adding") : t("Add to calendar")}</button>`;
	const note = status && !busy ? status.text : info.note;
	return `<div class="calendar-invite${kind === "cancel" ? " cancelled" : ""}"><div class="calendar-invite-date"><span>${escape(start.toLocaleDateString(locale(), { month: "short" }))}</span><strong>${start.getDate()}</strong></div><div class="calendar-invite-text">${headline ? `<em>${escape(headline)}</em>` : ""}<strong>${escape(invite.event.summary)}</strong><span>${icon("clock", 13)}${escape(eventSchedule(invite.event))}</span>${invite.event.location ? `<span>${icon("pin", 13)}${escape(invite.event.location)}</span>` : ""}${note ? `<small class="${status?.state === "failed" ? "failed" : ""}">${escape(note)}</small>` : ""}</div>${actions ? `<div class="calendar-invite-actions">${actions}</div>` : ""}</div>`;
}

function calendarIdentity(): { addresses: string[]; primary: string; name: string } | null {
	if (localMode()) {
		const account = local.mailbox?.account;
		return account ? { addresses: [account.email.toLowerCase()], primary: account.email.toLowerCase(), name: account.displayName } : null;
	}

	const native = nativeAccountView();

	if (!native || !state.mailAccounts.nativeSending || sharedAccess()) {
		return null;
	}

	return {
		addresses: [...new Set(sendingAccounts().map((account) => account.address.toLowerCase()))],
		primary: native.address.toLowerCase(),
		name: state.auth.account?.displayName?.trim() ?? "",
	};
}

async function sendCalendarMail(message: SchedulingMessage): Promise<void> {
	const calendar = { method: message.method, content: message.ical };

	if (localMode()) {
		const mailbox = local.mailbox;

		if (!mailbox) {
			throw new Error(t("The mailbox is not open"));
		}

		const account = mailbox.account;
		const composed = composeMime({
			from: { name: account.displayName, address: account.email },
			to: message.to,
			subject: message.subject,
			text: message.text,
			calendar,
			date: new Date(),
			messageId: newMessageId(account.email),
		});
		const result = await mailbox.send(account.email, composed.envelope, composed.raw);

		if (result.accepted.length === 0) {
			throw new Error(t("{host} refused every recipient", { host: account.smtp.host }));
		}

		if (!mailbox.sentIsAutomatic() && mailbox.pathOf("sent") !== undefined) {
			await mailbox.append("sent", composed.raw, ["\\Seen"]).catch(() => undefined);
			syncLocalFolder("sent");
		}

		return;
	}

	const native = nativeAccountView();
	const sender = sendingAccounts().find((account) => account.address.toLowerCase() === message.from);

	if (!native || !sender) {
		throw new Error(t("This mailbox cannot send from {from}", { from: message.from }));
	}

	const outgoing = { to: message.to, subject: message.subject, text: message.text, calendar };
	const result = sender.id.startsWith(native.id)
		? await sendNativeMail(state.auth.serverUrl, { ...(sender.address !== native.address && { from: sender.address }), ...outgoing }, crypto.randomUUID())
		: await sendMail(state.auth.serverUrl, sender.id, outgoing);

	if (result.accepted.length === 0) {
		throw new Error(t("The mail server refused every recipient"));
	}

	if (result.archived) {
		await synchronizeVaultIndex().catch(() => undefined);
	}
}

setCalendarMailer({
	identity: calendarIdentity,
	send: sendCalendarMail,
	suggestions: () => [...knownContacts().values()].map((contact) => ({ email: contact.address, name: contact.name })),
});

function messageBlock(message: MailMessage, footer = { notice: "", actions: "" }): string {
	const full = fullMessage(message);
	const shown = full ?? message;
	const attachments = (shown.attachments ?? (shown.attachment ? [shown.attachment] : []))
		.map((attachment, index) =>
			full?.calendarInvite && attachment.name === t("Attachment")
				? ""
				: `<div class="attachment-card"><span>${icon("paperclip", 20)}</span><div><strong>${escape(attachment.name)}</strong><small>${escape(attachment.size)}</small></div><button data-action="download-attachment" data-message="${message.id}" data-index="${index}">${icon("download", 14)}${t("Download")}</button></div>`,
		)
		.join("");
	const recipients = escape(message.recipients.join(", ") || t("undisclosed recipients"));
	const recipientLine =
		message.cc && message.cc.length > 0
			? t("To {recipients}, Cc {copies}", { recipients, copies: escape(message.cc.join(", ")) })
			: t("To {recipients}", { recipients });
	const inviteNotice = full?.calendarInvite ? invitationCard(message, full.calendarInvite) : "";
	return `
        <div class="sender-detail">${senderAvatar(message)}<div><p class="sender-line"><strong>${escape(message.sender)}</strong>${senderAddressButton(message)}${unsubscribeButton(message, full)}</p><span class="recipient-line">${recipientLine}</span></div><time>${escape(message.date)}</time></div>
        ${securityButton(message)}
        ${pgpStates.get(message.id)?.needsUnlock ? `<div class="pgp-unlock-notice"><p>${t("Unlock your keys to read this message")}</p><button type="button" data-action="pgp-unlock">${t("Unlock")}</button></div>` : ""}
        ${pgpStates.get(message.id)?.needsKey ? (pgpStates.get(message.id)?.smime ? `<div class="pgp-unlock-notice"><p>${t("Your S/MIME certificate is not on this device. Import its file to read this message")}</p><button type="button" data-action="smime-import-key">${t("Import certificate")}</button></div>` : `<div class="pgp-unlock-notice"><p>${t("Your private key is not on this device. Import it from your backup to read this message")}</p><button type="button" data-action="pgp-import-key">${t("Import key")}</button></div>`) : ""}
        ${inviteNotice}
        ${readerBody(message, full)}
		${full ? messageDisplayControls(full) : ""}
        ${attachments}
        ${footer.notice}
        ${sharedActivityNote(message)}
        ${full && (canWrite() || footer.actions) ? `<div class="reply-row">${canWrite() ? `<button data-action="reply" data-message="${message.id}">${icon("reply", 17)}${t("Reply")}</button><button data-action="reply-all" data-message="${message.id}">${icon("replyAll", 17)}${t("Reply all")}</button><button data-action="forward" data-message="${message.id}">${icon("forward", 17)}${t("Forward")}</button>` : ""}${footer.actions}</div>` : ""}`;
}

function folderLabel(folder: string): string {
	return folderItems().find((item) => item.id === folder)?.label ?? folderNameFor(folder);
}

function threadEntry(message: MailMessage, footer?: { notice: string; actions: string }): string {
	const elsewhere = message.folder !== state.folder ? `<span class="tag folder-tag">${escape(folderLabel(message.folder))}</span>` : "";

	if (!threadView.expanded.has(message.id)) {
		return `<button type="button" class="thread-collapsed${message.unread ? " thread-unread" : ""}" data-action="toggle-thread-message" data-message="${message.id}" aria-expanded="false">${senderAvatar(message, true)}<strong>${escape(ownMessage(message) ? t("me") : message.sender)}</strong>${elsewhere}<span class="thread-preview">${escape(previewWithoutQuote(message.preview))}</span><time>${escape(message.time)}</time></button>`;
	}

	return `<section class="thread-message" data-thread-message="${message.id}"><button type="button" class="thread-message-top" data-action="toggle-thread-message" data-message="${message.id}" aria-expanded="true" aria-label="${t("Collapse message from {sender}", { sender: escape(message.sender) })}" title="${t("Collapse message")}">${elsewhere}<span class="thread-fold" aria-hidden="true">${icon("chevronUp", 16)}</span></button>${messageBlock(message, footer)}</section>`;
}

function reader(): string {
	const conversation = conversationOf(state.selectedId);
	const message = conversation?.inFolder.at(-1) ?? conversation?.latest;

	if (!conversation || !message) {
		return `<section class="reader-column"><div class="reader-empty"><span>${icon("inbox", 26)}</span><h2>${t("Select a message")}</h2><p>${t("Choose a conversation to read it here.")}</p></div></section>`;
	}

	const thread = conversation.members.length > 1;
	const threadAttribute = thread ? ` data-thread="1"` : "";
	const starred = conversation.members.some((member) => member.starred);
	const labelTargets = thread ? conversation.inFolder : [message];
	const labelled = labelSets(labelTargets);
	const labelling = labelTargets.some(canLabel);
	const subjectLabels = labelChips([...labelled.some], undefined, labelling ? { message: message.id, thread } : undefined);
	const permanent = message.folder === "trash" || !canMove(message);
	const deleteLabel = permanent
		? thread
			? t("Delete conversation permanently")
			: t("Delete permanently")
		: thread
			? t("Move conversation to Trash")
			: t("Move to Trash");

	if (thread) {
		syncThreadView(conversation);
	}

	const footer = { notice: reminderNotice(message, thread ? conversation : undefined), actions: reminderActions(message, thread ? conversation : undefined) };
	const body = thread
		? `<div class="reader-subject"><h2>${escape(conversation.members[0]?.subject ?? message.subject)}</h2><span class="thread-size">${plural(conversation.members.length, "{count} message", "{count} messages")}</span></div>${subjectLabels ? `<div class="reader-labels">${subjectLabels}</div>` : ""}
        <div class="thread-list">${conversation.members.map((member) => threadEntry(member, member.id === message.id ? footer : undefined)).join("")}</div>`
		: `<div class="reader-subject"><h2>${escape(message.subject)}</h2></div>${subjectLabels ? `<div class="reader-labels">${subjectLabels}</div>` : ""}
        ${messageBlock(message, footer)}`;

	return `
    <section class="reader-column">
      <header class="reader-toolbar">
        <button class="mobile-back icon-button" data-action="mobile-messages" aria-label="${t("Back to messages")}">${icon("arrowLeft", 20)}</button>
        <div class="reader-actions">
          ${canSnooze(message) ? `<button class="icon-button" data-action="snooze-message" data-message="${message.id}"${threadAttribute} aria-label="${thread ? t("Snooze conversation") : t("Snooze")}" title="${thread ? t("Snooze conversation") : t("Snooze")}">${icon("clock")}</button>` : ""}
          ${message.folder === "snoozed" && (message.indexed || localMode()) ? `<button class="icon-button" data-action="unsnooze-message" data-message="${message.id}"${threadAttribute} aria-label="${t("Unsnooze")}" title="${t("Unsnooze")}">${icon("inbox")}</button>` : ""}
          ${canMove(message) && message.folder !== "archive" ? `<button class="icon-button" data-action="archive-message" data-message="${message.id}"${threadAttribute} aria-label="${thread ? t("Archive conversation") : t("Archive")}" title="${thread ? t("Archive conversation") : t("Archive")}">${icon("archive")}</button>` : ""}
          <button class="icon-button" data-action="delete-message" data-message="${message.id}"${threadAttribute} aria-label="${deleteLabel}" title="${deleteLabel}">${icon("trash")}</button><span></span>
          <button class="icon-button ${starred ? "star-active" : ""}" data-action="star" data-message="${message.id}"${threadAttribute} aria-label="${t("Toggle star")}" title="${t("Star")}">${icon("star", 18, starred)}</button>
          ${labelling ? `<div class="reader-menu-anchor"><button class="icon-button${labelled.some.size > 0 ? " label-active" : ""}" data-action="label-menu" data-message="${message.id}"${threadAttribute} aria-label="${t("Labels")}" title="${t("Labels")}" aria-haspopup="menu" aria-expanded="${labelState.menuFor === message.id}">${icon("tag", 18)}</button>${labelMenu(message.id, labelled.all, labelled.some, thread, labelsEditable())}</div>` : ""}
          <div class="reader-menu-anchor"><button class="icon-button" data-action="reader-menu" aria-label="${t("More actions")}" title="${t("More actions")}" aria-expanded="${state.readerMenuOpen}">${icon("more", 19)}</button>${readerMenu(message, thread ? conversation : undefined)}</div>
        </div>
      </header>
      <article class="message-reader${thread ? " thread-reader" : ""}">
        ${body}
      </article>
    </section>`;
}

function editorToolbar(editor: string): string {
	const button = (format: string, label: string, name: string, toggle = true) =>
		`<button type="button" class="icon-button" data-format="${format}" data-editor-target="${editor}" aria-label="${label}" title="${label}"${toggle ? ` aria-pressed="false"` : ""}>${icon(name, 16)}</button>`;
	return `<div class="editor-toolbar" role="toolbar" aria-label="${t("Formatting")}" data-editor-toolbar="${editor}">
		<select data-format-select="block" data-editor-target="${editor}" aria-label="${t("Paragraph style")}" title="${t("Paragraph style")}"><option value="p">${t("Normal text")}</option><option value="h1">${t("Heading 1")}</option><option value="h2">${t("Heading 2")}</option><option value="h3">${t("Heading 3")}</option></select>
		<select data-format-select="size" data-editor-target="${editor}" aria-label="${t("Font size")}" title="${t("Font size")}"><option value="">${t("Font size")}</option><option value="1">10 px</option><option value="2">13 px</option><option value="3">16 px</option><option value="4">18 px</option><option value="5">24 px</option><option value="6">32 px</option><option value="7">48 px</option></select>
		<span></span>${button("bold", t("Bold"), "bold")}${button("italic", t("Italic"), "italic")}${button("underline", t("Underline"), "underline")}${button("strikeThrough", t("Strikethrough"), "strike")}
		<span></span><label class="editor-color-control" title="${t("Text color")}"><span>${t("Text color")}</span><input type="color" value="#1c2536" data-format-color="foreColor" data-editor-target="${editor}" aria-label="${t("Text color")}"></label><label class="editor-color-control" title="${t("Highlight color")}"><span>${t("Highlight")}</span><input type="color" value="#fff2a8" data-format-color="hiliteColor" data-editor-target="${editor}" aria-label="${t("Highlight color")}"></label>
		<span></span>${button("insertUnorderedList", t("Bulleted list"), "list")}${button("insertOrderedList", t("Numbered list"), "listOrdered")}${button("blockquote", t("Quote"), "quote")}
		<span></span>${button("justifyLeft", t("Align left"), "alignLeft")}${button("justifyCenter", t("Center"), "alignCenter")}${button("justifyRight", t("Align right"), "alignRight")}
		<span></span>${button("createLink", t("Insert link"), "link")}${button("unlink", t("Remove link"), "unlink", false)}${button("removeFormat", t("Clear formatting"), "eraser", false)}
	</div>`;
}

function composeDialog(): string {
	if (!state.compose.open) {
		return "";
	}

	if (state.compose.sent) {
		return `
      <div class="compose-overlay">
        <div class="compose-card compose-success" role="dialog" aria-modal="true"><span class="success-icon">${icon(state.compose.protect ? "lock" : state.compose.scheduledFor || state.compose.waiting ? "clock" : "check", 22)}</span><h2>${state.compose.protect ? t("Secure link sent") : state.compose.waiting ? t("Message waits for the server") : state.compose.scheduledFor ? t("Message scheduled") : t("Message submitted")}</h2><p>${escape(state.compose.result)}</p><button class="primary-button" data-action="close-compose">${t("Done")}</button></div>
      </div>`;
	}

	const availableAccounts = sendingAccounts();
	const fromAccount = availableAccounts.find((account) => account.id === state.compose.accountId) ?? availableAccounts[0];
	const accountOptions = availableAccounts
		.map(
			(account) =>
				`<option value="${escape(account.id)}" ${account.id === fromAccount?.id ? "selected" : ""}>${escape(account.label)} (${escape(account.address)})</option>`,
		)
		.join("");
	const pending = state.compose.countdown > 0;
	const sendDisabled = state.compose.busy || state.compose.attaching || !fromAccount;
	const attachDisabled = state.compose.busy || state.compose.attaching || pending ? "disabled" : "";
	const attachmentItems = state.compose.attachments
		.map(
			(attachment, index) =>
				`<li><span>${icon("paperclip", 14)}</span><strong title="${escape(attachment.name)}">${escape(attachment.name)}</strong><small>${humanSize(attachment.content.byteLength)}</small><button type="button" class="icon-button" data-action="remove-compose-attachment" data-index="${index}" aria-label="${t("Remove {name}", { name: escape(attachment.name) })}" ${attachDisabled}>${icon("x", 14)}</button></li>`,
		)
		.join("");
	const attachments =
		state.compose.attachments.length > 0 || state.compose.attaching
			? `<div class="compose-attachments">${attachmentItems ? `<ul>${attachmentItems}</ul>` : ""}<p>${
					state.compose.attaching
						? t("Adding attachments")
						: t("{composeAttachmentBytes} attached. This server accepts messages up to {maxMessageBytes}.", {
								composeAttachmentBytes: humanSize(composeAttachmentBytes()),
								maxMessageBytes: humanSize(state.mailAccounts.maxMessageBytes),
							})
				}</p></div>`
			: "";

	return `
    <div class="compose-overlay">
      <div class="compose-card" data-hold role="dialog" aria-modal="true" aria-label="${t("New message")}">
        <div class="compose-header"><div><span class="eyebrow">${t("New message")}</span><h2>${t("Write something thoughtful")}</h2></div><button class="icon-button" data-action="close-compose" aria-label="${t("Close compose")}" ${pending ? "disabled" : ""}>${icon("x", 19)}</button></div>
        <div class="compose-fields"${pending ? " inert" : ""}>
        <label class="compose-field" for="compose-account"><span>${t("From")}</span><select id="compose-account" name="compose-account" class="from-picker" data-input="compose-account" ${availableAccounts.length === 0 ? "disabled" : ""}>${accountOptions || `<option>${t("No sending account configured")}</option>`}</select></label>
        <label class="compose-field" for="compose-to"><span>${t("To")}</span><input id="compose-to" name="compose-to" data-input="compose-to" value="${escape(state.compose.to)}" placeholder="name@example.com" autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="suggest-compose-to"><div class="address-suggestions" id="suggest-compose-to" role="listbox" aria-label="${t("Suggested addresses")}" hidden></div>${state.compose.showCopies ? "" : `<button type="button" class="copies-toggle" data-action="show-copies">${t("Cc Bcc")}</button>`}</label>
        ${
					state.compose.showCopies
						? `
        <label class="compose-field" for="compose-cc"><span>${t("Cc")}</span><input id="compose-cc" name="compose-cc" data-input="compose-cc" value="${escape(state.compose.cc)}" placeholder="name@example.com" autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="suggest-compose-cc"><div class="address-suggestions" id="suggest-compose-cc" role="listbox" aria-label="${t("Suggested addresses")}" hidden></div></label>
        <label class="compose-field" for="compose-bcc"><span>${t("Bcc")}</span><input id="compose-bcc" name="compose-bcc" data-input="compose-bcc" value="${escape(state.compose.bcc)}" placeholder="name@example.com" autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="suggest-compose-bcc"><div class="address-suggestions" id="suggest-compose-bcc" role="listbox" aria-label="${t("Suggested addresses")}" hidden></div></label>`
						: ""
				}
        <label class="compose-field" for="compose-subject"><span>${t("Subject")}</span><input id="compose-subject" name="compose-subject" data-input="compose-subject" value="${escape(state.compose.subject)}" placeholder="${t("What is this about?")}" autocomplete="off"></label>
		<div class="editor-mode-switch" role="group" aria-label="${t("Message editor mode")}"><button type="button" class="${state.compose.htmlMode ? "" : "active"}" data-action="compose-editor-mode" data-mode="visual" aria-pressed="${!state.compose.htmlMode}">${t("Visual")}</button><button type="button" class="${state.compose.htmlMode ? "active" : ""}" data-action="compose-editor-mode" data-mode="html" aria-pressed="${state.compose.htmlMode}">HTML</button></div>
		${state.compose.htmlMode ? `<textarea id="compose-body" class="compose-html-source" data-input="compose-html-source" aria-label="${t("Message HTML source")}" spellcheck="false" placeholder="${t("Paste HTML here")}">${escape(state.compose.html)}</textarea>` : isHtmlDocument(state.compose.html) ? `<div class="html-template-note">${t("Complete HTML template preview. Edit its source in the HTML tab.")}</div><iframe class="compose-html-preview" title="${t("Message HTML preview")}" sandbox="" referrerpolicy="no-referrer" srcdoc="${escape(sanitizeEmailDocument(state.compose.html))}"></iframe>` : `${editorToolbar("compose")}<div id="compose-body" class="compose-body rich-editor" contenteditable="true" role="textbox" aria-multiline="true" aria-label="${t("Message")}" data-editor="compose" data-placeholder="${t("Write your message")}">${sanitizeComposeHtml(state.compose.html)}</div>`}
        ${attachments}
        </div>
        ${state.compose.error ? `<p class="compose-error">${escape(state.compose.error)}</p>` : ""}
        ${state.compose.scheduling && !pending && canSchedule() ? schedulePanel() : ""}
        ${state.compose.protect && !pending && canProtect() ? protectPanel() : ""}
        ${state.compose.remind && !pending && canRemind() ? remindPanel() : ""}
        <div class="compose-footer"><div class="compose-tools"><label class="icon-button attach-button${attachDisabled ? " disabled" : ""}" for="compose-files" title="${t("Attach files")}" aria-label="${t("Attach files")}">${icon("paperclip", 19)}</label><input id="compose-files" name="compose-files" type="file" multiple hidden data-change="compose-files" ${attachDisabled}><button type="button" class="encryption-toggle${state.compose.encrypt ? " active" : ""}" data-action="toggle-encryption" aria-pressed="${state.compose.encrypt}" title="${t("Encrypt and sign with OpenPGP or S/MIME")}" ${state.compose.busy || pending ? "disabled" : ""}>${icon("lock", 16)}${state.compose.encrypt ? t("Encrypted") : t("Encrypt")}</button>${signToggle(fromAccount?.address ?? "", state.compose.busy || pending)}${canProtect() ? `<button type="button" class="encryption-toggle protect-toggle${state.compose.protect ? " active" : ""}" data-action="toggle-protect" aria-pressed="${state.compose.protect}" title="${t("Send a link that opens with a password")}" ${state.compose.busy || pending ? "disabled" : ""}>${icon("key", 16)}${state.compose.protect ? t("Protected") : t("Protect")}</button>` : ""}${canRemind() ? `<button type="button" class="encryption-toggle remind-toggle${state.compose.remind ? " active" : ""}" data-action="toggle-remind" aria-pressed="${state.compose.remind}" title="${t("Bring the message back if nobody replies")}" ${state.compose.busy || pending ? "disabled" : ""}>${icon("bell", 16)}${state.compose.remind ? t("Reminder on") : t("Remind me")}</button>` : ""}<small class="compose-key-status" data-key-status aria-live="polite" ${state.compose.encrypt && state.compose.keyStatus ? "" : "hidden"}>${escape(state.compose.keyStatus)}</small></div>${
					pending
						? `<div class="compose-send"><small class="send-countdown" aria-live="polite" data-send-countdown>${escape(countdownText(state.compose.countdown))}</small><button type="button" class="secondary-button undo-send" data-action="undo-send">${t("Undo")}</button><button type="button" class="primary-button send-button" data-action="send-now">${t("Send now")}${icon("send", 17)}</button></div>`
						: `<div class="compose-send"><small class="draft-status" aria-live="polite">${escape(state.compose.draftStatus)}</small><button type="button" class="text-button" data-action="discard-draft" ${state.compose.busy ? "disabled" : ""}>${t("Discard")}</button>${canSchedule() && !state.compose.protect ? `<button type="button" class="secondary-button schedule-button${state.compose.scheduling ? " active" : ""}" data-action="toggle-schedule" aria-expanded="${state.compose.scheduling}" title="${t("Send later")}" ${sendDisabled ? "disabled" : ""}>${icon("clock", 16)}<span>${t("Schedule")}</span></button>` : ""}<button type="button" class="primary-button send-button" data-action="send-message" ${sendDisabled ? "disabled" : ""}>${state.compose.busy ? t("Sending") : t("Send")}${icon("send", 17)}</button></div>`
				}</div>
      </div>
    </div>`;
}

function mailAccountField(
	label: string,
	name: string,
	value: string,
	type: "text" | "email" | "password" | "number" = "text",
	autocomplete = "off",
	placeholder = "",
): string {
	return `
    <label class="mail-account-field" for="${name}">
      <span>${label}</span>
      <input id="${name}" name="${name}" data-input="${name}" type="${type}" value="${escape(value)}" autocomplete="${autocomplete}"${placeholder ? ` placeholder="${escape(placeholder)}"` : " required"}>
    </label>`;
}

function securityField(label: string, name: string, value: MailTransportSecurity): string {
	return `
    <label class="mail-account-field" for="${name}">
      <span>${label}</span>
      <select id="${name}" name="${name}" data-input="${name}">
        <option value="tls" ${value === "tls" ? "selected" : ""}>TLS</option>
        <option value="starttls" ${value === "starttls" ? "selected" : ""}>${t("STARTTLS")}</option>
      </select>
    </label>`;
}

function mailAccountDialog(): string {
	const draft = state.mailAccountDraft;

	if (!draft.open) {
		return "";
	}

	const editing = state.mailAccounts.items.find((item) => item.id === draft.editingId);
	const keep = editing ? t("Leave empty to keep") : "";

	return `
    <div class="compose-overlay">
      <section class="compose-card mail-account-card" role="dialog" aria-modal="true" aria-labelledby="mail-account-title">
        <div class="compose-header"><div><span class="eyebrow">${t("Mail provider")}</span><h2 id="mail-account-title">${editing ? t("Edit {label}", { label: escape(editing.label) }) : t("Add a mail account")}</h2></div><button class="icon-button" data-action="close-mail-account" aria-label="${t("Close account setup")}">${icon("x", 19)}</button></div>
        <form class="mail-account-form" data-form="mail-account">
          <div class="mail-account-grid identity-grid">
            ${mailAccountField(t("Account label"), "mail-label", draft.label)}
            ${mailAccountField(t("Display name"), "mail-display-name", draft.displayName)}
            ${mailAccountField(t("Email address"), "mail-email", draft.email, "email", "email")}
          </div>
          <fieldset>
            <legend>${t("Incoming mail")}</legend>
            <div class="mail-account-grid server-grid">
              ${mailAccountField(t("IMAP host"), "imap-host", draft.imapHost)}
              ${mailAccountField(t("Port"), "imap-port", draft.imapPort, "number")}
              ${securityField(t("Security"), "imap-security", draft.imapSecurity)}
              ${mailAccountField(t("Username"), "imap-username", draft.imapUsername, "text", "username")}
              ${mailAccountField(t("Password"), "imap-password", draft.imapPassword, "password", "current-password", keep)}
            </div>
          </fieldset>
          <fieldset>
            <legend>${t("Outgoing mail")}</legend>
            <div class="mail-account-grid server-grid">
              ${mailAccountField(t("SMTP host"), "smtp-host", draft.smtpHost)}
              ${mailAccountField(t("Port"), "smtp-port", draft.smtpPort, "number")}
              ${securityField(t("Security"), "smtp-security", draft.smtpSecurity)}
              ${mailAccountField(t("Username"), "smtp-username", draft.smtpUsername, "text", "username")}
              ${mailAccountField(t("Password"), "smtp-password", draft.smtpPassword, "password", "current-password", keep)}
            </div>
          </fieldset>
          <p class="credential-note">${t("Gmail, Outlook and other accounts with two-step verification need an app password instead of your normal password.")} ${editing ? `${t("Leave a password empty to keep the saved one. A new IMAP or SMTP server needs its password again.")} ` : ""}${t("Provider passwords are encrypted by RabbitMail Server and only decrypted when it connects to IMAP or SMTP.")}</p>
          ${draft.error ? `<p class="auth-error">${escape(draft.error)}</p>` : ""}
          <div class="mail-account-actions">${editing ? `<button type="button" class="danger-text-button mail-account-remove" data-action="remove-mail-account" data-mail-account="${escape(editing.id)}" ${draft.busy ? "disabled" : ""}>${t("Remove account")}</button>` : ""}<button type="button" class="secondary-button" data-action="close-mail-account">${t("Cancel")}</button><button type="submit" class="primary-button" ${draft.busy ? "disabled" : ""}>${draft.busy ? (editing ? t("Testing and saving") : t("Saving account")) : editing ? t("Save changes") : t("Save account")}</button></div>
        </form>
      </section>
    </div>`;
}

function formatStorage(bytes: number): string {
	const units = ["bytes", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;

	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit += 1;
	}

	return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function invitationStatus(invitation: DomainMailboxInvitation): string {
	if (invitation.usedAt) return t("Used");
	if (invitation.revokedAt) return t("Revoked");
	if (new Date(invitation.expiresAt).valueOf() <= Date.now()) return t("Expired");
	return t("Ready");
}

function bytesToMiB(bytes: number): string {
	return String(Math.floor(bytes / (1024 * 1024)));
}

function storageUsageContent(): string {
	const storage = state.sync.storage;
	if (!storage) return `<p class="storage-usage-unavailable">${t("Storage usage is not available yet.")}</p>`;
	const percent = Math.min(100, Math.max(0, Math.round((storage.usedBytes / Math.max(1, storage.limitBytes)) * 100)));
	return `<div class="storage-usage-summary"><div><strong>${t("{percent}% used", { percent })}</strong><span>${storage.scope === "shared" ? t("Shared domain storage") : t("Mailbox storage")}</span></div><div class="storage-usage-track" role="progressbar" aria-label="${t("Storage used")}" aria-valuemin="0" aria-valuemax="${storage.limitBytes}" aria-valuenow="${Math.min(storage.usedBytes, storage.limitBytes)}" aria-valuetext="${t("{storage} used of {storage2}", { storage: formatStorage(storage.usedBytes), storage2: formatStorage(storage.limitBytes) })}"><span style="width:${percent}%"></span></div><dl class="storage-usage-facts"><div><dt>${t("Used")}</dt><dd>${formatStorage(storage.usedBytes)}</dd></div><div><dt>${t("Limit")}</dt><dd>${formatStorage(storage.limitBytes)}</dd></div><div><dt>${t("Available")}</dt><dd>${formatStorage(storage.remainingBytes)}</dd></div>${storage.scope === "shared" ? `<div><dt>${t("Your mailbox")}</dt><dd>${formatStorage(storage.mailboxUsedBytes)}</dd></div>` : ""}</dl></div>`;
}

function storageSettingsSection(): string {
	if (state.auth.stage !== "ready") return "";
	return `<section class="domain-section storage-settings-section"><div class="domain-section-heading"><h3>${t("Storage")}</h3></div>${storageUsageContent()}</section>`;
}

function offlineSettingsSection(): string {
	const account = state.auth.account;

	if (state.auth.stage !== "ready" || !account || !offlineAvailable()) {
		return "";
	}

	const kept = offlineKept(account.id);
	const count = offlineMessages(account.id);
	const label = (value: number) =>
		value === 0 ? t("Only the messages I open") : t("My newest {count} messages and the ones I open", { count: formatNumber(value) });
	const opening =
		account.mode !== "standard"
			? t("It still asks for your master password or passkey.")
			: nativeApp
				? t("The key that opens it is kept in the system keychain.")
				: t("The key that opens it stays in this browser, so turn this on only in a browser that nobody else uses.");
	return `<section class="domain-section offline-settings-section">
      <div class="domain-section-heading"><h3>${nativeApp ? t("Mail on this device") : t("Mail on this browser")}</h3></div>
      <p class="domain-help">${nativeApp ? t("Keep an encrypted copy of this mailbox on this device, so it opens and your mail can be read when RabbitMail Server cannot be reached. {opening} What you change in that time is kept and delivered when the server is back. Signing out removes the copy.", { opening }) : t("Keep an encrypted copy of this mailbox on this browser, so it opens and your mail can be read when RabbitMail Server cannot be reached. {opening} What you change in that time is kept and delivered when the server is back. Signing out removes the copy.", { opening })}</p>
      <label class="sign-default"><input type="checkbox" data-change="offline-keep" ${kept ? "checked" : ""}><span>${nativeApp ? t("Keep a copy of this mailbox on this device") : t("Keep a copy of this mailbox on this browser")}</span></label>
      ${
				kept
					? `<label class="sign-default-method" for="offline-messages"><span>${t("Keep")}</span><select id="offline-messages" data-change="offline-messages">${OFFLINE_MESSAGE_CHOICES.map((value) => option(String(value), label(value), value === count)).join("")}</select></label>
      <p class="domain-help" data-offline-progress>${escape(offlineProgressText())}</p>`
					: ""
			}
    </section>`;
}

function accountProfileSection(): string {
	if (state.auth.stage !== "ready") return "";
	return `<section class="domain-section account-profile-section"><div class="domain-section-heading"><div><span class="eyebrow">${t("Account")}</span><h3>${t("Display name")}</h3></div></div><p class="domain-help">${t("Shown beside your address in RabbitMail and on messages sent with its composer. Leave it empty to show RabbitMail mailbox.")}</p><form class="license-redeem-form account-profile-form" data-form="account-profile"><label for="account-display-name"><span>${t("Name")}</span><input id="account-display-name" name="account-display-name" data-input="account-display-name" type="text" autocomplete="name" maxlength="120" value="${escape(accountProfile.draft)}" placeholder="${t("Your name")}"></label><button class="secondary-button" type="submit" ${accountProfile.busy ? "disabled" : ""}>${accountProfile.busy ? t("Saving") : t("Save name")}</button></form>${accountProfile.error ? `<p class="auth-error">${escape(accountProfile.error)}</p>` : ""}${accountProfile.message ? `<p class="domain-help">${escape(accountProfile.message)}</p>` : ""}</section>`;
}

function accountDeletionSection(): string {
	if (state.auth.stage !== "ready" || sharedAccess()) return "";
	const address = state.auth.account?.email ?? t("this mailbox");
	const needsCode = twoFactor.status?.enabled === true;
	const field = (label: string, name: "delete-account-password" | "delete-account-code", value: string) =>
		`<label for="${name}"><span>${label}</span><input id="${name}" name="${name}" data-input="${name}" type="${name === "delete-account-password" ? "password" : "text"}" value="${escape(value)}" autocomplete="${name === "delete-account-password" ? "current-password" : "one-time-code"}" spellcheck="false" autocapitalize="off" required></label>`;
	return `<section class="domain-section"><div class="domain-section-heading"><div><span class="eyebrow">${t("Account")}</span><h3>${t("Delete account")}</h3></div></div><p class="domain-help">${t("Deletes {address} from this RabbitMail server for good, with all its mail, folders, aliases, calendars, contacts and app passwords, and signs out every device. It cannot be undone. Export your mail first under Import and apps if you want to keep it. Accounts at other providers that you connected are not touched.", { address: escape(address) })}</p><form class="license-redeem-form security-form" data-form="delete-account">${field(t("Your password"), "delete-account-password", accountDeletion.password)}${needsCode ? field(t("Code or recovery code"), "delete-account-code", accountDeletion.code) : ""}<button class="danger-text-button" type="submit" ${accountDeletion.busy || !twoFactor.status ? "disabled" : ""}>${accountDeletion.busy ? t("Deleting") : t("Delete account")}</button></form>${accountDeletion.error ? `<p class="auth-error">${escape(accountDeletion.error)}</p>` : !twoFactor.status && twoFactor.error ? `<p class="auth-error">${escape(twoFactor.error)}</p>` : ""}</section>`;
}

async function submitAccountDeletion(): Promise<void> {
	if (!twoFactor.status || accountDeletion.busy) return;
	const address = state.auth.account?.email ?? t("this account");

	if (
		!(await confirmDialog({
			title: t("Delete {address}?", { address }),
			message: t("The account and all its mail, folders, aliases, calendars and contacts are deleted for good. This cannot be undone."),
			confirm: t("Delete account"),
			danger: true,
		}))
	) {
		return;
	}

	accountDeletion.busy = true;
	accountDeletion.error = "";
	render();

	try {
		await deleteAccount(state.auth.serverUrl, accountDeletion.password, twoFactor.status.enabled ? accountDeletion.code : null);
	} catch (error) {
		accountDeletion.error = error instanceof Error ? error.message : t("The account could not be deleted");
		accountDeletion.busy = false;
		render();
		return;
	}

	const deleted = state.auth.account?.id;
	state.domainManagement.open = false;
	await signOut(true);
	if (deleted) void destroyDeviceKeys(deleted).catch(() => undefined);
	state.auth.notice = t("{address} was deleted.", { address });
	render();
}

function storageDetailsDialog(): string {
	if (!state.storageDetailsOpen) return "";
	const syncTitle = isOffline()
		? t("Offline")
		: state.sync.status === "syncing"
			? localMode()
				? t("Checking the mail server")
				: t("Checking encrypted mail")
			: state.sync.status === "error"
				? t("Sync needs attention")
				: localMode()
					? t("Up to date with the mail server")
					: failedSends().length > 0
						? t("A message was not sent")
						: t("Encrypted vault is synced");
	const syncDetail = isOffline()
		? nativeApp
			? t("RabbitMail Server cannot be reached. You see the copy kept on this device, and what you change is kept here until the server is back.")
			: t("RabbitMail Server cannot be reached. You see the copy kept on this browser, and what you change is kept here until the server is back.")
		: state.sync.status === "error"
			? state.sync.error
			: localMode()
				? `${t("{messages} messages cached on this device, encrypted.", { messages: state.messages.length })} ${local.mailbox?.capabilities?.idle ? t("New mail shows up the moment it arrives.") : t("The server is checked every two minutes.")}`
				: t("{objectCount} encrypted objects loaded", { objectCount: state.sync.objectCount });
	return `<div class="compose-overlay"><section class="compose-card storage-details-card" role="dialog" aria-modal="true" aria-labelledby="storage-details-title"><div class="compose-header"><div><span class="eyebrow">${t("Vault and storage")}</span><h2 id="storage-details-title">${t("Status")}</h2></div><button type="button" class="icon-button" data-action="close-storage-details" aria-label="${t("Close vault and storage details")}">${icon("x", 19)}</button></div><div class="storage-details-content"><div class="storage-sync-summary"><span class="sync-status-icon">${icon(syncTrouble() ? "x" : "check", 13)}</span><div><strong>${escape(syncTitle)}</strong><span>${escape(syncDetail)}</span></div></div>${waitingChangesContent()}${state.auth.stage === "ready" ? storageUsageContent() : ""}</div><div class="security-modal-footer"><button type="button" class="primary-button" data-action="close-storage-details">${t("Done")}</button></div></section></div>`;
}

function mailboxLimitText(invitation: DomainMailboxInvitation): string {
	const storage = invitation.storageLimitBytes === null ? t("Shared storage") : formatStorage(invitation.storageLimitBytes);
	const sends = invitation.monthlySendLimit === null ? t("Shared sends") : plural(invitation.monthlySendLimit, "{count} send", "{count} sends");
	return `${storage}, ${sends}`;
}

function domainManagementDialog(): string {
	const management = state.domainManagement;

	if (!management.open) {
		return "";
	}

	const selected = management.domains.find((domain) => domain.id === management.selectedDomainId);
	const domainOptions = management.domains
		.map((domain) => `<option value="${escape(domain.id)}" ${domain.id === management.selectedDomainId ? "selected" : ""}>${escape(domain.name)}</option>`)
		.join("");
	const mailboxRows = management.mailboxes
		.map((mailbox) => {
			const formId = `mailbox-limits-${mailbox.id}`;
			return `
      <tr>
        <td><strong>${escape(mailbox.email)}</strong>${mailbox.manager ? `<small>${t("Domain manager")}</small>` : ""}</td>
        <td><span class="status-pill status-${mailbox.enabled ? "enabled" : "disabled"}">${mailbox.enabled ? t("Enabled") : t("Suspended")}</span></td>
        <td class="mailbox-limit-cell"><small>${t("{storage} used", { storage: formatStorage(mailbox.storageUsedBytes) })}</small><label><span>${t("Storage MiB")}</span><input form="${escape(formId)}" name="storageLimitMiB" type="number" min="1" step="1" value="${mailbox.storageLimitBytes === null ? "" : bytesToMiB(mailbox.storageLimitBytes)}" placeholder="${t("Shared")}"></label></td>
        <td class="mailbox-limit-cell"><small>${t("{sentThisMonth} sent", { sentThisMonth: mailbox.sentThisMonth.toLocaleString(locale()) })}</small><label><span>${t("Monthly sends")}</span><input form="${escape(formId)}" name="monthlySendLimit" type="number" min="0" step="1" value="${mailbox.monthlySendLimit ?? ""}" placeholder="${t("Shared")}"></label></td>
        <td class="mailbox-actions"><form id="${escape(formId)}" data-form="domain-mailbox-limits" data-mailbox="${escape(mailbox.id)}"><button class="table-action" type="submit" ${management.busy ? "disabled" : ""}>${t("Save limits")}</button></form>${mailbox.manager ? "" : `<button type="button" class="table-action" data-action="toggle-domain-mailbox" data-mailbox="${escape(mailbox.id)}" data-enabled="${mailbox.enabled ? "false" : "true"}" ${management.busy ? "disabled" : ""}>${mailbox.enabled ? t("Suspend") : t("Enable")}</button>`}</td>
      </tr>`;
		})
		.join("");
	const invitationRows = management.invitations
		.map((invitation) => {
			const status = invitationStatus(invitation);
			return `
      <tr>
        <td><strong>${escape(invitation.email)}</strong><small>${escape(mailboxLimitText(invitation))}</small><small>${t("Expires {dateTime}", { dateTime: escape(displayDateTime(new Date(invitation.expiresAt))) })}</small></td>
        <td><span class="status-pill status-${status.toLowerCase()}">${status}</span></td>
        <td>${status === t("Ready") ? `<button type="button" class="table-action" data-action="revoke-domain-invitation" data-invitation="${escape(invitation.id)}" ${management.busy ? "disabled" : ""}>${t("Revoke")}</button>` : ""}</td>
      </tr>`;
		})
		.join("");
	const dnsRows =
		management.dns?.records
			.map(
				(record) => `
    <tr>
      <td><strong>${record.type}</strong>${record.priority === undefined ? "" : `<small>${t("Priority {priority}", { priority: record.priority })}</small>`}</td>
      <td><code>${escape(record.host)}</code></td>
      <td><code>${escape(record.value)}</code><small>${escape(record.purpose)}</small></td>
    </tr>`,
			)
			.join("") ?? "";
	const managerContent = selected
		? `
    <section class="domain-section domain-overview">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Domain policy")}</span><h3>${escape(selected.name)}</h3></div><span class="verification-badge">${selected.verifiedAt ? t("Verified") : t("Pending verification")}</span></div>
      <div class="domain-metrics">
        <div><strong>${t("{accountCount} of {maxAccounts}", { accountCount: management.usage.accountCount, maxAccounts: selected.maxAccounts })}</strong><span>${t("Mailboxes")}</span></div>
        <div><strong>${t("{storage} of {storage2}", { storage: formatStorage(management.usage.storageUsedBytes), storage2: formatStorage(selected.storageLimitBytes) })}</strong><span>${t("Shared storage")}</span></div>
        <div><strong>${t("{sentThisMonth} of {monthlySendLimit}", { sentThisMonth: management.usage.sentThisMonth.toLocaleString(locale()), monthlySendLimit: selected.monthlySendLimit.toLocaleString(locale()) })}</strong><span>${t("Monthly sends")}</span></div>
        <div><strong>${management.usage.activeInvitations}</strong><span>${t("Reserved invitations")}</span></div>
      </div>
    </section>
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("DNS ownership and delivery")}</span><h3>${t("Required DNS records")}</h3></div><button type="button" class="secondary-button" data-action="verify-managed-domain" ${management.busy || management.dns?.ownershipVerified ? "disabled" : ""}>${management.dns?.ownershipVerified ? t("Ownership verified") : t("Verify ownership")}</button></div>
      <p class="domain-help">${t("Create the ownership TXT record first. Native mail records are shown for planning, but production MX publishing should wait until the SMTP security milestones are complete.")}</p>
      <div class="domain-table-wrap"><table class="domain-table dns-table"><thead><tr><th>${t("Type")}</th><th>${t("Host")}</th><th>${t("Value")}</th></tr></thead><tbody>${dnsRows || `<tr><td colspan="3">${t("DNS guidance is unavailable")}</td></tr>`}</tbody></table></div>
    </section>
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Mailboxes")}</span><h3>${t("Domain accounts")}</h3></div></div>
      <p class="domain-help">${t("Leave a mailbox limit empty to let it use the shared domain allowance.")}</p>
      <div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Address")}</th><th>${t("Status")}</th><th>${t("Storage")}</th><th>${t("Sends")}</th><th></th></tr></thead><tbody>${mailboxRows || `<tr><td colspan="5">${t("No mailboxes yet")}</td></tr>`}</tbody></table></div>
    </section>
    ${domainSharedSection(selected.name)}
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("New mailbox")}</span><h3>${t("Send a private setup invitation")}</h3></div></div>
      <p class="domain-help">${t("The mailbox owner creates their own passwords and encryption keys. The invitation secret is shown only once.")}</p>
      <form class="domain-invite-form" data-form="domain-invitation">
        <label for="domain-invitation-email"><span>${t("Email address")}</span><input id="domain-invitation-email" name="domain-invitation-email" data-input="domain-invitation-email" type="email" value="${escape(management.invitationEmail)}" placeholder="name@${escape(selected.name)}" required></label>
        <label for="domain-invitation-days"><span>${t("Valid for")}</span><select id="domain-invitation-days" name="domain-invitation-days" data-input="domain-invitation-days"><option value="1" ${management.invitationDays === "1" ? "selected" : ""}>${t("1 day")}</option><option value="7" ${management.invitationDays === "7" ? "selected" : ""}>${t("7 days")}</option><option value="14" ${management.invitationDays === "14" ? "selected" : ""}>${t("14 days")}</option><option value="30" ${management.invitationDays === "30" ? "selected" : ""}>${t("30 days")}</option></select></label>
        <label for="domain-invitation-storage"><span>${t("Storage MiB")}</span><input id="domain-invitation-storage" name="domain-invitation-storage" data-input="domain-invitation-storage" type="number" min="1" step="1" value="${escape(management.invitationStorageMiB)}" placeholder="${t("Shared")}"></label>
        <label for="domain-invitation-sends"><span>${t("Monthly sends")}</span><input id="domain-invitation-sends" name="domain-invitation-sends" data-input="domain-invitation-sends" type="number" min="0" step="1" value="${escape(management.invitationMonthlySends)}" placeholder="${t("Shared")}"></label>
        <button class="primary-button" type="submit" ${management.busy ? "disabled" : ""}>${t("Create invitation")}</button>
      </form>
      ${management.createdInvitation ? `<div class="invitation-secret"><div><strong>${t("Copy this invitation now")}</strong><span>${escape(management.createdInvitation.email)}</span></div><code>${escape(management.createdInvitation.secret)}</code><button type="button" data-action="copy-domain-invitation">${t("Copy")}</button></div>` : ""}
      <div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Invitation")}</th><th>${t("Status")}</th><th></th></tr></thead><tbody>${invitationRows || `<tr><td colspan="3">${t("No invitations yet")}</td></tr>`}</tbody></table></div>
    </section>`
		: `
    <section class="domain-empty"><span>${icon("shield", 24)}</span><h3>${t("No managed domain yet")}</h3><p>${t("Accept an rmd_ manager invitation issued by the server administrator. Your signed-in address must belong to that domain.")}</p></section>`;

	const domainContent = `
            <form class="license-redeem-form" data-form="license">
              <label for="domain-license-key"><span>${t("Storage or send license key")}</span><input id="domain-license-key" name="domain-license-key" data-input="domain-license-key" type="password" value="${escape(management.licenseKey)}" placeholder="rml_..." required></label>
              <button class="secondary-button" type="submit" ${management.busy ? "disabled" : ""}>${t("Redeem")}</button>
            </form>
            <form class="license-redeem-form" data-form="domain-manager-invitation">
              <label for="domain-manager-invitation"><span>${t("Domain manager invitation")}</span><input id="domain-manager-invitation" name="domain-manager-invitation" data-input="domain-manager-invitation" type="password" value="${escape(management.managerInvitationCode)}" placeholder="rmd_..." required></label>
              <button class="secondary-button" type="submit" ${management.busy ? "disabled" : ""}>${t("Accept")}</button>
            </form>
            <section class="domain-section license-entitlements">
              <div class="domain-section-heading"><div><span class="eyebrow">${t("Paid capacity")}</span><h3>${management.entitlements.scope === "domain" ? t("Shared domain licenses") : t("Account licenses")}</h3></div></div>
              <div class="domain-metrics">
                <div><strong>${formatStorage(management.entitlements.activeStorageBytes)}</strong><span>${t("Active extra storage")}</span></div>
                <div><strong>${management.entitlements.sendCreditsRemaining.toLocaleString(locale())}</strong><span>${t("Send credits remaining")}</span></div>
                <div><strong>${management.entitlements.sendCreditsUsed.toLocaleString(locale())}</strong><span>${t("Send credits consumed")}</span></div>
              </div>
            </section>
            ${management.domains.length > 1 ? `<label class="domain-picker" for="managed-domain"><span>${t("Managed domain")}</span><select id="managed-domain" name="managed-domain" data-input="managed-domain">${domainOptions}</select></label>` : ""}
            ${management.loading ? `<div class="domain-loading"><span class="auth-spinner"></span><p>${t("Loading domain settings")}</p></div>` : managerContent}`;
	const tabs = settingsTabs();
	const standalone = localMode();
	const tab = tabs.some((item) => item.id === settingsView.tab) ? settingsView.tab : tabs[0]!.id;
	const active = tabs.find((item) => item.id === tab)!;
	const content: Record<SettingsTab, () => string> = {
		account: () =>
			standalone
				? `${localAccountSection()}${localDavSection()}`
				: `${accountProfileSection()}${storageSettingsSection()}${offlineSettingsSection()}${sharedMailboxesSection()}${accountDeletionSection()}`,
		appearance: () => `${appearanceSection()}${languageSection()}${dateTimeSection()}${messageDisplaySection()}`,
		notifications: () => `${notificationsSection()}${backgroundSection()}`,
		privacy: () => `${privacySection()}${standalone ? "" : senderIconSection()}${unifiedSettingsSection()}`,
		security: () => `${securitySection()}${encryptionKeySection()}${passkeySection()}${ssoSection()}${twoFactorSection()}${signInSection()}`,
		openpgp: () => openPgpSection(),
		smime: () => smimeSection(),
		mail: () =>
			standalone
				? `${conversationSection()}${labelSettingsSection(true, labelTotal)}${sendDelaySection()}${signatureSection()}${filterSection()}`
				: `${conversationSection()}${labelSettingsSection(labelsEditable(), labelTotal)}${sendDelaySection()}${state.mailAccounts.protectedMessages ? protectedLinksSection() : ""}${signatureSection()}${mailRulesSection()}${filterSection()}`,
		aliases: () => privateAliasesSection(),
		apps: () => `${importSection()}${exportSection()}${connectedAccountsSection()}${mailAppsSection()}${sendApiSection()}`,
		domains: () => domainContent,
		about: () => `${aboutSection()}${desktopUpdateSettings()}`,
	};

	return `
    <div class="compose-overlay">
      <section class="compose-card domain-management-card" role="dialog" aria-modal="true" aria-labelledby="domain-management-title">
        <div class="compose-header"><div><span class="eyebrow">${t("Settings")}</span><h2 id="domain-management-title">${escape(active.label)}</h2></div><button class="icon-button" data-action="close-domain-management" aria-label="${t("Close settings")}">${icon("x", 19)}</button></div>
        <div class="settings-layout">
          <nav class="settings-nav" aria-label="${t("Settings sections")}">
            <div class="settings-account"><strong>${escape(state.auth.account?.email ?? local.mailbox?.account.email ?? t("Demo account"))}</strong><span>${escape(standalone ? (local.mailbox?.account.imap.host ?? "") : state.auth.serverUrl)}</span></div>
            <div class="settings-tabs" role="tablist">
              ${tabs
								.map(
									(item) =>
										`<button type="button" role="tab" class="settings-tab${item.id === tab ? " active" : ""}" data-action="settings-tab" data-tab="${item.id}" aria-selected="${item.id === tab}">${icon(item.icon, 17)}<span>${escape(item.label)}</span></button>`,
								)
								.join("")}
            </div>
            <button type="button" class="secondary-button settings-sign-out" data-action="logout">${sharedAccess() ? t("Close shared mailbox") : standalone ? t("Remove from this device") : t("Sign out")}</button>
          </nav>
          <div class="domain-management-body settings-panel" role="tabpanel" data-settings-panel>
            <p class="settings-intro">${escape(active.detail)}</p>
            ${content[tab]()}
          </div>
        </div>
      </section>
    </div>`;
}

type SettingsTab =
	"account" | "appearance" | "notifications" | "privacy" | "security" | "openpgp" | "smime" | "mail" | "aliases" | "apps" | "domains" | "about";

const settingsView: { tab: SettingsTab } = fresh({ tab: "account" });

function settingsTabs(): Array<{ id: SettingsTab; label: string; icon: string; detail: string }> {
	const all: Array<{ id: SettingsTab; label: string; icon: string; detail: string }> = [
		{ id: "account", label: t("Account"), icon: "user", detail: t("Your name on sent mail and how much storage you use.") },
		{ id: "appearance", label: t("Appearance"), icon: "palette", detail: t("Theme, date and time format and how messages are shown.") },
		{ id: "notifications", label: t("Notifications"), icon: "bell", detail: t("Notifications about new mail and running in the background.") },
		{ id: "privacy", label: t("Privacy"), icon: "eye", detail: t("Remote content in messages and sender pictures.") },
		{ id: "security", label: t("Security"), icon: "shield", detail: t("Passwords, encryption keys, passkeys, two-factor sign-in and recent sign-ins.") },
		{ id: "openpgp", label: "OpenPGP", icon: "key", detail: t("Your OpenPGP keys and the keys of people you write to.") },
		{ id: "smime", label: "S/MIME", icon: "badge", detail: t("Your S/MIME certificates and the certificates of people you write to.") },
		{ id: "mail", label: t("Mail"), icon: "mail", detail: t("Undo send, signature, forwarding, auto-replies and filters.") },
		{ id: "aliases", label: t("Aliases"), icon: "at", detail: t("Private addresses for websites, so your own address stays hidden.") },
		{
			id: "apps",
			label: t("Import and apps"),
			icon: "download",
			detail: t("Move mail from another server, check connected accounts and connect other mail apps."),
		},
		{ id: "domains", label: t("Domains and licenses"), icon: "folder", detail: t("Licenses, domain management and mailbox invitations.") },
		{ id: "about", label: t("About"), icon: "info", detail: t("The versions of this app and your server.") },
	];
	const localTabs: SettingsTab[] = ["account", "appearance", "notifications", "privacy", "openpgp", "smime", "mail", "about"];

	if (localMode()) {
		return all
			.filter((item) => localTabs.includes(item.id))
			.map((item) =>
				item.id === "account"
					? { ...item, detail: t("How this device connects to your mail server.") }
					: item.id === "mail"
						? { ...item, detail: t("Conversations, labels, undo send, your signature and filters.") }
						: item,
			);
	}

	const access = sharedAccess();
	const sharedTabs: SettingsTab[] = access?.role === "manage" ? ["account", "appearance", "privacy", "mail", "about"] : ["appearance", "privacy", "about"];
	return access ? all.filter((item) => sharedTabs.includes(item.id)) : all;
}

function passwordField(label: string, name: string, value: string, autocomplete: string): string {
	return `<label for="${name}"><span>${label}</span><input id="${name}" name="${name}" data-input="${name}" type="password" value="${escape(value)}" autocomplete="${autocomplete}" required></label>`;
}

function securitySection(): string {
	const master =
		state.auth.account?.mode === "zero-access"
			? `
      <form class="license-redeem-form security-form" data-form="change-master-password">
        ${passwordField(t("Current master password"), "security-current-master", security.currentMaster, "current-password")}
        ${passwordField(t("New master password"), "security-new-master", security.newMaster, "new-password")}
        ${passwordField(t("Confirm new master password"), "security-confirm-master", security.confirmMaster, "new-password")}
        <button class="secondary-button" type="submit" ${security.busy ? "disabled" : ""}>${t("Change master password")}</button>
      </form>`
			: "";

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Security")}</span><h3>${t("Passwords")}</h3></div></div>
      <p class="domain-help">${t("Changing the account password signs out every other device. App passwords keep working.")}</p>
      <form class="license-redeem-form security-form" data-form="change-password">
        ${passwordField(t("Current password"), "security-current-password", security.currentPassword, "current-password")}
        ${passwordField(t("New password"), "security-new-password", security.newPassword, "new-password")}
        ${passwordField(t("Confirm new password"), "security-confirm-password", security.confirmPassword, "new-password")}
        <button class="secondary-button" type="submit" ${security.busy ? "disabled" : ""}>${t("Change password")}</button>
      </form>
      ${master}
    </section>`;
}

function keyProgressText(): string {
	if (keyRotation.remaining === null) {
		return "";
	}

	if (keyRotation.remaining === 0) {
		return t("All stored mail uses the current key.");
	}

	return keyRotation.running
		? plural(
				keyRotation.remaining,
				"Re-encrypting stored mail, {count} item left. Keep RabbitMail open until it finishes.",
				"Re-encrypting stored mail, {count} items left. Keep RabbitMail open until it finishes.",
			)
		: plural(keyRotation.remaining, "{count} item still uses an earlier key.", "{count} items still use an earlier key.");
}

function encryptionKeySection(): string {
	if (state.auth.account?.mode !== "zero-access") {
		return "";
	}

	const field = (label: string, name: string, value: string, autocomplete: string) =>
		`<label for="${name}"><span>${label}</span><input id="${name}" name="${name}" data-input="${name}" type="password" value="${escape(value)}" autocomplete="${autocomplete}" required></label>`;
	const pending = (state.auth.account.vaultRegistration.previousKeys?.length ?? 0) > 0 || (keyRotation.remaining ?? 0) > 0;
	const recovery = keyRotation.recoveryCode
		? `<div class="invitation-secret"><div><strong>${t("Save your new recovery code")}</strong><span>${t("The old recovery code no longer opens this mailbox. This one is shown only once.")}</span></div><code>${escape(keyRotation.recoveryCode)}</code><button type="button" data-action="copy-key-recovery">${t("Copy")}</button></div><div class="two-factor-buttons key-actions"><button type="button" class="primary-button" data-action="key-recovery-saved">${t("I saved it")}</button></div>`
		: "";
	const form = keyRotation.open
		? `
      <form class="license-redeem-form security-form" data-form="replace-vault-key">
        ${field(t("Current master password"), "key-current-master", keyRotation.currentMaster, "current-password")}
        ${field(t("New master password"), "key-new-master", keyRotation.newMaster, "new-password")}
        ${field(t("Confirm new master password"), "key-confirm-master", keyRotation.confirmMaster, "new-password")}
        <div class="two-factor-buttons"><button type="button" class="text-button" data-action="key-rotation-cancel">${t("Cancel")}</button><button class="primary-button" type="submit" ${keyRotation.busy ? "disabled" : ""}>${keyRotation.busy ? t("Replacing the key") : t("Replace key")}</button></div>
      </form>`
		: recovery
			? ""
			: `<div class="two-factor-buttons key-actions"><button type="button" class="secondary-button" data-action="key-rotation-open" ${pending ? "disabled" : ""}>${t("Replace encryption key")}</button>${pending && !keyRotation.running ? `<button type="button" class="secondary-button" data-action="key-rotation-continue">${t("Continue re-encrypting")}</button>` : ""}</div>`;

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Encryption")}</span><h3>${t("Encryption key")}</h3></div></div>
      <p class="domain-help">${t("Replace the key if your master password, your recovery code or an unlocked device may have been exposed. New mail uses the new key at once and every other device is signed out. This device then re-encrypts your stored mail with the new key in the background, and the old key is deleted when nothing uses it any more. You also get a new recovery code, and passkeys have to be added again.")}</p>
      ${recovery}
      ${form}
      <p class="domain-help key-progress" data-key-progress>${escape(keyProgressText())}</p>
    </section>`;
}

function passkeySection(): string {
	const account = state.auth.account;

	if (!account) {
		return "";
	}

	const zeroAccess = account.mode === "zero-access";
	const unlocking = zeroAccess ? (account.vaultRegistration.passkeys ?? []) : [];
	const signingIn = passkeyForm.signIn ?? [];
	const disabled = passkeyForm.busy ? "disabled" : "";
	const dates = (passkey: SignInPasskey) =>
		passkey.lastUsedAt
			? t("Added {date}, last used {used}", { date: escape(displayDate(new Date(passkey.createdAt))), used: escape(displayDate(new Date(passkey.lastUsedAt))) })
			: t("Added {date}", { date: escape(displayDate(new Date(passkey.createdAt))) });
	const items = [
		...signingIn.map((passkey) => {
			const unlocks = unlocking.some((entry) => entry.credentialId === passkey.credentialId);
			const role = !zeroAccess ? t("Signs in") : unlocks ? t("Signs in and unlocks") : t("Signs in, unlock with the master password");
			return `<li><span><strong>${escape(passkey.label)}</strong><small>${role}</small><small>${dates(passkey)}</small></span><button type="button" class="text-button" data-action="sign-in-passkey-remove" data-passkey="${escape(passkey.id)}" ${disabled}>${t("Remove")}</button></li>`;
		}),
		...unlocking
			.filter((entry) => !signingIn.some((passkey) => passkey.credentialId === entry.credentialId))
			.map(
				(entry) =>
					`<li><span><strong>${escape(entry.label)}</strong><small>${t("Unlocks only. Add it again to also sign in with it")}</small><small>${t("Added {date}", { date: escape(displayDate(new Date(entry.createdAt))) })}</small></span><button type="button" class="text-button" data-action="passkey-remove" data-passkey="${escape(entry.id)}" ${disabled}>${t("Remove")}</button></li>`,
			),
	];
	const field = (label: string, name: string, value: string, type: string, autocomplete: string, placeholder = "") =>
		`<label for="${name}"><span>${label}</span><input id="${name}" name="${name}" data-input="${name}" type="${type}" value="${escape(value)}" autocomplete="${autocomplete}" ${placeholder ? `placeholder="${placeholder}"` : ""} spellcheck="false" autocapitalize="off" ${name === "passkey-label" ? 'maxlength="64"' : ""} required></label>`;
	const form = passkeySignInSupported()
		? `
      <form class="license-redeem-form security-form" data-form="add-passkey">
        ${field(t("Name of this passkey"), "passkey-label", passkeyForm.label, "text", "off", t("Work laptop"))}
        ${field(t("Your password"), "passkey-password", passkeyForm.password, "password", "current-password")}
        ${twoFactor.status?.enabled ? field(t("Code or recovery code"), "passkey-code", passkeyForm.code, "text", "one-time-code") : ""}
        ${zeroAccess ? field(t("Master password"), "passkey-master", passkeyForm.master, "password", "current-password") : ""}
        <button class="secondary-button" type="submit" ${disabled}>${passkeyForm.busy ? t("Waiting for the passkey") : t("Add passkey")}</button>
      </form>`
		: `<p class="domain-help">${passkeysSupported() ? t("The RabbitMail app cannot sign in with passkeys. Add and use them in a browser at this address.") : t("This browser cannot use passkeys.")}</p>`;

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Sign in")}</span><h3>${t("Passkeys")}</h3></div></div>
      <p class="domain-help">${
				zeroAccess
					? t(
							"Sign in and unlock this mailbox with your fingerprint, face or PIN instead of typing your passwords. Unlocking needs a passkey provider with the PRF extension, such as a recent Chrome, Safari, Windows Hello or a security key. Replacing the encryption key keeps passkeys for sign-in, and they unlock again after you remove them and add them again.",
						)
					: t("Sign in with your fingerprint, face or PIN instead of typing your password.")
			} ${t("A passkey cannot be phished and counts as two factors, so it skips the code from your authenticator app. Each passkey works only at the address it was added on. Mail apps keep using app passwords.")} ${twoFactor.status?.enabled ? t("Adding one asks for your password and a code and sends you an email.") : t("Adding one asks for your password and sends you an email.")}</p>
      ${passkeyForm.loadError ? `<p class="domain-help">${escape(passkeyForm.loadError)}</p>` : ""}
      ${items.length > 0 ? `<ul class="passkey-list">${items.join("")}</ul>` : ""}
      ${form}
    </section>`;
}

async function submitAddPasskey(): Promise<void> {
	const account = state.auth.account;
	const label = passkeyForm.label.replace(/\s+/gu, " ").trim();
	passkeyForm.error = "";
	passkeyForm.message = "";

	if (!account) {
		return;
	}

	if (!label || label.length > 64) {
		passkeyForm.error = t("Name the passkey in up to 64 characters");
		render();
		return;
	}

	const zeroAccess = account.mode === "zero-access";
	passkeyForm.busy = true;
	render();

	try {
		if (zeroAccess) {
			try {
				await unlockVault(account.vaultRegistration, passkeyForm.master);
			} catch {
				throw new Error(t("The master password is incorrect"));
			}
		}

		const options = await signInPasskeyOptions(state.auth.serverUrl, passkeyForm.password, twoFactor.status?.enabled ? passkeyForm.code : "");
		const created = await createSignInPasskey(options);

		if (zeroAccess && !created.prfEnabled) {
			throw new Error(
				t(
					"This passkey cannot unlock RabbitMail because it does not support the PRF extension. Try a different passkey provider, and delete the new passkey from this device.",
				),
			);
		}

		const added = await addSignInPasskey(state.auth.serverUrl, label, created.response);
		passkeyForm.signIn = added.passkeys;

		if (zeroAccess) {
			const credentialId = created.response.rawId;
			let prfOutput = created.prfOutput;

			try {
				prfOutput ??= (await evaluatePasskey([{ credentialId, salt: created.salt }])).prfOutput;
				const registration = await addPasskey(account.vaultRegistration, passkeyForm.master, { label, credentialId, salt: created.salt, prfOutput });
				state.auth.account = await updateVaultRegistration(state.auth.serverUrl, registration);
			} catch (error) {
				passkeyForm.signIn = await removeSignInPasskey(state.auth.serverUrl, added.passkey.id).catch(() => passkeyForm.signIn);
				throw error;
			} finally {
				prfOutput?.fill(0);
			}
		}

		passkeyForm.label = "";
		passkeyForm.master = "";
		passkeyForm.password = "";
		passkeyForm.code = "";
		passkeyForm.message = zeroAccess
			? t("{label} can now sign in and unlock this mailbox", { label })
			: t("{label} can now sign in to this mailbox", { label });
	} catch (error) {
		passkeyForm.error = error instanceof Error ? error.message : t("The passkey could not be added");
	} finally {
		passkeyForm.busy = false;
		render();
	}
}

async function deletePasskey(id: string): Promise<void> {
	const account = state.auth.account;

	if (!account) {
		return;
	}

	passkeyForm.busy = true;
	passkeyForm.error = "";
	passkeyForm.message = "";
	render();

	try {
		state.auth.account = await updateVaultRegistration(state.auth.serverUrl, removePasskey(account.vaultRegistration, id));
		passkeyForm.message = t("The passkey was removed. You can also delete it from the device's passkey list.");
	} catch (error) {
		passkeyForm.error = error instanceof Error ? error.message : t("The passkey could not be removed");
	} finally {
		passkeyForm.busy = false;
		render();
	}
}

async function deleteSignInPasskey(id: string): Promise<void> {
	const account = state.auth.account;
	const passkey = passkeyForm.signIn?.find((candidate) => candidate.id === id);

	if (
		!account ||
		!passkey ||
		!(await confirmDialog({
			title: t("Remove the passkey {label}?", { label: passkey.label }),
			message: t("It stops signing in at once."),
			confirm: t("Remove passkey"),
			danger: true,
		}))
	) {
		return;
	}

	passkeyForm.busy = true;
	passkeyForm.error = "";
	passkeyForm.message = "";
	render();

	try {
		passkeyForm.signIn = await removeSignInPasskey(state.auth.serverUrl, id);
		const entry = account.vaultRegistration.passkeys?.find((candidate) => candidate.credentialId === passkey.credentialId);

		if (account.mode === "zero-access" && entry) {
			state.auth.account = await updateVaultRegistration(state.auth.serverUrl, removePasskey(account.vaultRegistration, entry.id));
		}

		passkeyForm.message = t("The passkey was removed. You can also delete it from the device's passkey list.");
	} catch (error) {
		passkeyForm.error = error instanceof Error ? error.message : t("The passkey could not be removed");
	} finally {
		passkeyForm.busy = false;
		render();
	}
}

async function submitPasskeySignIn(): Promise<void> {
	state.auth.serverUrl = normalizeServerUrl(state.auth.serverUrl);
	state.auth.busy = true;
	state.auth.error = "";
	render();
	let prfOutput: Uint8Array | null = null;

	try {
		localStorage.setItem("rabbitmail.serverUrl", state.auth.serverUrl);
		const used = await useSignInPasskey(await passkeySignInOptions(state.auth.serverUrl));
		prfOutput = used.prfOutput;
		const account = await passkeySignIn(state.auth.serverUrl, used.response);
		rememberActiveMailbox(account);
		state.auth.account = account;
		state.auth.stage = "unlock";
		state.auth.authenticationPassword = "";
		state.auth.twoFactorRequired = false;
		state.auth.twoFactorCode = "";

		if (account.mode === "standard") {
			state.auth.masterPassword = "";
			await openStandardVault(account);
			return;
		}

		const entry = account.vaultRegistration.passkeys?.find((candidate) => candidate.credentialId === used.response.rawId);

		if (entry && prfOutput && entry.salt === (await passkeySignInSalt())) {
			unlockedVault = await unlockVaultWithPasskey(account.vaultRegistration, entry.credentialId, prfOutput);
		} else if (state.auth.masterPassword) {
			unlockedVault = await unlockVault(account.vaultRegistration, state.auth.masterPassword);
		} else {
			return;
		}

		state.auth.masterPassword = "";
		state.messages = [];
		state.sync.storage = null;
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	} catch (error) {
		state.auth.error =
			state.auth.stage === "unlock"
				? t("Signed in, but the vault did not unlock. Enter the master password.")
				: error instanceof Error
					? error.message
					: t("Signing in with a passkey failed");
	} finally {
		prfOutput?.fill(0);
		state.auth.busy = false;
		render();
	}
}

async function unlockWithPasskey(): Promise<void> {
	const account = state.auth.account;

	if (!account?.vaultRegistration.passkeys?.length) {
		return;
	}

	state.auth.busy = true;
	state.auth.error = "";
	render();

	try {
		const { credentialId, prfOutput } = await evaluatePasskey(account.vaultRegistration.passkeys);

		try {
			unlockedVault = await unlockVaultWithPasskey(account.vaultRegistration, credentialId, prfOutput);
		} finally {
			prfOutput.fill(0);
		}

		state.auth.masterPassword = "";
		state.messages = [];
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	} catch (error) {
		state.auth.error = error instanceof Error && error.name !== "VaultAuthenticationError" ? error.message : t("This passkey does not unlock this mailbox");
	} finally {
		state.auth.busy = false;
		render();
	}
}

function showKeyProgress(): void {
	const element = document.querySelector<HTMLElement>("[data-key-progress]");

	if (element) {
		element.textContent = keyProgressText();
	}
}

async function submitKeyRotation(): Promise<void> {
	const account = state.auth.account;
	keyRotation.error = "";
	keyRotation.message = "";

	if (!account || account.mode !== "zero-access") {
		return;
	}

	if (keyRotation.newMaster !== keyRotation.confirmMaster) {
		keyRotation.error = t("The new master passwords do not match");
		render();
		return;
	}

	if (keyRotation.newMaster.length < 10) {
		keyRotation.error = t("The master password must be at least 10 characters");
		render();
		return;
	}

	keyRotation.busy = true;
	render();

	try {
		let current: UnlockedVault;

		try {
			current = await unlockVault(account.vaultRegistration, keyRotation.currentMaster);
		} catch {
			throw new Error(t("The current master password is incorrect"));
		}

		const answer = await answerKeyChallenge(current, await vaultKeyChallenge(state.auth.serverUrl), account.id);
		const created = await rotateVault(current, keyRotation.newMaster);
		const updated = await replaceVaultKey(state.auth.serverUrl, answer, created.registration);
		unlockedVault = await unlockVault(updated.vaultRegistration, keyRotation.newMaster);
		state.auth.account = updated;
		keyRotation.recoveryCode = created.recoveryCode;
		keyRotation.open = false;
		keyRotation.currentMaster = "";
		keyRotation.newMaster = "";
		keyRotation.confirmMaster = "";
		keyRotation.failed.clear();
		keyRotation.message = t("The encryption key was replaced. Other devices were signed out.");
		void reencryptStoredMail();
	} catch (error) {
		keyRotation.error = error instanceof Error ? error.message : t("The key could not be replaced");
	} finally {
		keyRotation.busy = false;
		render();
	}
}

async function reencryptRecord(record: VaultObjectRecord): Promise<void> {
	const account = state.auth.account;
	const vault = unlockedVault;

	if (!account || !vault) {
		throw new Error(t("The mailbox is locked"));
	}

	const registration = account.vaultRegistration;
	const { object } = await getVaultObject(state.auth.serverUrl, record.id);
	const plaintext = await decryptVaultObject(vault, object);
	let summary: Uint8Array | null = null;
	let summaryObject: EncryptedVaultObject | null = null;

	try {
		if (record.descriptor.purpose === "message") {
			summaryObject = (await fetchSummaries(state.auth.serverUrl, [record.id]))[record.id] ?? null;
			summary = summaryObject ? await decryptVaultObject(vault, summaryObject).catch(() => null) : null;
		}

		await putVaultObject(state.auth.serverUrl, await encryptVaultObject(registration, object.descriptor, plaintext));

		if (summary && summaryObject) {
			await putMessageSummary(state.auth.serverUrl, record.id, await encryptVaultObject(registration, summaryObject.descriptor, summary));
		}
	} finally {
		plaintext.fill(0);
		summary?.fill(0);
	}
}

async function reencryptStoredMail(): Promise<void> {
	if (keyRotation.running || state.auth.stage !== "ready" || state.auth.account?.mode !== "zero-access" || !unlockedVault) {
		return;
	}

	keyRotation.running = true;
	keyRotation.error = "";
	showKeyProgress();

	try {
		const aliases = aliasContext();
		const aliasNotesFailed = aliases ? await reencryptAliasNotes(aliases) : 0;

		for (;;) {
			const status = await vaultKeyStatus(state.auth.serverUrl);
			keyRotation.remaining = status.previousKeys.reduce((total, key) => total + key.objects, 0);
			showKeyProgress();
			const pending = status.previousKeys.find((key) => key.objects > 0);

			if (!pending) {
				for (const key of status.previousKeys) {
					state.auth.account = await retireVaultKey(state.auth.serverUrl, key.keyId);
				}

				break;
			}

			const records = (await listVaultObjectsByKey(state.auth.serverUrl, pending.keyId)).filter((record) => !keyRotation.failed.has(record.id));

			if (records.length === 0 && keyRotation.failed.size === 0) {
				keyRotation.error =
					aliasNotesFailed > 0
						? plural(
								aliasNotesFailed,
								"{count} alias note could not be re-encrypted, so the old key is kept for it",
								"{count} alias notes could not be re-encrypted, so the old key is kept for them",
							)
						: t("Some stored items could not be re-encrypted, so the old key is kept for them");
				break;
			}

			if (records.length === 0) {
				keyRotation.error = plural(
					keyRotation.failed.size,
					"{count} stored item could not be re-encrypted, so the old key is kept for it",
					"{count} stored items could not be re-encrypted, so the old key is kept for them",
				);
				break;
			}

			for (const record of records) {
				try {
					await reencryptRecord(record);
				} catch {
					keyRotation.failed.add(record.id);
				}

				keyRotation.remaining = Math.max(0, (keyRotation.remaining ?? 1) - 1);
				showKeyProgress();
			}
		}
	} catch (error) {
		keyRotation.error = error instanceof Error ? t("Re-encrypting stopped: {message}", { message: error.message }) : t("Re-encrypting stopped");
	} finally {
		keyRotation.running = false;
	}

	render();
}

function twoFactorSection(): string {
	const status = twoFactor.status;
	const field = (label: string, name: "two-factor-password" | "two-factor-code", value: string, extra = "") =>
		`<label for="${name}-${extra || "main"}"><span>${label}</span><input id="${name}-${extra || "main"}" name="${name}" data-input="${name}" type="${name === "two-factor-password" ? "password" : "text"}" value="${escape(value)}" autocomplete="${name === "two-factor-password" ? "current-password" : "one-time-code"}" spellcheck="false" autocapitalize="off" required></label>`;
	let body: string;

	if (twoFactor.recoveryCodes) {
		body = `
      <p class="domain-help">${t("Each recovery code signs you in once if your phone is lost. Store them in a password manager or print them. They are not shown again.")}</p>
      <ol class="two-factor-codes">${twoFactor.recoveryCodes.map((code) => `<li><code>${escape(code)}</code></li>`).join("")}</ol>
      <div class="two-factor-buttons"><button type="button" class="secondary-button" data-action="copy-two-factor-codes">${t("Copy all")}</button><button type="button" class="primary-button" data-action="two-factor-saved">${t("I saved them")}</button></div>`;
	} else if (twoFactor.enrollment) {
		body = `
      <div class="two-factor-setup">
        <div class="two-factor-qr" role="img" aria-label="${t("QR code for your authenticator app")}">${toSVG(twoFactor.enrollment.uri, { margin: 2, dark: "#1d1e1b", light: "#ffffff" })}</div>
        <div>
          <p class="domain-help">${t("Scan the code with an authenticator app such as Aegis, 2FAS, Google Authenticator or 1Password. If you cannot scan it, enter this key.")}</p>
          <code class="two-factor-secret">${escape(twoFactor.enrollment.secret.replace(/(.{4})/gu, "$1 ").trim())}</code>
          <form class="license-redeem-form security-form" data-form="two-factor-confirm">
            ${field(t("Code the app shows now"), "two-factor-code", twoFactor.code, "confirm")}
            <button class="primary-button" type="submit" ${twoFactor.busy ? "disabled" : ""}>${t("Turn on")}</button>
          </form>
          <button type="button" class="text-button" data-action="two-factor-cancel">${t("Cancel")}</button>
        </div>
      </div>`;
	} else if (!status?.enabled) {
		body = `
      <p class="domain-help">${t("Ask for a code from your phone after the password, so a leaked password alone cannot open this account. Mail apps keep using their app passwords.")}</p>
      <form class="license-redeem-form security-form" data-form="two-factor-setup">
        ${field(t("Your password"), "two-factor-password", twoFactor.password, "setup")}
        <button class="secondary-button" type="submit" ${twoFactor.busy || !status ? "disabled" : ""}>${t("Set up two-factor sign-in")}</button>
      </form>`;
	} else {
		const left = status.recoveryCodesLeft;
		body = `
      <p class="domain-help">${plural(left, "{count} unused recovery code left.", "{count} unused recovery codes left.")}${left <= 3 ? ` ${t("Make new ones before you run out.")}` : ""} ${t("Enter your password and a code to change anything here.")}</p>
      <form class="license-redeem-form security-form" data-form="two-factor-codes">
        ${field(t("Your password"), "two-factor-password", twoFactor.password, "manage")}
        ${field(t("Code or recovery code"), "two-factor-code", twoFactor.code, "manage")}
        <div class="two-factor-buttons"><button class="secondary-button" type="submit" ${twoFactor.busy ? "disabled" : ""}>${t("Make new recovery codes")}</button><button class="danger-text-button" type="submit" data-two-factor-disable ${twoFactor.busy ? "disabled" : ""}>${t("Turn off")}</button></div>
      </form>`;
	}

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Security")}</span><h3>${t("Two-factor sign-in")} <span class="two-factor-state ${status?.enabled ? "two-factor-on" : ""}">${status?.enabled ? t("On") : t("Off")}</span></h3></div></div>
      ${body}
    </section>`;
}

const FILTER_FIELDS: Array<[FilterField, string]> = [
	["from", t("From")],
	["to", t("To or Cc")],
	["subject", t("Subject")],
	["list", t("Mailing list")],
];
const FILTER_OPERATORS: Array<[FilterOperator, string]> = [
	["contains", t("contains")],
	["not-contains", t("does not contain")],
	["is", t("is exactly")],
];

const filters: { loaded: boolean; rules: FilterRule[]; draft: FilterRule | null; index: number; busy: boolean; error: string; message: string } = fresh({
	loaded: false,
	rules: [],
	draft: null,
	index: -1,
	busy: false,
	error: "",
	message: "",
});
let filtersRevision = 0;

function blockedSenderRuleAddress(rule: FilterRule): string | null {
	const condition = rule.conditions[0];
	return rule.id.startsWith("blocked-sender-") &&
		rule.conditions.length === 1 &&
		condition?.field === "from" &&
		condition.operator === "is" &&
		rule.actions.folder === "Junk" &&
		rule.stop
		? condition.value.trim().toLowerCase()
		: null;
}

function filterOwner(): string | undefined {
	if (localMode()) {
		return local.filters && local.mailbox ? `local:${local.mailbox.account.id}` : undefined;
	}

	return state.auth.stage === "ready" ? state.auth.account?.id : undefined;
}

async function readFilterRules(): Promise<FilterRule[]> {
	return localMode() ? [...(local.filters?.rules ?? [])] : filterRules(state.auth.serverUrl);
}

async function writeFilterRules(next: FilterRule[]): Promise<FilterRule[]> {
	if (!localMode()) {
		return saveFilterRules(state.auth.serverUrl, next);
	}

	if (!local.filters) {
		throw new Error(t("The account is not open"));
	}

	return local.filters.save(next);
}

async function setSenderBlocked(address: string, blocked: boolean): Promise<void> {
	address = address.trim().toLowerCase();
	const accountId = filterOwner();
	if (!accountId || filters.busy || !/^[^\s<>@"']+@[^\s<>@"']+$/u.test(address) || address.length > 200) return;
	filtersRevision += 1;
	filters.busy = true;
	state.readerMenuOpen = false;
	render();
	try {
		const current = await readFilterRules();
		if (filterOwner() !== accountId) return;
		const existing = current.find((rule) => blockedSenderRuleAddress(rule) === address);
		let next: FilterRule[];
		if (blocked) {
			const rule: FilterRule = existing
				? { ...existing, enabled: true }
				: {
						id: `blocked-sender-${crypto.randomUUID()}`,
						name: t("Blocked: {address}", { address }),
						enabled: true,
						match: "all",
						conditions: [{ field: "from", operator: "is", value: address }],
						actions: { folder: "Junk", markRead: false, star: false, trash: false },
						stop: true,
					};
			next = [rule, ...current.filter((item) => item.id !== rule.id)];
		} else {
			next = current.filter((rule) => blockedSenderRuleAddress(rule) !== address);
		}
		const saved = await writeFilterRules(next);
		if (filterOwner() !== accountId) return;
		filters.rules = saved;
		filters.loaded = true;
		toast(
			blocked ? t("Future mail from {address} will go to Junk.", { address }) : t("{address} is unblocked. Future mail can reach your Inbox.", { address }),
		);
	} catch (error) {
		if (filterOwner() === accountId) reportActionError(error);
	} finally {
		if (filterOwner() === accountId) {
			filters.busy = false;
			render();
		}
	}
}

function newFilterRule(): FilterRule {
	return {
		id: crypto.randomUUID(),
		name: "",
		enabled: true,
		match: "all",
		conditions: [{ field: "from", operator: "contains", value: "" }],
		actions: { folder: null, markRead: false, star: false, trash: false, labels: [] },
		stop: false,
	};
}

function filterSummary(rule: FilterRule): string {
	const conditions = rule.conditions
		.map(
			(condition) =>
				`${FILTER_FIELDS.find(([field]) => field === condition.field)?.[1] ?? condition.field} ${FILTER_OPERATORS.find(([operator]) => operator === condition.operator)?.[1] ?? condition.operator} "${condition.value}"`,
		)
		.join(rule.match === "all" ? ` ${t("and")} ` : ` ${t("or")} `);
	const actions = [
		rule.actions.trash ? t("move to Trash") : rule.actions.folder ? t("move to {folder}", { folder: rule.actions.folder }) : "",
		rule.actions.markRead ? t("mark as read") : "",
		rule.actions.star ? t("star") : "",
		rule.actions.labels?.length ? t("label {names}", { names: rule.actions.labels.map((keyword) => labelFor(keyword).name).join(", ") }) : "",
	].filter(Boolean);
	const values = { conditions, actions: actions.join(", ") };
	return rule.stop ? t("If {conditions}, {actions}, then stop", values) : t("If {conditions}, {actions}", values);
}

function option(value: string, label: string, selected: boolean): string {
	return `<option value="${escape(value)}" ${selected ? "selected" : ""}>${escape(label)}</option>`;
}

function filterEditor(draft: FilterRule): string {
	const folders = ["Archive", ...state.customFolders];
	return `
      <form class="filter-editor" data-form="filter-rule">
        <label class="filter-name" for="filter-name"><span>${t("Rule name")}</span><input id="filter-name" data-input="filter-name" value="${escape(draft.name)}" maxlength="100" placeholder="${t("Newsletters")}" required></label>
        <label for="filter-match"><span>${t("Use it when")}</span><select id="filter-match" data-input="filter-match">${option("all", t("all conditions match"), draft.match === "all")}${option("any", t("any condition matches"), draft.match === "any")}</select></label>
        <div class="filter-conditions filter-wide">
          ${draft.conditions
						.map(
							(condition, index) => `
          <div class="filter-condition">
            <select aria-label="${t("Field")}" data-input="filter-field" data-index="${index}">${FILTER_FIELDS.map(([value, label]) => option(value, label, condition.field === value)).join("")}</select>
            <select aria-label="${t("Comparison")}" data-input="filter-operator" data-index="${index}">${FILTER_OPERATORS.map(([value, label]) => option(value, label, condition.operator === value)).join("")}</select>
            <input aria-label="${t("Value")}" data-input="filter-value" data-index="${index}" value="${escape(condition.value)}" maxlength="200" required>
            ${draft.conditions.length > 1 ? `<button type="button" class="icon-button" data-action="filter-remove-condition" data-index="${index}" aria-label="${t("Remove condition")}">${icon("x", 15)}</button>` : ""}
          </div>`,
						)
						.join("")}
          ${draft.conditions.length < 10 ? `<button type="button" class="text-button" data-action="filter-add-condition">${t("Add condition")}</button>` : ""}
        </div>
        <label class="filter-wide" for="filter-folder"><span>${t("Move to folder")}</span><input id="filter-folder" data-input="filter-folder" list="filter-folder-names" value="${escape(draft.actions.folder ?? "")}" maxlength="200" placeholder="${t("Leave empty to keep it in the Inbox")}" ${draft.actions.trash ? "disabled" : ""}><datalist id="filter-folder-names">${folders.map((name) => `<option value="${escape(name)}"></option>`).join("")}</datalist></label>
        <div class="filter-checks filter-wide">
          <label class="mail-rules-check"><input type="checkbox" data-input="filter-read" ${draft.actions.markRead ? "checked" : ""}><span>${t("Mark as read")}</span></label>
          <label class="mail-rules-check"><input type="checkbox" data-input="filter-star" ${draft.actions.star ? "checked" : ""}><span>${t("Star")}</span></label>
          <label class="mail-rules-check"><input type="checkbox" data-input="filter-trash" ${draft.actions.trash ? "checked" : ""}><span>${t("Move to Trash")}</span></label>
          <label class="mail-rules-check"><input type="checkbox" data-input="filter-stop" ${draft.stop ? "checked" : ""}><span>${t("Skip the rules below")}</span></label>
        </div>
        ${
					labelState.items.length > 0
						? `<div class="filter-checks filter-labels filter-wide"><span>${t("Add labels")}</span>${labelState.items
								.map(
									(item) =>
										`<label class="mail-rules-check"><input type="checkbox" data-input="filter-label" data-keyword="${escape(item.keyword)}" ${draft.actions.labels?.includes(item.keyword) ? "checked" : ""}><span class="label-dot" style="--label-color:${escape(item.color)}"></span><span>${escape(item.name)}</span></label>`,
								)
								.join("")}</div>`
						: ""
				}
        <div class="filter-buttons filter-wide">
          <button class="primary-button" type="submit" ${filters.busy ? "disabled" : ""}>${t("Save rule")}</button>
          <button type="button" class="text-button" data-action="filter-cancel">${t("Cancel")}</button>
        </div>
      </form>`;
}

function filterSection(): string {
	if (!filters.loaded) {
		return "";
	}

	const zeroAccess =
		state.auth.account?.mode === "zero-access"
			? `<p class="domain-help mail-rules-warning">${t("Rules are stored on the server without vault encryption. They read the sender, recipients, subject and mailing list of new mail as it arrives, before it is encrypted for your vault.")}</p>`
			: "";
	const blocked = filters.rules
		.map((rule) => ({ rule, address: blockedSenderRuleAddress(rule) }))
		.filter((item): item is { rule: FilterRule; address: string } => item.address !== null)
		.map(
			({ rule, address }) =>
				`<li class="${rule.enabled ? "" : "filter-off"}"><div><strong>${escape(address)}</strong><span>${rule.enabled ? t("Future messages go to Junk") : t("Blocking paused")}</span></div><div class="filter-row-actions"><button type="button" class="danger-text-button" data-action="unblock-sender" data-address="${escape(address)}" ${filters.busy ? "disabled" : ""}>${t("Unblock")}</button></div></li>`,
		)
		.join("");
	const list = filters.rules
		.flatMap((rule, index) =>
			blockedSenderRuleAddress(rule)
				? []
				: [
						`
        <li class="${rule.enabled ? "" : "filter-off"}">
          <div><strong>${escape(rule.name)}</strong><span>${escape(filterSummary(rule))}</span></div>
          <div class="filter-row-actions">
            <label class="mail-rules-check" title="${rule.enabled ? t("Turn off") : t("Turn on")}"><input type="checkbox" aria-label="${t("Rule is on")}" data-input="filter-enabled" data-index="${index}" ${rule.enabled ? "checked" : ""} ${filters.busy ? "disabled" : ""}></label>
            <button type="button" class="icon-button" data-action="filter-up" data-index="${index}" aria-label="${t("Move up")}" ${index === 0 || blockedSenderRuleAddress(filters.rules[index - 1]!) || filters.busy ? "disabled" : ""}>${icon("chevronUp", 15)}</button>
            <button type="button" class="icon-button" data-action="filter-down" data-index="${index}" aria-label="${t("Move down")}" ${index === filters.rules.length - 1 || filters.busy ? "disabled" : ""}>${icon("chevronDown", 15)}</button>
            <button type="button" class="text-button" data-action="filter-edit" data-index="${index}" ${filters.busy ? "disabled" : ""}>${t("Edit")}</button>
            <button type="button" class="danger-text-button" data-action="filter-delete" data-index="${index}" ${filters.busy ? "disabled" : ""}>${t("Delete")}</button>
          </div>
          ${filters.draft && filters.index === index ? filterEditor(filters.draft) : ""}
        </li>`,
					],
		)
		.join("");
	return `
    <section class="domain-section filter-section" id="filter-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Mail safety")}</span><h3>${t("Blocked senders")}</h3></div></div>
      <p class="domain-help">${t("Future mail from blocked addresses goes to Junk. Existing messages stay where they are, and senders are not notified.")}</p>
      ${zeroAccess}
      <form class="filter-block-form" data-form="block-sender"><input type="email" name="address" aria-label="${t("Email address to block")}" placeholder="name@example.com" maxlength="200" required><button type="submit" class="secondary-button" ${filters.busy ? "disabled" : ""}>${t("Block address")}</button></form>
      ${blocked ? `<ul class="filter-list">${blocked}</ul>` : `<p class="domain-help">${t("No blocked senders.")}</p>`}
      <div class="domain-section-heading filter-rules-heading"><div><h3>${t("Filter rules")}</h3></div>${filters.draft ? "" : `<button type="button" class="secondary-button" data-action="filter-add" ${filters.rules.length >= 100 ? "disabled" : ""}>${t("Add rule")}</button>`}</div>
      <p class="domain-help">${
				localMode()
					? t(
							"Rules run on this device when new mail reaches the Inbox, from top to bottom. They work while the app is open and catch up on the newest mail when it opens again. Rules and blocked senders are kept on this device. A folder that does not exist yet is created.",
						)
					: t(
							"Rules run on the server as mail arrives, from top to bottom, so they work even when no app is open. Mail marked as junk is never touched. A folder that does not exist yet is created.",
						)
			}</p>
      ${list ? `<ol class="filter-list">${list}</ol>` : filters.draft ? "" : `<p class="domain-help">${t("No rules yet.")}</p>`}
      ${filters.draft && filters.index === -1 ? filterEditor(filters.draft) : ""}

    </section>`;
}

function patchFilterSection(): void {
	flushFeedback();
	const section = root.querySelector("#filter-section");

	if (section) {
		section.outerHTML = filterSection();
	}
}

async function loadFilters(): Promise<void> {
	const accountId = filterOwner();

	if (!accountId) {
		return;
	}

	const revision = filtersRevision;

	try {
		const loaded = await readFilterRules();
		if (filterOwner() !== accountId || filtersRevision !== revision) return;
		filters.rules = loaded;
		filters.loaded = true;
	} catch {
		if (filterOwner() !== accountId || filtersRevision !== revision) return;
		filters.loaded = false;
	}

	render();
}

async function storeFilters(next: FilterRule[], message: string): Promise<boolean> {
	filtersRevision += 1;
	filters.busy = true;
	filters.error = "";
	filters.message = "";
	patchFilterSection();

	try {
		filters.rules = await writeFilterRules(next);
		filters.message = message;
		return true;
	} catch (error) {
		filters.error = error instanceof Error ? error.message : t("The rules could not be saved");
		return false;
	} finally {
		filters.busy = false;
		patchFilterSection();
	}
}

async function submitFilter(): Promise<void> {
	const draft = filters.draft;

	if (!draft) {
		return;
	}

	const rule: FilterRule = {
		...draft,
		name: draft.name.trim(),
		conditions: draft.conditions.map((condition) => ({ ...condition, value: condition.value.trim() })),
		actions: { ...draft.actions, folder: draft.actions.trash ? null : draft.actions.folder?.trim() || null },
	};
	const next = filters.index === -1 ? [...filters.rules, rule] : filters.rules.map((item, index) => (index === filters.index ? rule : item));

	if (await storeFilters(next, t("The rule was saved."))) {
		filters.draft = null;
		filters.index = -1;
		patchFilterSection();
	}
}

const mailImport: {
	loaded: boolean;
	data: ImportState | null;
	busy: boolean;
	error: string;
	host: string;
	port: string;
	security: "tls" | "starttls";
	username: string;
	password: string;
	keepSyncing: boolean;
	includeJunk: boolean;
	timer: ReturnType<typeof setTimeout> | null;
	refreshAfter: boolean;
} = fresh({
	loaded: false,
	data: null,
	busy: false,
	error: "",
	host: "",
	port: "993",
	security: "tls",
	username: "",
	password: "",
	keepSyncing: true,
	includeJunk: false,
	timer: null,
	refreshAfter: false,
});

function importRunning(): boolean {
	const progress = mailImport.data?.progress;
	return mailImport.data?.import?.lastStatus === "running" || progress?.phase === "connecting" || progress?.phase === "importing";
}

const mailExport = fresh({
	format: "zip" as ExportFormat,
	connected: true,
	running: false,
	progress: null as ExportProgress | null,
	controller: null as AbortController | null,
	result: "",
});

function exportSection(): string {
	const progress = mailExport.progress;
	const percent = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
	const live =
		mailExport.running && progress
			? `<div class="import-progress"><div class="import-bar"><span style="width:${percent}%"></span></div><p class="domain-help">${progress.total === 0 ? t("Listing messages") : t("{done} of {total} messages written", { done: progress.done.toLocaleString(locale()), total: progress.total.toLocaleString(locale()) })}</p></div>`
			: mailExport.result
				? `<p class="domain-help export-result">${escape(mailExport.result)}</p>`
				: "";
	const hasConnected = state.mailAccounts.items.length > 0;
	return `
    <section class="domain-section export-section" id="export-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Moving out")}</span><h3>${t("Export mailbox")}</h3></div></div>
      <p class="domain-help">${t("Saves every message in this mailbox as a file you can open in Thunderbird, Apple Mail and most other mail apps. Messages are decrypted on this device and never leave it unencrypted. Messages encrypted with OpenPGP stay encrypted in the file.")}</p>
      <form class="license-redeem-form security-form export-form" data-form="mailbox-export">
        <label for="export-format"><span>${t("Format")}</span><select id="export-format" name="export-format" data-input="export-format" ${mailExport.running ? "disabled" : ""}><option value="zip" ${mailExport.format === "zip" ? "selected" : ""}>${t("ZIP with one mbox file for each folder")}</option><option value="mbox" ${mailExport.format === "mbox" ? "selected" : ""}>${t("One mbox file with all folders")}</option></select></label>
        ${hasConnected ? `<label class="mail-rules-check" for="export-connected"><input id="export-connected" name="export-connected" data-input="export-connected" type="checkbox" ${mailExport.connected ? "checked" : ""} ${mailExport.running ? "disabled" : ""}><span>${t("Include mail from connected accounts")}</span></label>` : ""}
        ${mailExport.running ? `<button class="secondary-button" type="button" data-action="export-stop">${t("Stop")}</button>` : `<button class="primary-button" type="submit">${t("Export")}</button>`}
      </form>
      ${live}
    </section>`;
}

async function exportSink(name: string, type: string): Promise<ExportSink | null> {
	const picker = (
		window as unknown as {
			showSaveFilePicker?: (
				options: object,
			) => Promise<{ createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }> }>;
		}
	).showSaveFilePicker;

	if (picker && !nativeAndroid) {
		try {
			const handle = await picker({
				suggestedName: name,
				types: [{ description: name.endsWith(".zip") ? t("ZIP archive") : t("Mailbox file"), accept: { [type]: [name.slice(name.lastIndexOf("."))] } }],
			});
			const writable = await handle.createWritable();
			return { write: (bytes) => writable.write(bytes), close: () => writable.close(), abort: async () => writable.abort?.() };
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") return null;
		}
	}

	const parts: Blob[] = [];
	return {
		write: async (bytes) => {
			parts.push(new Blob([bytes.slice()]));
		},
		abort: async () => {
			parts.length = 0;
		},
		close: async () => {
			const blob = new Blob(parts, { type });
			parts.length = 0;

			if (nativeAndroid) {
				await saveAndroidFile(name, type, new Uint8Array(await blob.arrayBuffer()));
				return;
			}

			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = name;
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 120_000);
		},
	};
}

async function exportItems(): Promise<ExportItem[]> {
	const serverUrl = state.auth.serverUrl;
	const own = safeName(state.auth.account?.email ?? "RabbitMail");
	const [mailbox, others, connected] = await Promise.all([
		getMailboxState(serverUrl, {}),
		mailExport.connected ? listVaultObjects(serverUrl, {}, true, Number.POSITIVE_INFINITY) : Promise.resolve([]),
		mailExport.connected ? getConnectedMessages(serverUrl).catch(() => []) : Promise.resolve([]),
	]);
	const folders = new Map(connected.map((entry) => [entry.id, entry.folder]));
	const accounts = new Map(state.mailAccounts.items.map((account) => [account.id, account]));
	const items: ExportItem[] = mailbox.messages.map((message) => ({
		id: message.id,
		path: `${own}/${safeName(folderLabel(folderIdFor(message.folder)))}`,
		date: message.internalDate,
	}));

	for (const record of others) {
		if (record.descriptor.purpose !== "message") continue;
		const account = accounts.get(record.descriptor.accountId);
		const folder = folders.get(record.id) ?? (record.descriptor.objectId.startsWith("smtp:") ? "Sent" : "INBOX");
		items.push({
			id: record.id,
			path: `${safeName(account ? `${account.label} ${account.email}` : t("Removed accounts"))}/${safeName(folderLabel(folderIdFor(folder)))}`,
			date: record.createdAt,
		});
	}

	return items;
}

async function exportRaw(id: string): Promise<Uint8Array> {
	if (!unlockedVault) {
		throw new Error(t("Vault is locked"));
	}

	const stored = await getVaultObject(state.auth.serverUrl, id);
	const plaintext = await decryptVaultObject(unlockedVault, stored.object);

	try {
		return decodeStoredMailMessage(plaintext).raw.slice();
	} finally {
		plaintext.fill(0);
	}
}

async function runExport(): Promise<void> {
	if (mailExport.running || state.auth.stage !== "ready" || !state.auth.account) {
		return;
	}

	const format = mailExport.format;
	const day = localDay(new Date());
	const name = `RabbitMail ${safeName(state.auth.account.email)} ${day}.${format === "zip" ? "zip" : "mbox"}`;
	const sink = await exportSink(name, format === "zip" ? "application/zip" : "application/mbox");

	if (!sink) {
		return;
	}

	const controller = new AbortController();
	Object.assign(mailExport, { running: true, controller, result: "", progress: { done: 0, total: 0, failed: 0 } });
	render();
	let painted = 0;

	try {
		const items = await exportItems();
		mailExport.progress = { done: 0, total: items.length, failed: 0 };
		render();
		const result = await exportMailbox(
			items,
			format,
			sink,
			exportRaw,
			(progress) => {
				mailExport.progress = progress;

				if (Date.now() - painted > 250 || progress.done === progress.total) {
					painted = Date.now();
					render();
				}
			},
			controller.signal,
		);
		const written = result.done - result.failed;
		mailExport.result = `${plural(written, "{count} message was exported to {name}.", "{count} messages were exported to {name}.", { name })}${result.failed > 0 ? ` ${plural(result.failed, "{count} could not be opened and was left out.", "{count} could not be opened and were left out.")}` : ""}`;
		toast(mailExport.result, result.failed > 0 ? "error" : "success");
	} catch (error) {
		await sink.abort().catch(() => undefined);
		mailExport.result = error instanceof DOMException && error.name === "AbortError" ? t("The export was stopped and no file was saved.") : "";

		if (!mailExport.result) {
			reportActionError(error);
		}
	} finally {
		mailExport.running = false;
		mailExport.controller = null;
		render();
	}
}

function importSection(): string {
	const data = mailImport.data;
	const settings = data?.import;
	const heading = `<div class="domain-section-heading"><div><span class="eyebrow">${t("Moving in")}</span><h3>${t("Import mail from another server")}</h3></div></div>`;

	if (!mailImport.loaded) {
		return `<section class="domain-section import-section" id="import-section">${heading}<p class="domain-help">${t("Loading")}</p></section>`;
	}

	if (!settings) {
		return `
    <section class="domain-section import-section" id="import-section">
      ${heading}
      <p class="domain-help">${t("Copies every folder and message from another mail server over IMAP, for example your old Mailu server, with read, flagged and answered marks and the original dates. Each message is encrypted for this mailbox as it arrives. The password is stored encrypted on the server so it can keep copying new mail until you switch over.")}</p>
      <form class="license-redeem-form security-form import-form" data-form="imap-import">
        <label class="import-host" for="import-host"><span>${t("IMAP server")}</span><input id="import-host" name="import-host" data-input="import-host" value="${escape(mailImport.host)}" placeholder="mail.example.com" autocomplete="off" spellcheck="false" autocapitalize="off" required></label>
        <label for="import-port"><span>${t("Port")}</span><input id="import-port" name="import-port" data-input="import-port" type="number" min="1" max="65535" value="${escape(mailImport.port)}" required></label>
        <label for="import-security"><span>${t("Security")}</span><select id="import-security" name="import-security" data-input="import-security"><option value="tls" ${mailImport.security === "tls" ? "selected" : ""}>TLS</option><option value="starttls" ${mailImport.security === "starttls" ? "selected" : ""}>${t("STARTTLS")}</option></select></label>
        <label for="import-username"><span>${t("Username")}</span><input id="import-username" name="import-username" data-input="import-username" value="${escape(mailImport.username)}" autocomplete="off" spellcheck="false" autocapitalize="off" required></label>
        <label for="import-password"><span>${t("Password")}</span><input id="import-password" name="import-password" data-input="import-password" type="password" value="${escape(mailImport.password)}" autocomplete="new-password" required></label>
        <label class="mail-rules-check import-wide" for="import-keep"><input id="import-keep" name="import-keep" data-input="import-keep" type="checkbox" ${mailImport.keepSyncing ? "checked" : ""}><span>${t("Keep copying new mail and read marks every 10 minutes until I stop it")}</span></label>
        <label class="mail-rules-check import-wide" for="import-junk"><input id="import-junk" name="import-junk" data-input="import-junk" type="checkbox" ${mailImport.includeJunk ? "checked" : ""}><span>${t("Also copy Junk and Trash")}</span></label>
        <button class="primary-button" type="submit" ${mailImport.busy ? "disabled" : ""}>${mailImport.busy ? t("Connecting") : t("Start import")}</button>
      </form>
    </section>`;
	}

	const running = importRunning();
	const progress = data?.progress;
	const status = running ? t("Running") : settings.lastStatus === "done" ? t("Done") : settings.lastStatus === "failed" ? t("Failed") : t("Not run yet");
	const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
	const importCounts = {
		done: formatNumber(progress?.done ?? 0),
		total: formatNumber(progress?.total ?? 0),
		imported: formatNumber(progress?.imported ?? 0),
		skipped: formatNumber(progress?.skipped ?? 0),
	};
	const live =
		running && progress
			? `<div class="import-progress">
          <div class="import-bar"><span style="width:${progress.phase === "connecting" ? 0 : percent}%"></span></div>
          <p>${progress.phase === "connecting" ? t("Connecting") : t("Folder {index} of {total}: <strong>{folder}</strong>", { index: progress.folderIndex, total: progress.folderCount, folder: escape(progress.folder) })}</p>
          ${progress.phase === "connecting" ? "" : `<p class="domain-help">${progress.flagsUpdated ? t("{done} of {total} new messages checked, {imported} copied, {skipped} skipped, {marks} marks updated", { ...importCounts, marks: formatNumber(progress.flagsUpdated) }) : t("{done} of {total} new messages checked, {imported} copied, {skipped} skipped", importCounts)}</p>`}
        </div>`
			: "";
	const last =
		!running && progress && progress.phase === "finished" && !progress.error
			? `<p class="domain-message">${progress.imported === 0 && progress.skipped === 0 && progress.flagsUpdated === 0 ? t("No new mail since the last run.") : [plural(progress.imported, "Last run copied {count} message.", "Last run copied {count} messages."), progress.skipped ? plural(progress.skipped, "{count} was skipped.", "{count} were skipped.") : "", progress.flagsUpdated ? plural(progress.flagsUpdated, "{count} mark was updated.", "{count} marks were updated.") : ""].filter(Boolean).join(" ")}</p>`
			: "";
	const error = !running && settings.lastError ? `<p class="auth-error domain-error">${escape(settings.lastError)}</p>` : "";
	const folders = (data?.folders ?? []).filter((folder) => folder.total > 0 || folder.imported > 0);
	const table =
		folders.length > 0
			? `<div class="domain-table-wrap"><table class="domain-table import-table"><thead><tr><th>${t("Folder there")}</th><th>${t("Folder here")}</th><th>${t("Copied")}</th><th>${t("Skipped")}</th><th>${t("In folder")}</th></tr></thead><tbody>${folders
					.map(
						(folder) =>
							`<tr><td>${escape(folder.source)}</td><td>${escape(folder.target)}</td><td>${folder.imported.toLocaleString(locale())}</td><td>${folder.skipped.toLocaleString(locale())}</td><td>${folder.total.toLocaleString(locale())}</td></tr>`,
					)
					.join("")}</tbody></table></div>`
			: "";

	return `
    <section class="domain-section import-section" id="import-section">
      ${heading}
      <div class="import-summary">
        <div><strong>${escape(settings.username)}</strong><span>${escape(settings.host)}:${settings.port} ${settings.security === "tls" ? "TLS" : "STARTTLS"}</span></div>
        <span class="two-factor-state ${running || settings.lastStatus === "done" ? "two-factor-on" : ""}">${status}</span>
      </div>
      ${live}
      ${running ? "" : `<p class="domain-help">${settings.lastFinishedAt ? t("Last finished {importTime}. Messages already copied are never copied twice, and mail you delete here does not come back.", { importTime: escape(displayDateTime(new Date(settings.lastFinishedAt))) }) : t("Messages already copied are never copied twice, and mail you delete here does not come back.")}${settings.keepSyncing ? ` ${t("New mail is copied every 10 minutes.")}` : ""}</p>`}
      ${last}${error}
      <div class="import-options">
        <label class="mail-rules-check" for="import-keep-saved"><input id="import-keep-saved" name="import-keep-saved" data-input="import-keep-saved" type="checkbox" ${settings.keepSyncing ? "checked" : ""} ${mailImport.busy ? "disabled" : ""}><span>${t("Keep copying new mail every 10 minutes")}</span></label>
        <label class="mail-rules-check" for="import-junk-saved"><input id="import-junk-saved" name="import-junk-saved" data-input="import-junk-saved" type="checkbox" ${settings.includeJunk ? "checked" : ""} ${mailImport.busy ? "disabled" : ""}><span>${t("Also copy Junk and Trash")}</span></label>
      </div>
      <div class="import-actions">
        ${running ? `<button type="button" class="secondary-button" data-action="import-stop" ${mailImport.busy ? "disabled" : ""}>${t("Stop")}</button>` : `<button type="button" class="primary-button" data-action="import-run" ${mailImport.busy ? "disabled" : ""}>${t("Copy new mail now")}</button>`}
        <button type="button" class="danger-text-button" data-action="import-forget" ${mailImport.busy ? "disabled" : ""}>${t("Forget this server")}</button>
      </div>
      ${table}
    </section>`;
}

function patchImportSection(): void {
	flushFeedback();
	const section = root.querySelector("#import-section");

	if (section) {
		section.outerHTML = importSection();
	}
}

function scheduleImportPoll(): void {
	if (mailImport.timer) {
		clearTimeout(mailImport.timer);
		mailImport.timer = null;
	}

	if (importRunning() && state.domainManagement.open) {
		mailImport.timer = setTimeout(() => void pollImport(), 2000);
	}
}

async function pollImport(): Promise<void> {
	mailImport.timer = null;

	if (!state.domainManagement.open || state.auth.stage !== "ready") {
		return;
	}

	try {
		const wasRunning = importRunning();
		mailImport.data = await importState(state.auth.serverUrl);
		mailImport.loaded = true;

		if (wasRunning && !importRunning()) {
			mailImport.refreshAfter = true;
		}
	} catch {
		return scheduleImportPoll();
	}

	patchImportSection();
	scheduleImportPoll();
}

async function loadImport(): Promise<void> {
	if (state.auth.stage !== "ready") {
		return;
	}

	if (!mailImport.username) {
		mailImport.username = state.auth.account?.email ?? "";
	}

	await pollImport();
}

async function importAction(task: () => Promise<ImportState>, after?: () => void): Promise<void> {
	mailImport.busy = true;
	mailImport.error = "";
	patchImportSection();

	try {
		mailImport.data = await task();
		after?.();
	} catch (error) {
		mailImport.error = error instanceof Error ? error.message : t("The import could not be changed");
	} finally {
		mailImport.busy = false;
	}

	patchImportSection();
	scheduleImportPoll();
}

function submitImport(): void {
	const port = Number(mailImport.port);
	void importAction(
		() =>
			startImport(
				state.auth.serverUrl,
				{ host: mailImport.host.trim(), port: Number.isInteger(port) ? port : 0, security: mailImport.security, username: mailImport.username.trim() },
				mailImport.password,
				mailImport.keepSyncing,
				mailImport.includeJunk,
			),
		() => {
			mailImport.password = "";
		},
	);
}

function mailRulesSection(): string {
	const current = rules.state;

	if (!current?.available) {
		return "";
	}

	const forwarding = current.forwarding;
	const zeroAccess =
		state.auth.account?.mode === "zero-access"
			? `<p class="domain-help mail-rules-warning">${t("These rules run on the server. Forwarded mail leaves the server before it is encrypted for your vault, and the auto-reply text is stored without vault encryption.")}</p>`
			: "";
	let forwardingBody: string;

	if (forwarding?.verified) {
		forwardingBody = `
      <div class="mail-rules-status"><p class="domain-help">${t("New mail is also sent to <strong>{target}</strong>. A copy stays here and junk is never forwarded.", { target: escape(forwarding.target) })}</p><button type="button" class="danger-text-button" data-action="forwarding-remove" ${rules.busy ? "disabled" : ""}>${t("Stop forwarding")}</button></div>`;
	} else if (forwarding) {
		forwardingBody = `
      <p class="domain-help">${t("A code was sent to <strong>{target}</strong>. Enter it here to start forwarding.", { target: escape(forwarding.target) })}</p>
      <form class="license-redeem-form security-form" data-form="forwarding-confirm">
        <label for="forwarding-code"><span>${t("Code from the email")}</span><input id="forwarding-code" name="forwarding-code" data-input="forwarding-code" type="text" inputmode="numeric" value="${escape(rules.code)}" autocomplete="one-time-code" spellcheck="false" required></label>
        <button class="primary-button" type="submit" ${rules.busy ? "disabled" : ""}>${t("Start forwarding")}</button>
        <button type="button" class="text-button" data-action="forwarding-remove" ${rules.busy ? "disabled" : ""}>${t("Cancel")}</button>
      </form>`;
	} else {
		forwardingBody = `
      <p class="domain-help">${t("Send a copy of every new message to another address. That address gets a code first, so mail never goes anywhere without its owner agreeing.")}</p>
      <form class="license-redeem-form security-form" data-form="forwarding-request">
        <label for="forwarding-target"><span>${t("Forward to")}</span><input id="forwarding-target" name="forwarding-target" data-input="forwarding-target" type="email" value="${escape(rules.target)}" placeholder="name@example.org" required></label>
        <button class="secondary-button" type="submit" ${rules.busy ? "disabled" : ""}>${t("Send code")}</button>
      </form>`;
	}

	const reply = rules.autoReply;
	return `
    <section class="domain-section mail-rules-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Mail rules")}</span><h3>${t("Forwarding and auto-reply")}</h3></div></div>
      ${zeroAccess}
      <h4 class="mail-rules-title">${t("Forwarding")}</h4>
      ${forwardingBody}
      <h4 class="mail-rules-title">${t("Auto-reply")} <span class="two-factor-state ${current.autoReply?.enabled ? "two-factor-on" : ""}">${current.autoReply?.enabled ? t("On") : t("Off")}</span></h4>
      <p class="domain-help">${t("Answers each sender once every four days. Mailing lists, newsletters and other automatic mail get no reply.")}</p>
      <form class="license-redeem-form security-form mail-rules-form" data-form="auto-reply">
        <label class="mail-rules-check" for="auto-reply-enabled"><input id="auto-reply-enabled" name="auto-reply-enabled" data-input="auto-reply-enabled" type="checkbox" ${reply.enabled ? "checked" : ""}><span>${t("Send auto-replies")}</span></label>
        <label for="auto-reply-subject"><span>${t("Subject")}</span><input id="auto-reply-subject" name="auto-reply-subject" data-input="auto-reply-subject" type="text" maxlength="200" value="${escape(reply.subject)}" placeholder="${t("Out of office")}"></label>
        <label class="mail-rules-wide" for="auto-reply-body"><span>${t("Message")}</span><textarea id="auto-reply-body" name="auto-reply-body" data-input="auto-reply-body" rows="4" maxlength="10000">${escape(reply.body)}</textarea></label>
        <label for="auto-reply-starts"><span>${t("First day")}</span><input id="auto-reply-starts" name="auto-reply-starts" data-input="auto-reply-starts" type="date" value="${escape(reply.startsOn)}"></label>
        <label for="auto-reply-ends"><span>${t("Last day")}</span><input id="auto-reply-ends" name="auto-reply-ends" data-input="auto-reply-ends" type="date" value="${escape(reply.endsOn)}"></label>
        <button class="secondary-button" type="submit" ${rules.busy ? "disabled" : ""}>${t("Save auto-reply")}</button>
      </form>
    </section>`;
}

function applyMailRules(next: MailRules): void {
	rules.state = next;
	const reply = next.autoReply;
	rules.autoReply = {
		enabled: reply?.enabled ?? false,
		subject: reply?.subject ?? "",
		body: reply?.body ?? "",
		startsOn: reply?.startsOn ?? "",
		endsOn: reply?.endsOn ?? "",
	};
}

function themeSwitch(): string {
	const current = themePreference();
	const choices: Array<[ThemePreference, string]> = [
		["system", t("System")],
		["light", t("Light")],
		["dark", t("Dark")],
	];
	return `<div class="theme-switch" role="radiogroup" aria-label="${t("Theme")}">${choices
		.map(
			([value, label]) =>
				`<button type="button" role="radio" aria-checked="${current === value}" data-action="set-theme" data-theme-choice="${value}">${label}</button>`,
		)
		.join("")}</div>`;
}

const pushState = fresh({ busy: false });

function notificationCheck(name: string, label: string, help: string, checked: boolean, disabled = false): string {
	return `<label class="mail-rules-check sender-icon-option" for="${name}"><input id="${name}" name="${name}" data-input="${name}" type="checkbox" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}><span><strong>${escape(label)}</strong><small>${escape(help)}</small></span></label>`;
}

function notificationsSection(): string {
	const support = pushSupport();

	if (localMode() && support !== "desktop") {
		return localNotificationsSection();
	}
	const heading = `<div class="domain-section-heading"><div><span class="eyebrow">${t("Notifications")}</span><h3>${t("New mail")}</h3></div></div>`;

	if (support === "desktop") {
		return `
    <section class="domain-section">
      ${heading}
      <p class="domain-help">${t("The desktop app shows a notification when new mail arrives in any of your mailboxes while the window is in the background or RabbitMail runs in the tray. Notifications stop when you quit the app.")}</p>
      <div class="sender-icon-options">${notificationCheck("notifications-desktop", t("Notify me about new mail"), t("The open mailbox updates the moment mail arrives. Other mailboxes are checked every minute."), desktopNotificationsEnabled())}</div>
    </section>`;
	}

	if (support === "unsupported") {
		const apple = /iPhone|iPad|iPod/u.test(navigator.userAgent) || (/Macintosh/u.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
		const homeScreen = window.matchMedia("(display-mode: standalone)").matches;
		const text = !apple
			? t("This browser cannot receive push notifications. Open RabbitMail over HTTPS in a current browser, or use the desktop or Android app.")
			: homeScreen
				? t("Notifications on iPhone and iPad need iOS 16.4 or later. Update the device and open RabbitMail from its Home Screen icon again.")
				: t(
						"On iPhone and iPad, notifications and the unread count on the app icon need RabbitMail on the Home Screen. In Safari choose Share, then Add to Home Screen, and open RabbitMail from the new icon.",
					);
		return `
    <section class="domain-section">
      ${heading}
      <p class="domain-help">${text}</p>
    </section>`;
	}

	const setting = pushSetting(sessionSlot());
	const standard = state.auth.account?.mode === "standard";
	const help =
		support === "android"
			? t("Notifications arrive through a UnifiedPush app such as ntfy, so they work without Google services. Install and set one up first.")
			: t(
					"Your browser's push service delivers a short encrypted notice when new mail arrives, even when RabbitMail is closed. The push service cannot read it.",
				);
	const previewHelp = standard
		? t("The notice is encrypted until it reaches this device, but the sender and subject then show on the screen.")
		: t("Zero-access mailboxes only say that new mail arrived, because the server cannot read your mail.");

	return `
    <section class="domain-section">
      ${heading}
      <p class="domain-help">${t("{help} This setting is for {email} on this device.", { help: escape(help), email: escape(state.auth.account?.email ?? t("this mailbox")) })}</p>
      <div class="sender-icon-options">
        ${notificationCheck("notifications-push", t("Notify me about new mail"), t("Junk and mail that your rules file in other folders do not notify."), setting !== null, pushState.busy)}
        ${notificationCheck("notifications-preview", t("Show sender and subject"), previewHelp, Boolean(setting?.preview && standard), pushState.busy || !setting || !standard)}
      </div>
      ${setting ? `<button type="button" class="secondary-button notification-test" data-action="push-test" ${pushState.busy ? "disabled" : ""}>${t("Send a test notification")}</button>` : ""}
    </section>`;
}

let connectedServerVersion: { serverUrl: string; version: string | null } | null = null;

function loadServerVersion(): void {
	const serverUrl = state.auth.serverUrl;

	if (serverless() || connectedServerVersion?.serverUrl === serverUrl) {
		return;
	}

	connectedServerVersion = { serverUrl, version: null };
	void serverVersion(serverUrl).then((version) => {
		if (connectedServerVersion?.serverUrl === serverUrl) {
			connectedServerVersion.version = version;
			render();
		}
	});
}

function aboutSection(): string {
	const platform = nativeAndroid ? t("Android app") : nativeApp ? t("Desktop app") : t("Web app");
	const server = connectedServerVersion?.serverUrl === state.auth.serverUrl ? connectedServerVersion.version : null;
	const rows = [
		`<tr><td><strong>${platform}</strong></td><td>${escape(clientPackage.version)}</td></tr>`,
		serverless()
			? ""
			: `<tr><td><strong>${t("Server")}</strong><small>${escape(state.auth.serverUrl)}</small></td><td>${server ? escape(server) : t("Unknown")}</td></tr>`,
	].join("");
	const differs = server !== null && server !== clientPackage.version;

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("About")}</span><h3>${t("RabbitMail {version}", { version: escape(clientPackage.version) })}</h3></div></div>
      <div class="domain-table-wrap"><table class="domain-table"><tbody>${rows}</tbody></table></div>
      ${differs ? `<p class="domain-help">${t("The app and the server run different versions. Update the older one to get every feature and fix.")}</p>` : ""}
    </section>`;
}

const CLOSE_TO_TRAY_KEY = "rabbitmail.closeToTray";
let desktopBackground: BackgroundSettings | null = null;

function closeToTrayPreference(): boolean {
	try {
		return localStorage.getItem(CLOSE_TO_TRAY_KEY) !== "off";
	} catch {
		return true;
	}
}

async function startDesktopBackground(): Promise<void> {
	if (pushSupport() !== "desktop") {
		return;
	}

	await setCloseToTray(closeToTrayPreference());
	desktopBackground = await backgroundSettings();
}

function backgroundSection(): string {
	if (!desktopBackground) {
		return "";
	}

	const tray = desktopBackground.tray;
	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Desktop app")}</span><h3>${t("Running in the background")}</h3></div></div>
      <p class="domain-help">${tray ? t("RabbitMail can keep running in the system tray, so new mail still shows a notification after you close the window. Quit it from the tray menu.") : t("No system tray was found, so closing the window quits RabbitMail and notifications stop.")}</p>
      <div class="sender-icon-options">
        ${tray ? notificationCheck("background-tray", t("Keep running when the window is closed"), t("Closing the window hides RabbitMail in the tray."), desktopBackground.closeToTray) : ""}
        ${notificationCheck("background-login", t("Start RabbitMail when you sign in to this computer"), tray ? t("It starts hidden in the tray.") : t("The window opens when you sign in."), desktopBackground.startAtLogin)}
      </div>
    </section>`;
}

async function changeBackground(name: "background-tray" | "background-login", enabled: boolean): Promise<void> {
	try {
		if (name === "background-tray") {
			localStorage.setItem(CLOSE_TO_TRAY_KEY, enabled ? "on" : "off");
			await setCloseToTray(enabled);
		} else {
			await setStartAtLogin(enabled);
		}
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The setting could not be changed."), "error");
	}

	desktopBackground = await backgroundSettings();
	render();
}

async function pushAction(work: () => Promise<void>, message: string): Promise<void> {
	if (pushState.busy) {
		return;
	}

	pushState.busy = true;
	render();

	try {
		await work();
		toast(message, "success");
	} catch (error) {
		toast(error instanceof Error ? error.message : t("Notifications could not be changed."), "error");
	} finally {
		pushState.busy = false;
		render();
	}
}

function changePushEnabled(enabled: boolean): void {
	const slot = sessionSlot();
	void pushAction(
		() => (enabled ? enablePush(state.auth.serverUrl, slot, false) : disablePush(state.auth.serverUrl, slot)),
		enabled ? t("Notifications are on for this device.") : t("Notifications are off for this device."),
	);
}

function openMailboxByEmail(email: string): void {
	const mailbox = savedMailboxes().find((item) => item.email.toLowerCase() === email.toLowerCase());

	if (mailbox && mailbox.slot !== sessionSlot()) {
		openMailbox(mailbox.slot);
	} else if (mailbox && state.auth.stage === "ready") {
		state.view = "mail";
		state.mobileView = "messages";
		render();
	}
}

async function openNotifiedMailbox(): Promise<void> {
	const email = await androidOpenedMailbox();

	if (email) {
		openMailboxByEmail(email);
	}
}

function privacySection(): string {
	const senders = trustedSenders(contentOwner());
	const list =
		senders.length === 0
			? `<p class="domain-help">${t("No trusted senders yet. Use Always load in a message to add one.")}</p>`
			: `<ul class="trusted-senders">${senders.map((address) => `<li><span>${escape(address)}</span><button type="button" class="text-button" data-action="distrust-sender" data-address="${escape(address)}">${t("Remove")}</button></li>`).join("")}</ul>`;
	return `
    <section class="domain-section privacy-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Privacy")}</span><h3>${t("Remote content")}</h3></div></div>
      <p class="domain-help">${t("Images and other content from the internet are blocked, because loading them tells the sender when and where you opened a message. Messages from trusted senders load it when they pass DMARC. The list is kept on this device.")}</p>
      ${list}
    </section>`;
}

function senderIconToggle(name: keyof SenderIconPreferences, label: string, help: string, disabled = false): string {
	const checked = senderIconPreferences()[name];
	return `<label class="mail-rules-check sender-icon-option" for="sender-icons-${name}"><input id="sender-icons-${name}" name="sender-icons-${name}" data-input="sender-icons-${name}" type="checkbox" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}><span><strong>${escape(label)}</strong><small>${escape(help)}</small></span></label>`;
}

function senderIconSection(): string {
	const choice = senderIconPreferences();
	const notice = senderIconsUnavailable() ? `<p class="domain-help">${t("This server has sender icons turned off.")}</p>` : "";
	return `
    <section class="domain-section sender-icon-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Privacy")}</span><h3>${t("Sender icons")}</h3></div></div>
      <p class="domain-help">${t("Icons are looked up by your RabbitMail server, so logo hosts and Gravatar never see your address, your network or when you read mail. They do learn which sender domains and addresses your server asks about.")}</p>
      ${notice}
      <div class="sender-icon-options">
        ${senderIconToggle("bimi", t("Brand logos (BIMI)"), t("Logos that sender domains publish in DNS. A check mark means a trusted authority certified the logo and the message passed DMARC."))}
        ${senderIconToggle("unverified", t("Show logos without full verification"), t("Show uncertified logos and certified logos on messages whose sender could not be verified. Both carry a warning."), !choice.bimi)}
        ${senderIconToggle("gravatar", t("Gravatar pictures"), t("When there is no brand logo, show the picture the sender registered at Gravatar."))}
      </div>
    </section>`;
}

function appearanceSection(): string {
	return `
    <section class="domain-section appearance-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Appearance")}</span><h3>${t("Theme")}</h3></div></div>
      <p class="domain-help">${t("System follows the light or dark setting of this device.")}</p>
      ${themeSwitch()}
    </section>`;
}

function languageSection(): string {
	const choice = languageChoice();
	const options = [
		option("system", t("Device setting ({language})", { language: languages[systemLanguage()] }), choice === "system"),
		...Object.entries(languages).map(([code, name]) => option(code, name, choice === code)),
	].join("");
	return `
    <section class="domain-section language-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Appearance")}</span><h3>${t("Language")}</h3></div></div>
      <p class="domain-help">${t("Choose the language of RabbitMail on this device. RabbitMail reloads to apply it.")}</p>
      <label class="domain-picker" for="app-language"><span>${t("Language")}</span><select id="app-language" data-input="app-language">${options}</select></label>
    </section>`;
}

async function changeLanguage(choice: string): Promise<void> {
	if (
		state.compose.open &&
		!state.compose.sent &&
		!(await confirmDialog({
			title: t("Change the language?"),
			message: t("RabbitMail reloads and the message you are writing closes."),
			confirm: t("Change language"),
		}))
	) {
		render();
		return;
	}

	chooseLanguage(choice);
	location.reload();
}

function dateTimeSection(): string {
	const today = new Date();
	const dateChoice = dateFormatPreference();
	const timeChoice = timeFormatPreference();
	return `
    <section class="domain-section date-time-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Appearance")}</span><h3>${t("Date and time")}</h3></div></div>
      <p class="domain-help">${t("Dates and times follow the language of the app and your region, or choose how they are displayed. The choices are kept on this device.")}</p>
      <div class="date-time-choices">
        <label class="domain-picker" for="date-format"><span>${t("Date format")}</span><select id="date-format" data-input="date-format">
          ${option("system", t("Device setting ({today})", { today: today.toLocaleDateString(locale()) }), dateChoice === "system")}
          ${option("yyyy-mm-dd", t("YYYY-MM-DD (2026-12-19)"), dateChoice === "yyyy-mm-dd")}
          ${option("dd/mm/yyyy", t("DD/MM/YYYY (19/12/2026)"), dateChoice === "dd/mm/yyyy")}
          ${option("mm/dd/yyyy", t("MM/DD/YYYY (12/19/2026)"), dateChoice === "mm/dd/yyyy")}
          ${option("dd.mm.yyyy", t("DD.MM.YYYY (19.12.2026)"), dateChoice === "dd.mm.yyyy")}
        </select></label>
        <label class="domain-picker" for="time-format"><span>${t("Time format")}</span><select id="time-format" data-input="time-format">
          ${option("system", t("Device setting ({today})", { today: today.toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" }) }), timeChoice === "system")}
          ${option("24-hour", t("24-hour (23:15)"), timeChoice === "24-hour")}
          ${option("12-hour", t("12-hour (11:15 PM)"), timeChoice === "12-hour")}
        </select></label>
      </div>
    </section>`;
}

function messageDisplaySection(): string {
	return `
    <section class="domain-section message-display-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Reading")}</span><h3>${t("Message text")}</h3></div></div>
      <p class="domain-help">${t("Choose how messages open on this device. You can change each message with the button below it.")}</p>
      <label class="mail-rules-check" for="message-wrap-default"><input id="message-wrap-default" name="message-wrap-default" data-input="message-wrap-default" type="checkbox" ${defaultMessageWrap() ? "checked" : ""}><span><strong>${t("Wrap text by default")}</strong><small>${t("Fit long lines to the message width instead of scrolling sideways.")}</small></span></label>
    </section>`;
}

function conversationSection(): string {
	return `
    <section class="domain-section conversation-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Reading")}</span><h3>${t("Conversations")}</h3></div></div>
      <p class="domain-help">${t("Group a message with its replies, including the ones you sent, and show them together in one place. The choice is kept on this device.")}</p>
      <label class="mail-rules-check" for="conversation-view"><input id="conversation-view" name="conversation-view" data-input="conversation-view" type="checkbox" ${conversationViewEnabled() ? "checked" : ""}><span><strong>${t("Conversation view")}</strong><small>${t("Turn this off to list every message on its own.")}</small></span></label>
    </section>`;
}

function sendDelaySection(): string {
	const selected = sendDelaySeconds();
	const options = SEND_DELAY_CHOICES.map(
		(seconds) =>
			`<option value="${seconds}" ${seconds === selected ? "selected" : ""}>${seconds === 0 ? t("Off, send right away") : plural(seconds, "{count} second", "{count} seconds")}</option>`,
	).join("");
	return `
    <section class="domain-section send-delay-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Compose")}</span><h3>${t("Undo send")}</h3></div></div>
      <p class="domain-help">${t("After you press Send, RabbitMail waits this long before the message leaves, so you can still take it back. The choice is kept on this device.")}</p>
      <label class="domain-picker send-delay-field" for="send-delay"><span>${t("Wait before sending")}</span><select id="send-delay" name="send-delay" data-input="send-delay">${options}</select></label>
    </section>`;
}

function signatureSection(): string {
	return `
    <section class="domain-section signature-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Compose")}</span><h3>${t("Signature")}</h3></div></div>
      <p class="domain-help">${t("Added below new messages, replies and forwards. Paste a formatted signature or choose HTML to paste its source. Leave it empty for no signature.")}${localMode() ? ` ${t("It is kept on this device.")}` : ""}</p>
      <div class="signature-editor">
		<div class="editor-mode-switch" role="group" aria-label="${t("Signature editor mode")}"><button type="button" class="${signature.htmlMode ? "" : "active"}" data-action="signature-editor-mode" data-mode="visual" aria-pressed="${!signature.htmlMode}">${t("Visual")}</button><button type="button" class="${signature.htmlMode ? "active" : ""}" data-action="signature-editor-mode" data-mode="html" aria-pressed="${signature.htmlMode}">HTML</button></div>
		${signature.htmlMode ? `<textarea class="signature-html-source" data-input="signature-html-source" aria-label="${t("Signature HTML source")}" spellcheck="false" placeholder="${t("Paste signature HTML here")}">${escape(signature.draft)}</textarea>` : isHtmlDocument(signature.draft) ? `<div class="html-template-note">${t("Complete HTML signature preview. Edit its source in the HTML tab.")}</div><iframe class="signature-html-preview" title="${t("Signature HTML preview")}" sandbox="" referrerpolicy="no-referrer" srcdoc="${escape(sanitizeEmailDocument(signature.draft))}"></iframe>` : `${editorToolbar("signature")}<div class="rich-editor signature-body" contenteditable="true" role="textbox" aria-multiline="true" aria-label="${t("Signature")}" data-editor="signature" data-placeholder="${t("Your name, role or phone number")}">${sanitizeComposeHtml(signature.draft)}</div>`}
      </div>
      <div class="signature-actions"><button type="button" class="secondary-button" data-action="save-signature" ${signature.busy ? "disabled" : ""}>${t("Save signature")}</button></div>
    </section>`;
}

const MAX_LOCAL_SIGNATURE = 256_000;

function localSignatureKey(id = local.mailbox?.account.id): string | null {
	return id ? `rabbitmail.signature.local:${id}` : null;
}

async function loadSignature(): Promise<void> {
	if (signature.loaded) {
		return;
	}

	if (localMode()) {
		const key = localSignatureKey();

		if (key) {
			signature.saved = localStorage.getItem(key) ?? "";
			signature.draft = signature.saved;
			signature.loaded = true;
		}

		return;
	}

	try {
		signature.saved = await getSignature(state.auth.serverUrl);
		signature.draft = signature.saved;
		signature.loaded = true;
	} catch {
		return;
	}
}

async function saveSignature(): Promise<void> {
	signature.busy = true;
	signature.message = "";
	signature.error = "";
	render();

	try {
		const clean = cleanEditorHtml(signature.draft);
		const value = htmlToText(clean).trim() ? clean : "";

		if (localMode()) {
			const key = localSignatureKey();

			if (!key) {
				throw new Error(t("The account is not open"));
			}

			if (value.length > MAX_LOCAL_SIGNATURE) {
				throw new Error(t("The signature is too large"));
			}

			if (value) {
				localStorage.setItem(key, value);
			} else {
				localStorage.removeItem(key);
			}

			signature.saved = value;
		} else {
			signature.saved = await putSignature(state.auth.serverUrl, value);
		}

		signature.draft = signature.saved;
		signature.message = t("Signature saved");
	} catch (error) {
		signature.error = error instanceof Error ? error.message : t("The signature could not be saved");
	} finally {
		signature.busy = false;
		render();
	}
}

async function loadMailRules(): Promise<void> {
	if (serverless()) {
		return;
	}

	try {
		applyMailRules(await fetchMailRules(state.auth.serverUrl));
	} catch (error) {
		rules.error = error instanceof Error ? error.message : t("Mail rules could not be loaded");
	}

	render();
}

async function changeMailRules(change: () => Promise<MailRules>, message: string, confirmation?: DialogOptions): Promise<void> {
	if (confirmation && !(await confirmDialog(confirmation))) {
		return;
	}

	rules.message = "";
	rules.error = "";
	rules.busy = true;
	render();

	try {
		applyMailRules(await change());
		rules.message = message;
		rules.target = "";
		rules.code = "";
	} catch (error) {
		rules.error = error instanceof Error ? error.message : t("The change could not be saved");
	} finally {
		rules.busy = false;
		render();
	}
}

const signIns = { history: null as SignInHistory | null, error: "" };

async function loadSignIns(): Promise<void> {
	if (serverless()) {
		return;
	}

	try {
		signIns.history = await signInHistory(state.auth.serverUrl);
		signIns.error = "";
	} catch (error) {
		signIns.error = error instanceof Error ? error.message : t("Recent sign-ins could not be loaded");
	}

	render();
}

const SIGN_IN_PROTOCOLS: Record<SignInProtocol, string> = {
	web: t("Browser"),
	imap: "IMAP",
	smtp: "SMTP",
	caldav: t("Calendar"),
	carddav: t("Contacts"),
	jmap: "JMAP",
};

function signInSection(): string {
	const history = signIns.history;

	if (!history) {
		return signIns.error
			? `<section class="domain-section"><div class="domain-section-heading"><div><span class="eyebrow">${t("Security")}</span><h3>${t("Recent sign-ins")}</h3></div></div><p class="domain-help">${escape(signIns.error)}</p></section>`
			: "";
	}

	const devices = history.devices
		.map((device) => {
			const kind =
				device.kind === "web"
					? t("Browser or app")
					: t("App password, {protocols}", { protocols: device.protocols.map((protocol) => SIGN_IN_PROTOCOLS[protocol]).join(", ") });
			const date = displayDateTime(new Date(device.lastAt));
			const used =
				device.kind === "web"
					? device.address
						? t("Last signed in {date} from {address}", { date, address: device.address })
						: t("Last signed in {date}", { date })
					: device.address
						? t("Last used {date} from {address}", { date, address: device.address })
						: t("Last used {date}", { date });
			return `<li><span><strong>${escape(device.label)}${device.current ? ` <span class="two-factor-state two-factor-on">${t("This device")}</span>` : ""}</strong><small>${escape(kind)}</small><small>${escape(used)}</small></span></li>`;
		})
		.join("");
	const failures = history.failures;
	const failed =
		failures.attempts > 0
			? `<p class="domain-help">${plural(failures.attempts, "{count} failed sign-in attempt in the last {days} days", "{count} failed sign-in attempts in the last {days} days", { days: history.retentionDays })}.${failures.lastAt ? ` ${failures.address ? t("The latest was {date} from {address}.", { date: escape(displayDateTime(new Date(failures.lastAt))), address: escape(failures.address) }) : t("The latest was {date}.", { date: escape(displayDateTime(new Date(failures.lastAt))) })}` : ""} ${t("Bots try common passwords on every mail server all day, so this is normal and RabbitMail does not email you about it.")} ${twoFactor.status?.enabled ? t("Two-factor sign-in keeps them out even if they guess the password.") : t("Two-factor sign-in keeps them out even if they guess the password, so turn it on above.")}</p>`
			: `<p class="domain-help">${t("No failed sign-ins in the last {retentionDays} days.", { retentionDays: history.retentionDays })}</p>`;
	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Security")}</span><h3>${t("Recent sign-ins")}</h3></div></div>
      <p class="domain-help">${t("Browsers and apps that signed in with your password, and app passwords that mail apps use. You get an email when a new browser signs in. The server forgets this after {retentionDays} days. If you do not recognise something, change your password above. That signs out every other browser. Remove app passwords you do not use under Import and apps.", { retentionDays: history.retentionDays })}</p>
      ${devices ? `<ul class="passkey-list sign-in-list">${devices}</ul>` : ""}
      ${failed}
    </section>`;
}

async function loadTwoFactor(): Promise<void> {
	if (serverless()) {
		return;
	}

	try {
		twoFactor.status = await twoFactorStatus(state.auth.serverUrl);
	} catch (error) {
		twoFactor.error = error instanceof Error ? error.message : t("Two-factor status could not be loaded");
	}

	render();
}

async function submitTwoFactor(form: string, disable = false): Promise<void> {
	twoFactor.message = "";
	twoFactor.error = "";
	twoFactor.busy = true;
	render();

	try {
		if (form === "two-factor-setup") {
			twoFactor.enrollment = await beginTwoFactor(state.auth.serverUrl, twoFactor.password);
		} else if (form === "two-factor-confirm") {
			twoFactor.recoveryCodes = await confirmTwoFactor(state.auth.serverUrl, twoFactor.code);
			twoFactor.status = { enabled: true, recoveryCodesLeft: twoFactor.recoveryCodes.length };
			twoFactor.enrollment = null;
		} else if (disable) {
			if (
				!(await confirmDialog({
					title: t("Turn off two-factor sign-in?"),
					message: t("Only your password will protect this account."),
					confirm: t("Turn off"),
					danger: true,
				}))
			) {
				return;
			}

			twoFactor.status = await disableTwoFactor(state.auth.serverUrl, twoFactor.password, twoFactor.code);
			twoFactor.message = t("Two-factor sign-in is off");
		} else {
			twoFactor.recoveryCodes = await regenerateRecoveryCodes(state.auth.serverUrl, twoFactor.password, twoFactor.code);
			twoFactor.status = { enabled: true, recoveryCodesLeft: twoFactor.recoveryCodes.length };
		}

		twoFactor.password = "";
		twoFactor.code = "";
	} catch (error) {
		twoFactor.error = error instanceof Error ? error.message : t("The change could not be saved");
	} finally {
		twoFactor.busy = false;
		render();
	}
}

function resetSecurity(): void {
	security.currentPassword = "";
	security.newPassword = "";
	security.confirmPassword = "";
	security.currentMaster = "";
	security.newMaster = "";
	security.confirmMaster = "";
	security.recoveryCode = "";
	security.busy = false;
}

async function submitAccountProfile(): Promise<void> {
	if (accountProfile.busy || state.auth.stage !== "ready") return;
	accountProfile.busy = true;
	accountProfile.error = "";
	accountProfile.message = "";
	render();

	try {
		const account = await updateAccountDisplayName(state.auth.serverUrl, accountProfile.draft);
		state.auth.account = account;
		accountProfile.draft = account.displayName ?? "";
		accountProfile.message = t("Display name saved");
	} catch (error) {
		accountProfile.error = error instanceof Error ? error.message : t("The display name could not be saved");
	} finally {
		accountProfile.busy = false;
		render();
	}
}

async function submitPasswordChange(): Promise<void> {
	security.message = "";
	security.error = "";

	if (security.newPassword !== security.confirmPassword) {
		security.error = t("The new passwords do not match");
		render();
		return;
	}

	security.busy = true;
	render();

	try {
		await changePassword(state.auth.serverUrl, security.currentPassword, security.newPassword);
		resetSecurity();
		security.message = t("The account password was changed");
	} catch (error) {
		security.error = error instanceof Error ? error.message : t("The password could not be changed");
	} finally {
		security.busy = false;
		render();
	}
}

async function submitMasterPasswordChange(): Promise<void> {
	const account = state.auth.account;
	security.message = "";
	security.error = "";

	if (!account) {
		return;
	}

	if (security.newMaster !== security.confirmMaster) {
		security.error = t("The new master passwords do not match");
		render();
		return;
	}

	if (security.newMaster.length < 10) {
		security.error = t("The master password must be at least 10 characters");
		render();
		return;
	}

	security.busy = true;
	render();

	try {
		const registration = await changeMasterPassword(account.vaultRegistration, security.currentMaster, security.newMaster);
		state.auth.account = await updateVaultRegistration(state.auth.serverUrl, registration);
		resetSecurity();
		security.message = t("The master password was changed");
	} catch (error) {
		security.error = error instanceof Error && error.name !== "VaultAuthenticationError" ? error.message : t("The current master password is incorrect");
	} finally {
		security.busy = false;
		render();
	}
}

async function submitRecovery(): Promise<void> {
	const account = state.auth.account;

	if (!account) {
		state.auth.stage = "login";
		render();
		return;
	}

	if (security.newMaster !== security.confirmMaster) {
		state.auth.error = t("The new master passwords do not match");
		render();
		return;
	}

	if (security.newMaster.length < 10) {
		state.auth.error = t("The master password must be at least 10 characters");
		render();
		return;
	}

	state.auth.busy = true;
	state.auth.error = "";
	render();

	try {
		const registration = await recoverVault(account.vaultRegistration, security.recoveryCode.trim(), security.newMaster);
		const updated = await updateVaultRegistration(state.auth.serverUrl, registration);
		unlockedVault = await unlockVault(updated.vaultRegistration, security.newMaster);
		state.auth.account = updated;
		resetSecurity();
		state.messages = [];
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	} catch (error) {
		state.auth.error =
			error instanceof Error && error.name !== "VaultAuthenticationError" ? error.message : t("The recovery code is not valid for this mailbox");
	} finally {
		state.auth.busy = false;
		render();
	}
}

const pgp = fresh({
	busy: false,
	message: "",
	error: "",
	address: "",
	profile: "curve25519" as "curve25519" | "post-quantum",
	importText: "",
	importPassphrase: "",
	contactText: "",
	exportFor: "",
	exportPassphrase: "",
	moving: false,
	movePassphrase: "",
	passphrase: "",
	passphraseRepeat: "",
	remember: false,
	published: [] as PublishedKey[],
});

function groupedFingerprint(value: string): string {
	return (value.match(/.{1,4}/gu) ?? []).join(" ");
}

function keyDate(value: string | null): string {
	return value ? displayDate(new Date(value), {}) : t("Never");
}

function openPgpSection(): string {
	const addresses = [...new Set(sendingAccounts().map((account) => account.address.toLowerCase()))];
	const chosen = addresses.includes(pgp.address) ? pgp.address : (addresses[0] ?? "");
	const disabled = pgp.busy || !keyring.loaded ? "disabled" : "";
	const onDevice = localMode();
	const locked = keyring.protection === "locked";
	const sealing = keyring.passphraseRequired && keyring.protection === "none";
	const changing = disabled || locked || sealing ? "disabled" : "";
	const published = new Map(pgp.published.map((entry) => [entry.fingerprint, entry]));
	const absent = missingKeys();
	const keyRow = (summary: ListedKey["summary"], held: boolean) => {
		const live = published.has(summary.fingerprint);
		const status = summary.revoked
			? t("Revoked")
			: summary.expired
				? t("Expired")
				: live
					? t("Published")
					: onDevice || keyring.deviceOnly
						? t("On this device")
						: t("Private");
		const attached = pgp.published.some((entry) => entry.fingerprint === summary.fingerprint && entry.autocrypt);
		const delivery = live ? `<small>${attached ? t("Sent with your mail") : t("Too large to send with your mail")}</small>` : "";
		const state = held
			? `<span class="status-pill status-${live ? "enabled" : "disabled"}">${status}</span>${delivery}${keyring.unbacked.includes(summary.fingerprint) ? `<small>${t("Not backed up yet")}</small>` : ""}`
			: `<span class="status-pill status-disabled">${t("Not on this device")}</span>${live ? `<small>${t("Published")}</small>` : ""}`;
		return `
    <tr>
      <td><strong>${escape(summary.emails.join(", ") || summary.userIds.join(", "))}</strong><small><code>${escape(groupedFingerprint(summary.fingerprint))}</code></small></td>
      <td>${escape(summary.algorithm)}${summary.postQuantum ? `<small>${t("Post quantum")}</small>` : ""}<small>${t("Created {created}, expires {expires}", { created: escape(keyDate(summary.created)), expires: escape(keyDate(summary.expires)) })}</small></td>
      <td>${state}</td>
      <td class="pgp-actions">
        <button type="button" class="table-action" data-action="pgp-download-public" data-fingerprint="${escape(summary.fingerprint)}">${t("Public key")}</button>
        ${onDevice ? "" : `<button type="button" class="table-action" data-action="${live ? "pgp-unpublish" : "pgp-publish"}" data-fingerprint="${escape(summary.fingerprint)}" ${disabled}>${live ? t("Unpublish") : t("Publish")}</button>`}
        ${held ? `<button type="button" class="table-action" data-action="pgp-export-private" data-fingerprint="${escape(summary.fingerprint)}" ${disabled}>${t("Back up")}</button>` : ""}
        <button type="button" class="table-action danger" data-action="pgp-remove-own" data-fingerprint="${escape(summary.fingerprint)}" ${held ? changing : disabled}>${t("Remove")}</button>
      </td>
    </tr>`;
	};
	const ownRows = [...keyring.own.map(({ summary }) => keyRow(summary, true)), ...absent.map(({ summary }) => keyRow(summary, false))].join("");
	const absentNotice =
		absent.length > 0
			? `<div class="pgp-unlock-notice"><p>${t("The private key for {addresses} is not on this device. Import it from your backup below to read and write encrypted mail here.", { addresses: escape([...new Set(absent.flatMap(({ summary }) => (summary.emails.length > 0 ? summary.emails : summary.userIds)))].join(", ")) })}</p></div>`
			: "";
	const contactRows = keyring.contacts
		.map(
			({ email, summary, source }) => `
    <tr>
      <td><strong>${escape(email)}</strong><small><code>${escape(groupedFingerprint(summary.fingerprint))}</code></small></td>
      <td>${escape(summary.algorithm)}<small>${source === "imported" ? t("Added by you") : source === "server" ? t("Found on this server") : t("Found through Web Key Directory")}</small></td>
      <td><span class="status-pill status-${summary.revoked || summary.expired || !summary.canEncrypt ? "disabled" : "enabled"}">${summary.revoked ? t("Revoked") : summary.expired ? t("Expired") : summary.canEncrypt ? t("Usable") : t("Cannot encrypt")}</span></td>
      <td class="pgp-actions">
        <button type="button" class="table-action" data-action="pgp-download-contact" data-email="${escape(email)}" data-fingerprint="${escape(summary.fingerprint)}">${t("Download")}</button>
        <button type="button" class="table-action danger" data-action="pgp-remove-contact" data-email="${escape(email)}" data-fingerprint="${escape(summary.fingerprint)}" ${disabled}>${t("Remove")}</button>
      </td>
    </tr>`,
		)
		.join("");
	const exporting = pgp.exportFor
		? `<form class="license-redeem-form security-form pgp-form" data-form="pgp-export">
        <label for="pgp-export-passphrase"><span>${t("Passphrase for the backup of {slice}", { slice: escape(groupedFingerprint(pgp.exportFor).slice(-19)) })}</span><input id="pgp-export-passphrase" name="pgp-export-passphrase" data-input="pgp-export-passphrase" type="password" value="${escape(pgp.exportPassphrase)}" autocomplete="new-password" minlength="8" required></label>
        <button class="primary-button" type="submit" ${disabled}>${t("Download backup")}</button>
        <button class="secondary-button" type="button" data-action="pgp-export-cancel">${t("Cancel")}</button>
      </form>`
		: "";

	return `
    ${locked || sealing ? pgpPassphraseSection() : ""}
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">OpenPGP</span><h3>${t("Your encryption keys")}</h3></div></div>
      <p class="domain-help">${
				onDevice
					? t(
							"Use OpenPGP to write encrypted and signed mail to people on any provider. Your private keys stay on this device, encrypted with a key from its secure storage, and are never sent to your mail server. Mail you send carries your public key in an Autocrypt header, so people can reply encrypted without looking it up. Post quantum keys are too large for that header. Keep a backup of each private key, because removing this account from the device deletes them.",
						)
					: `${t("Use OpenPGP to write encrypted and signed mail to people on any provider.")} ${keyring.deviceOnly ? t("Your private keys are kept only on your own devices, and the server holds the public keys alone.") : t("Your private keys are kept inside your encrypted vault.")} ${t("Publishing a key lets other mail apps find it through Web Key Directory, and mail you send from RabbitMail carries it in an Autocrypt header, so people can reply encrypted without looking it up. Post quantum keys are too large for that header.")}`
			}</p>
      ${keyring.error ? `<p class="auth-error domain-error">${escape(keyring.error)}</p>` : ""}
      ${!keyring.loaded && !keyring.error ? `<div class="domain-loading"><span class="auth-spinner"></span><p>${t("Loading your keys")}</p></div>` : ""}
      ${absentNotice}
      ${ownRows ? `<div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Key")}</th><th>${t("Type")}</th><th>${t("Status")}</th><th></th></tr></thead><tbody>${ownRows}</tbody></table></div>` : keyring.loaded ? `<p class="domain-help">${locked ? t("Your keys are locked. Unlock them above to see and use them.") : t("You have no OpenPGP key yet.")}</p>` : ""}
      ${exporting}
      ${sealing ? `<p class="domain-help">${keyring.deviceCapable ? t("Choose a passphrase above before you create or import a key, or keep your private keys only on this device below.") : t("Choose a passphrase above before you create or import a key.")}</p>` : ""}
      <form class="license-redeem-form security-form pgp-form" data-form="pgp-create">
        <label for="pgp-address"><span>${t("Address")}</span><select id="pgp-address" name="pgp-address" data-input="pgp-address" ${addresses.length === 0 ? "disabled" : ""}>${addresses.map((address) => option(address, address, address === chosen)).join("")}</select></label>
        <label for="pgp-profile"><span>${t("Key type")}</span><select id="pgp-profile" name="pgp-profile" data-input="pgp-profile">${option("curve25519", t("Curve25519, works with every OpenPGP app"), pgp.profile === "curve25519")}${option("post-quantum", t("Post quantum, ML-KEM-1024 with X448"), pgp.profile === "post-quantum")}</select></label>
        <button class="primary-button" type="submit" ${changing || (addresses.length === 0 ? "disabled" : "")}>${t("Create key")}</button>
      </form>
      <p class="domain-help">${t("Post quantum keys protect against future quantum computers, but only recent apps such as GnuPG 2.5 and Sequoia can read them. A post quantum key also needs a Curve25519 key next to it if you write to people with older apps.")}</p>
      <form class="license-redeem-form security-form import-form pgp-form" data-form="pgp-import">
        <label for="pgp-import-text" class="pgp-key-text"><span>${t("Import a private key")}</span><textarea id="pgp-import-text" name="pgp-import-text" data-input="pgp-import-text" rows="4" placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----" spellcheck="false">${escape(pgp.importText)}</textarea></label>
        <label for="pgp-import-file" class="secondary-button pgp-file">${t("Choose file")}<input id="pgp-import-file" type="file" accept=".asc,.gpg,.pgp,.key,text/plain,application/pgp-keys" hidden data-change="pgp-import-file"></label>
        <label for="pgp-import-passphrase"><span>${t("Its passphrase")}</span><input id="pgp-import-passphrase" name="pgp-import-passphrase" data-input="pgp-import-passphrase" type="password" value="${escape(pgp.importPassphrase)}" autocomplete="off"></label>
        <button class="secondary-button" type="submit" ${changing}>${t("Import")}</button>
      </form>
      ${keyring.own.length > 0 || signsByDefault() ? signDefaultSetting() : ""}
    </section>
    ${locked || sealing ? "" : pgpPassphraseSection()}
    ${pgpStorageSection()}
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">OpenPGP</span><h3>${t("Contact keys")}</h3></div></div>
      <p class="domain-help">${onDevice ? t("Keys of people you write to. RabbitMail looks them up through Web Key Directory when you turn on encryption and keeps what it finds here. Add the key yourself when the address has none published.") : t("Keys of people you write to. RabbitMail looks them up on this server and through Web Key Directory when you turn on encryption, and keeps what it finds here.")}</p>
      ${contactRows ? `<div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Address")}</th><th>${t("Type")}</th><th>${t("Status")}</th><th></th></tr></thead><tbody>${contactRows}</tbody></table></div>` : ""}
      <form class="license-redeem-form security-form import-form pgp-form" data-form="pgp-contact">
        <label for="pgp-contact-text" class="pgp-key-text"><span>${t("Add a public key")}</span><textarea id="pgp-contact-text" name="pgp-contact-text" data-input="pgp-contact-text" rows="4" placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----" spellcheck="false">${escape(pgp.contactText)}</textarea></label>
        <label for="pgp-contact-file" class="secondary-button pgp-file">${t("Choose file")}<input id="pgp-contact-file" type="file" accept=".asc,.gpg,.pgp,.key,text/plain,application/pgp-keys" hidden data-change="pgp-contact-file"></label>
        <button class="secondary-button" type="submit" ${disabled}>${t("Add key")}</button>
      </form>
    </section>`;
}

const smimeForm = fresh({
	file: null as Uint8Array | null,
	fileName: "",
	password: "",
	contactText: "",
	exportFor: "",
	exportPassword: "",
});

type SignMethod = "openpgp" | "smime";

function signPreferenceKey(): string {
	return `rabbitmail.sign.${state.auth.account?.id ?? local.mailbox?.account.id ?? ""}`;
}

function signsByDefault(): boolean {
	return localStorage.getItem(signPreferenceKey()) !== null;
}

function prefersSmime(): boolean {
	return localStorage.getItem(signPreferenceKey()) === "smime";
}

function signMethods(address: string): SignMethod[] {
	const methods: SignMethod[] = [...(canSignWithKey(address) ? ["openpgp" as const] : []), ...(canSignAs(address) ? ["smime" as const] : [])];
	return prefersSmime() ? methods.reverse() : methods;
}

function composeSignMethod(address: string): SignMethod | null {
	const choice = state.compose.sign;

	if (choice === "off") {
		return null;
	}

	if (choice !== "default") {
		return choice;
	}

	return signsByDefault() ? (signMethods(address)[0] ?? null) : null;
}

const SIGN_NAMES: Record<SignMethod, string> = { openpgp: t("OpenPGP key"), smime: t("S/MIME certificate") };

function signToggle(address: string, disabled: boolean): string {
	const methods = signMethods(address);
	const active = composeSignMethod(address);

	const sealed = methods.length === 0 && keyring.protection === "locked";

	if (state.compose.encrypt || state.compose.protect || (methods.length === 0 && !active && !sealed)) {
		return "";
	}

	const both = methods.length > 1;
	const title = active
		? both
			? t("Signed with your {method}. Click to change", { method: SIGN_NAMES[active] })
			: t("Signed with your {method}", { method: SIGN_NAMES[active] })
		: sealed
			? t("Unlock your keys to sign this message")
			: methods.length > 1
				? t("Sign with your OpenPGP key or S/MIME certificate")
				: t("Sign with your {method}", { method: SIGN_NAMES[methods[0]!] });
	const label = !active ? t("Sign") : both ? t("Signed with {scheme}", { scheme: active === "openpgp" ? "OpenPGP" : "S/MIME" }) : t("Signed");
	return `<button type="button" class="encryption-toggle sign-toggle${active ? " active" : ""}" data-action="toggle-sign" aria-pressed="${active !== null}" title="${title}" ${disabled ? "disabled" : ""}>${icon("badge", 16)}${label}</button>`;
}

function signDefaultSetting(): string {
	const both = keyring.own.length > 0 && ownCertificateViews().length > 0;
	const choice = both
		? `<label class="sign-default-method" for="sign-default-method"><span>${t("When an address has both, sign with")}</span><select id="sign-default-method" data-change="sign-default-method">${option("openpgp", "OpenPGP", !prefersSmime())}${option("smime", "S/MIME", prefersSmime())}</select></label>`
		: "";
	return `<label class="sign-default"><input type="checkbox" data-change="sign-default" ${signsByDefault() ? "checked" : ""}><span>${t("Sign every message I send without encryption from an address that has a key or certificate")}</span></label>${signsByDefault() ? choice : ""}`;
}

async function loadSmime(): Promise<void> {
	if ((await ensureKeyring()) && (await syncSmime())) {
		render();
	}
}

function smimeSection(): string {
	const disabled = pgp.busy || !keyring.loaded ? "disabled" : "";
	const locked = keyring.protection === "locked";
	const sealing = keyring.passphraseRequired && keyring.protection === "none";
	const changing = disabled || locked || sealing ? "disabled" : "";
	const own = ownCertificateViews();
	const contacts = contactCertificateViews();
	const fingerprint = (value: string) => `<small><code>${escape(groupedFingerprint(value))}</code></small>`;
	const valid = (item: CertificateFacts) =>
		`<small>${t("Valid {from} to {until}", { from: escape(keyDate(item.notBefore)), until: escape(keyDate(item.notAfter)) })}</small>`;
	const ownRows = own
		.map(
			(item) => `
    <tr>
      <td><strong>${escape(item.emails.join(", "))}</strong><small>${escape(item.name)}</small>${fingerprint(item.fingerprint)}</td>
      <td>${escape(item.issuer)}<small>${escape(item.key)}</small>${valid(item)}</td>
      <td><span class="status-pill status-${item.usable ? "enabled" : "disabled"}">${item.status}</span>${item.issuerTrusted ? "" : `<small>${t("The issuer is not on the trusted list")}</small>`}${item.canSign ? "" : `<small>${t("Cannot sign")}</small>`}${item.canEncrypt ? "" : `<small>${t("Cannot encrypt")}</small>`}</td>
      <td class="pgp-actions">
        <button type="button" class="table-action" data-action="smime-download-own" data-fingerprint="${escape(item.fingerprint)}">${t("Certificate")}</button>
        <button type="button" class="table-action" data-action="smime-export" data-fingerprint="${escape(item.fingerprint)}" ${disabled}>${t("Back up")}</button>
        <button type="button" class="table-action danger" data-action="smime-remove-own" data-fingerprint="${escape(item.fingerprint)}" ${changing}>${t("Remove")}</button>
      </td>
    </tr>`,
		)
		.join("");
	const contactRows = contacts
		.map(
			(item) => `
    <tr>
      <td><strong>${escape(item.email)}</strong><small>${escape(item.name)}</small>${fingerprint(item.fingerprint)}</td>
      <td>${escape(item.issuer)}<small>${item.source === "imported" ? t("Added by you") : t("From a signed message")}</small>${valid(item)}</td>
      <td><span class="status-pill status-${item.usable ? "enabled" : "disabled"}">${item.status}</span>${item.note ? `<small>${escape(item.note)}</small>` : ""}</td>
      <td class="pgp-actions">
        ${item.pinned ? `<button type="button" class="table-action" data-action="smime-distrust" data-fingerprint="${escape(item.fingerprint)}" ${disabled}>${t("Stop trusting")}</button>` : item.status === t("Issuer not trusted") ? `<button type="button" class="table-action" data-action="smime-trust" data-fingerprint="${escape(item.fingerprint)}" ${disabled}>${t("Trust")}</button>` : ""}
        <button type="button" class="table-action" data-action="smime-download-contact" data-email="${escape(item.email)}" data-fingerprint="${escape(item.fingerprint)}">${t("Download")}</button>
        <button type="button" class="table-action danger" data-action="smime-remove-contact" data-email="${escape(item.email)}" data-fingerprint="${escape(item.fingerprint)}" ${disabled}>${t("Remove")}</button>
      </td>
    </tr>`,
		)
		.join("");
	const exporting = smimeForm.exportFor
		? `<form class="license-redeem-form security-form pgp-form" data-form="smime-export">
        <label for="smime-export-password"><span>${t("Password for the backup file")}</span><input id="smime-export-password" name="smime-export-password" data-input="smime-export-password" type="password" value="${escape(smimeForm.exportPassword)}" autocomplete="new-password" minlength="8" required></label>
        <button class="primary-button" type="submit" ${disabled}>${t("Download backup")}</button>
        <button class="secondary-button" type="button" data-action="smime-export-cancel">${t("Cancel")}</button>
      </form>`
		: "";
	const kept = localMode()
		? t("The private key stays on this device, encrypted with a key from its secure storage, and is never sent to your mail server.")
		: keyring.deviceOnly
			? t("The private key is kept only on this device, the same as your OpenPGP keys, so import the file on every device you use.")
			: state.auth.account?.mode === "standard"
				? t("The private key is stored with your OpenPGP keys, sealed with the passphrase you chose for them, so the server cannot read it.")
				: t("The private key is kept inside your encrypted vault.");

	return `
    ${locked ? `<div class="pgp-unlock-notice"><p>${t("Your keys are locked. Unlock them to see and use your certificates")}</p><button type="button" data-action="pgp-unlock">${t("Unlock")}</button></div>` : ""}
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">S/MIME</span><h3>${t("Your certificates")}</h3></div></div>
      <p class="domain-help">${t("Use S/MIME to sign and encrypt mail with a certificate from a certificate authority, the way Outlook, Apple Mail and Thunderbird do. Import the file you received from the authority, usually a .p12 or .pfx file with a password. {kept} Keep the file, because it is your backup.", { kept })}</p>
      ${keyring.error ? `<p class="auth-error domain-error">${escape(keyring.error)}</p>` : ""}
      ${!keyring.loaded && !keyring.error ? `<div class="domain-loading"><span class="auth-spinner"></span><p>${t("Loading your certificates")}</p></div>` : ""}
      ${ownRows ? `<div class="domain-table-wrap"><table class="domain-table certificate-table"><thead><tr><th>${t("Certificate")}</th><th>${t("Issuer")}</th><th>${t("Status")}</th><th></th></tr></thead><tbody>${ownRows}</tbody></table></div>` : keyring.loaded && !locked ? `<p class="domain-help">${t("You have no S/MIME certificate yet.")}</p>` : ""}
      ${exporting}
      ${sealing ? `<p class="domain-help">${t("This mailbox seals private keys with a passphrase. Choose it first.")}</p><div class="pgp-passphrase-actions"><button type="button" class="secondary-button" data-action="settings-tab" data-tab="openpgp">${t("Choose a passphrase under OpenPGP")}</button></div>` : ""}
      <form class="license-redeem-form security-form import-form pgp-form" data-form="smime-import">
        <label for="smime-import-file" class="secondary-button pgp-file">${smimeForm.fileName ? escape(smimeForm.fileName) : t("Choose certificate file")}<input id="smime-import-file" type="file" accept=".p12,.pfx,application/x-pkcs12" hidden data-change="smime-import-file"></label>
        <label for="smime-import-password"><span>${t("Its password")}</span><input id="smime-import-password" name="smime-import-password" data-input="smime-import-password" type="password" value="${escape(smimeForm.password)}" autocomplete="off"></label>
        <button class="secondary-button" type="submit" ${changing || (smimeForm.file ? "" : "disabled")}>${t("Import")}</button>
      </form>
      ${signDefaultSetting()}
    </section>
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">S/MIME</span><h3>${t("Certificates of other people")}</h3></div></div>
      <p class="domain-help">${t("You need a person's certificate to write encrypted mail to them. RabbitMail keeps the certificate from every signed message it could verify, so you can reply encrypted. Add a certificate yourself when someone gave it to you another way.")}</p>
      ${contactRows ? `<div class="domain-table-wrap"><table class="domain-table certificate-table"><thead><tr><th>${t("Address")}</th><th>${t("Issuer")}</th><th>${t("Status")}</th><th></th></tr></thead><tbody>${contactRows}</tbody></table></div>` : ""}
      <form class="license-redeem-form security-form import-form pgp-form" data-form="smime-contact">
        <label for="smime-contact-text" class="pgp-key-text"><span>${t("Add a certificate")}</span><textarea id="smime-contact-text" name="smime-contact-text" data-input="smime-contact-text" rows="4" placeholder="-----BEGIN CERTIFICATE-----" spellcheck="false">${escape(smimeForm.contactText)}</textarea></label>
        <label for="smime-contact-file" class="secondary-button pgp-file">${t("Choose file")}<input id="smime-contact-file" type="file" accept=".pem,.cer,.crt,.der,.p7b,.p7c" hidden data-change="smime-contact-file"></label>
        <button class="secondary-button" type="submit" ${disabled}>${t("Add certificate")}</button>
      </form>
    </section>
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">S/MIME</span><h3>${t("Which certificates are trusted")}</h3></div></div>
      <p class="domain-help">${t("A certificate is trusted when it was issued by a certificate authority on Mozilla's list for email, the list Thunderbird uses, or when you chose to trust it yourself. RabbitMail checks the dates, the purpose and every certificate up to the authority. It does not ask the authority whether a certificate was revoked, so remove a certificate or stop trusting it when its owner tells you it is no longer safe.")}</p>
    </section>`;
}

function pgpPassphraseSection(): string {
	if (!keyring.loaded) {
		return "";
	}

	const busy = pgp.busy ? "disabled" : "";
	const heading = (title: string) => `<div class="domain-section-heading"><div><span class="eyebrow">OpenPGP</span><h3>${title}</h3></div></div>`;

	if (keyring.protection === "locked") {
		return `
    <section class="domain-section">
      ${heading(t("Passphrase"))}
      <p class="domain-help">${t("Your private keys are sealed with a passphrase. Enter it to read and write encrypted mail and to change your keys. If you forgot it, the sealed keys cannot be opened again. You can delete them and start over with new keys or a backup.")}</p>
      <div class="pgp-passphrase-actions">
        <button type="button" class="primary-button" data-action="pgp-unlock" ${busy}>${t("Unlock")}</button>
        <button type="button" class="secondary-button" data-action="pgp-forget" ${busy}>${t("Delete the sealed keys")}</button>
      </div>
    </section>`;
	}

	const sealed = keyring.protection === "unlocked";
	const remember =
		nativeApp && !localMode()
			? `<label class="mail-rules-check pgp-remember"><input type="checkbox" data-input="pgp-remember" ${pgp.remember ? "checked" : ""}><span>${t("Remember on this device")}</span></label>`
			: "";
	const help = keyring.deviceOnly
		? sealed
			? t(
					"The private keys on this device are sealed with a passphrase. You are asked for it when you sign in here again. It cannot be recovered, so keep a backup of each key.",
				)
			: t(
					"A passphrase is optional here. It seals the private keys on this device with a second secret, and you are asked for it when you sign in here again. It cannot be recovered, so keep a backup of each key.",
				)
		: sealed
			? t(
					"Your private keys are sealed with a passphrase before they leave this device. You are asked for it once on each device. It cannot be recovered, so keep a backup of each key.",
				)
			: keyring.passphraseRequired
				? `${t("This is a standard mailbox, so the server is able to open your vault. A passphrase seals your private keys on this device before they are stored, which keeps them out of reach of the server and of whoever runs it. You are asked for it once on each device. It cannot be recovered, so keep a backup of each key.")}${keyring.own.length > 0 ? ` ${t("The keys you already have are still stored without one. Choose a passphrase to seal them.")}` : ""}`
				: t(
						"A passphrase is optional here. It seals your private keys with a second secret, and you are asked for it once on each device. It cannot be recovered, so keep a backup of each key.",
					);

	return `
    <section class="domain-section">
      ${heading(t("Passphrase"))}
      <p class="domain-help">${help}</p>
      <form class="license-redeem-form security-form pgp-form" data-form="pgp-passphrase">
        <label for="pgp-passphrase"><span>${sealed ? t("New passphrase") : t("Passphrase")}</span><input id="pgp-passphrase" name="pgp-passphrase" data-input="pgp-passphrase" type="password" value="${escape(pgp.passphrase)}" autocomplete="new-password" minlength="${MIN_KEY_PASSPHRASE}"></label>
        <label for="pgp-passphrase-repeat"><span>${t("Repeat it")}</span><input id="pgp-passphrase-repeat" name="pgp-passphrase-repeat" data-input="pgp-passphrase-repeat" type="password" value="${escape(pgp.passphraseRepeat)}" autocomplete="new-password" minlength="${MIN_KEY_PASSPHRASE}"></label>
        ${remember}
        <button class="${sealed ? "secondary-button" : "primary-button"}" type="submit" ${busy}>${sealed ? t("Change passphrase") : t("Set passphrase")}</button>
        ${sealed && !keyring.passphraseRequired ? `<button class="secondary-button" type="button" data-action="pgp-passphrase-remove" ${busy}>${t("Remove passphrase")}</button>` : ""}
      </form>
    </section>`;
}

function pgpStorageSection(): string {
	if (localMode() || !keyring.loaded) {
		return "";
	}

	const busy = pgp.busy ? "disabled" : "";
	const locked = keyring.protection === "locked";
	const heading = `<div class="domain-section-heading"><div><span class="eyebrow">OpenPGP</span><h3>${t("Where your private keys are kept")}</h3></div></div>`;

	if (keyring.deviceOnly) {
		return `
    <section class="domain-section">
      ${heading}
      <p class="domain-help">${nativeApp ? t("Your private keys are kept only on the devices you import them on. The server holds your public keys, so another device can show which key it needs. Signing out leaves the keys on this device unless you choose to remove them. Clearing the data of this app deletes them, so keep the backup of each key.") : t("Your private keys are kept only on the devices you import them on. The server holds your public keys, so another device can show which key it needs. Signing out leaves the keys on this device unless you choose to remove them. Clearing the data of this browser deletes them, so keep the backup of each key.")}</p>
      <div class="pgp-passphrase-actions">
        <button type="button" class="secondary-button" data-action="pgp-store-on-server" ${busy || (locked ? "disabled" : "")}>${t("Store them on the server")}</button>
      </div>
    </section>`;
	}

	const where =
		keyring.protection === "none"
			? state.auth.account?.mode === "standard"
				? t("Your private keys are stored on the server.")
				: t("Your private keys are stored on the server inside your encrypted vault.")
			: state.auth.account?.mode === "standard"
				? t("Your private keys are stored on the server, sealed with your passphrase.")
				: t("Your private keys are stored on the server inside your encrypted vault, sealed with your passphrase.");
	const choice = !keyring.deviceCapable
		? `<p class="domain-help">${t("This device cannot keep private keys itself, because its storage is not available.")}</p>`
		: pgp.moving
			? `<form class="license-redeem-form security-form pgp-form" data-form="pgp-move">
        <label for="pgp-move-passphrase"><span>${t("Passphrase for the backup file")}</span><input id="pgp-move-passphrase" name="pgp-move-passphrase" data-input="pgp-move-passphrase" type="password" value="${escape(pgp.movePassphrase)}" autocomplete="new-password" minlength="8" required></label>
        <button class="primary-button" type="submit" ${busy}>${t("Download backup and move keys")}</button>
        <button class="secondary-button" type="button" data-action="pgp-move-cancel">${t("Cancel")}</button>
      </form>
      <p class="domain-help">${t("The backup file holds every private key, protected with this passphrase. You need it to use your keys on another device and to get them back if this one is lost. The server replaces its copy with your public keys, but older backups of the server may still hold the sealed copy. Create a new key after moving if that matters to you.")}</p>`
			: `<div class="pgp-passphrase-actions">
        <button type="button" class="secondary-button" data-action="pgp-keep-on-device" ${busy || (locked ? "disabled" : "")}>${t("Keep them only on this device")}</button>
      </div>`;

	return `
    <section class="domain-section">
      ${heading}
      <p class="domain-help">${where} ${t("Every device you sign in on can use them. You can keep them only on your own devices instead. The server then holds your public keys alone, and each other device asks you to import the private key from your backup.")}</p>
      ${keyring.smime.length > 0 ? `<p class="domain-help">${t("Your S/MIME certificates are kept in the same place. Keep the certificate files you imported, because the backup file holds OpenPGP keys only.")}</p>` : ""}
      ${choice}
    </section>`;
}

async function readKeyFile(file: File, kind: "PRIVATE" | "PUBLIC"): Promise<string> {
	if (file.size > 1024 * 1024) {
		throw new Error(t("The key file is too large"));
	}

	const bytes = new Uint8Array(await file.arrayBuffer());
	const text = new TextDecoder().decode(bytes);
	return text.includes("-----BEGIN PGP")
		? text
		: `-----BEGIN PGP ${kind} KEY BLOCK-----\n\n${base64(bytes).replace(/.{1,64}/gu, "$&\n")}-----END PGP ${kind} KEY BLOCK-----\n`;
}

function downloadText(name: string, text: string | Uint8Array<ArrayBuffer>, type = "application/pgp-keys"): void {
	if (nativeAndroid) {
		void saveAndroidFile(name.replace(/[^a-zA-Z0-9.@_-]/gu, "_"), type, typeof text === "string" ? new TextEncoder().encode(text) : text).catch(
			reportActionError,
		);
		return;
	}
	const url = URL.createObjectURL(new Blob([text], { type }));
	const link = document.createElement("a");
	link.href = url;
	link.download = name.replace(/[^a-zA-Z0-9.@_-]/gu, "_");
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function loadOpenPgp(): Promise<void> {
	pgp.error = "";
	const loaded = await ensureKeyring();
	if (loaded) await syncSmime().catch(() => undefined);
	render();

	if (loaded && !localMode()) {
		try {
			pgp.published = await publishedKeys(state.auth.serverUrl);
		} catch (error) {
			pgp.error = error instanceof Error ? error.message : t("Published keys could not be loaded");
		}

		render();
	}
}

async function pgpAction(task: () => Promise<string>): Promise<void> {
	if (pgp.busy) {
		return;
	}

	pgp.busy = true;
	pgp.message = "";
	pgp.error = "";
	render();

	try {
		pgp.message = await task();
	} catch (error) {
		pgp.error = error instanceof Error ? error.message : t("The action failed");
	} finally {
		pgp.busy = false;
		render();

		if (!keyring.loaded && !keyring.error) {
			void loadOpenPgp();
		}
	}
}

function keepPgpKeysOnDevice(): void {
	if (keyring.own.length > 0) {
		pgp.moving = true;
		pgp.movePassphrase = "";
		render();
		root.querySelector<HTMLElement>("#pgp-move-passphrase")?.focus();
		return;
	}

	void confirmDialog({
		title: t("Keep private keys only on this device?"),
		message: t(
			"Keys you create or import from now on stay on this device. The server stores your public keys alone, and every other device asks you to import the private key from a backup.",
		),
		confirm: t("Keep on this device"),
	}).then((move) => {
		if (!move) return;
		void pgpAction(async () => {
			await keepKeysOnDevice();
			return t("Private keys are now kept only on this device");
		});
	});
}

function submitPgpMove(): void {
	void pgpAction(async () => {
		const backup = await privateKeyBackup(pgp.movePassphrase);
		downloadText("rabbitmail-openpgp-private-keys.asc", backup);
		await keepKeysOnDevice();
		pgp.moving = false;
		pgp.movePassphrase = "";
		return t("The backup was downloaded and your private keys are now kept only on this device. Keep the backup and its passphrase somewhere safe");
	});
}

function storePgpKeysOnServer(): void {
	void confirmDialog({
		title: t("Store your private keys on the server?"),
		message:
			state.auth.account?.mode === "standard"
				? t(
						"Your private keys are sealed with your passphrase and stored on the server, so every device you sign in on can use them once you enter the passphrase.",
					)
				: t("Your private keys are stored inside your encrypted vault, so every device you sign in on can use them."),
		confirm: t("Store on the server"),
	}).then((move) => {
		if (!move) return;
		void pgpAction(async () => {
			await storeKeysOnServer();
			return t("Your private keys are stored on the server again");
		});
	});
}

function submitPgpCreate(): void {
	const addresses = [...new Set(sendingAccounts().map((account) => account.address.toLowerCase()))];
	const address = addresses.includes(pgp.address) ? pgp.address : addresses[0];

	if (!address) {
		pgp.error = t("Add a sending address first");
		render();
		return;
	}

	void pgpAction(async () => {
		await createOwnKey("", address, pgp.profile);
		return `${pgp.profile === "post-quantum" ? t("Created a post quantum key for {address}.", { address }) : t("Created a Curve25519 key for {address}.", { address })} ${localMode() ? t("Keep a backup of it") : keyring.deviceOnly ? t("It exists only on this device, so back it up now") : t("Publish it so others can find it")}`;
	});
}

function submitPgpImport(): void {
	void pgpAction(async () => {
		const added = await importOwnKeys(pgp.importText, pgp.importPassphrase);
		pgp.importText = "";
		pgp.importPassphrase = "";
		reopenLockedMail();
		const absent = missingKeys().length;
		return `${plural(added.length, "Imported {count} private key", "Imported {count} private keys")}${absent > 0 ? `. ${plural(absent, "{count} key in your list is still without a private key on this device", "{count} keys in your list are still without a private key on this device")}` : ""}`;
	});
}

function submitPgpContact(): void {
	void pgpAction(async () => {
		const added = await importContactKeys(pgp.contactText);
		pgp.contactText = "";
		return t("Added keys for {addresses}", { addresses: [...new Set(added.map((item) => item.email))].join(", ") });
	});
}

function submitPgpPassphrase(): void {
	if (pgp.passphrase !== pgp.passphraseRepeat) {
		pgp.error = t("The two passphrases are not the same");
		pgp.message = "";
		render();
		return;
	}

	const changed = keyring.protection === "unlocked";
	void pgpAction(async () => {
		await setKeyringPassphrase(pgp.passphrase);
		pgp.passphrase = "";
		pgp.passphraseRepeat = "";
		const remembered = await rememberUnlock(pgp.remember);
		pgp.remember = false;
		return `${changed ? t("The passphrase was changed") : t("Your private keys are now sealed with the passphrase")}${remembered ? `. ${t("This device remembers it")}` : ""}`;
	});
}

async function rememberUnlock(remember: boolean): Promise<boolean> {
	if (!nativeApp || localMode()) {
		return false;
	}

	const key = remember ? keyringUnlockKey() : null;

	if (key && (await rememberOpenPgpUnlockKey(state.auth.serverUrl, key))) {
		return true;
	}

	await forgetOpenPgpUnlockKey(state.auth.serverUrl);
	return false;
}

function reopenLockedMail(): void {
	for (const [id, held] of pgpStates) {
		if (held.needsUnlock || held.needsKey) {
			pgpStates.delete(id);
			fullMessages.delete(id);
			messageErrors.delete(id);
		}
	}

	render();
	void openEncryptedSummaries();
	void loadSmime();
	void checkComposeKeys();

	if (state.compose.encrypt && state.compose.dirty) {
		markComposeDirty();
	}
}

let unlocking: Promise<boolean> | undefined;

function unlockOpenPgp(): Promise<boolean> {
	unlocking ??= askForPassphrase().finally(() => {
		unlocking = undefined;
	});
	return unlocking;
}

async function askForPassphrase(): Promise<boolean> {
	if (!(await ensureKeyring())) {
		return false;
	}

	let problem = "";

	while (keyring.protection === "locked") {
		const answer = await passphraseDialog({
			title: t("Unlock your keys"),
			message: problem || t("Your private keys are sealed with a passphrase. It is used on this device only and is never sent to the server."),
			label: t("Passphrase"),
			confirm: t("Unlock"),
			...(nativeApp && !localMode() && { check: t("Remember on this device") }),
		});

		if (answer === null) {
			return false;
		}

		try {
			await unlockKeyring(answer.value);
			await rememberUnlock(answer.checked);
		} catch (error) {
			problem = error instanceof Error ? t("{message}. Try again.", { message: error.message }) : t("The keys could not be unlocked. Try again.");
		}
	}

	reopenLockedMail();
	return true;
}

function forgetSealedKeys(): void {
	void confirmDialog({
		title: t("Delete the sealed keys?"),
		message: keyring.deviceOnly
			? t(
					"Every private key sealed with the forgotten passphrase is deleted from this device. Mail encrypted to them can only be read here again if you import a backup of the keys.",
				)
			: t(
					"Every private key sealed with the forgotten passphrase is deleted. Mail encrypted to them can only be read again if you import a backup of the keys. Keys you published stay published until you unpublish them.",
				),
		confirm: t("Delete keys"),
		danger: true,
	}).then((remove) => {
		if (!remove) return;
		void pgpAction(async () => {
			await forgetProtectedKeys();
			await rememberUnlock(false);
			return keyring.deviceOnly
				? t("The sealed keys were deleted from this device. Import a backup to use your keys here again")
				: t("The sealed keys were deleted. Choose a new passphrase, then create a key or import a backup");
		});
	});
}

function submitSmimeImport(): void {
	const file = smimeForm.file;

	if (!file) {
		return;
	}

	void pgpAction(async () => {
		const emails = await importOwnCertificate(file, smimeForm.password);
		smimeForm.file = null;
		smimeForm.fileName = "";
		smimeForm.password = "";
		return t("The certificate for {emails} was imported", { emails: emails.join(", ") });
	});
}

function submitSmimeContact(): void {
	void pgpAction(async () => {
		const emails = await importContactCertificates(smimeForm.contactText);
		smimeForm.contactText = "";
		return t("The certificate for {emails} was added", { emails: emails.join(", ") });
	});
}

function submitSmimeExport(): void {
	const fingerprint = smimeForm.exportFor;
	void pgpAction(async () => {
		const file = await exportOwnCertificate(fingerprint, smimeForm.exportPassword);
		const name = ownCertificateViews().find((item) => item.fingerprint === fingerprint)?.emails[0] ?? "certificate";
		downloadText(`${name}.p12`, file, "application/x-pkcs12");
		smimeForm.exportFor = "";
		smimeForm.exportPassword = "";
		return t("The backup was downloaded. Keep it and its password somewhere safe");
	});
}

function submitPgpExport(): void {
	const fingerprint = pgp.exportFor;
	void pgpAction(async () => {
		const armored = await protectedPrivateKey(fingerprint, pgp.exportPassphrase);
		downloadText(`${fingerprint.slice(-16)}-private.asc`, armored);
		pgp.exportFor = "";
		pgp.exportPassphrase = "";
		await markKeyBackedUp(fingerprint);
		return t("The backup was downloaded. Keep it and its passphrase somewhere safe");
	});
}

const SYNC_INTERVAL_CHOICES: Array<[number, string]> = [
	[0, t("Only when I ask")],
	[5, t("Every 5 minutes")],
	[10, t("Every 10 minutes")],
	[30, t("Every 30 minutes")],
	[60, t("Every hour")],
];

function mailAccountSyncStatus(account: ServerMailAccount): string {
	const { lastSyncedAt, lastError } = account.sync;

	if (!lastSyncedAt) {
		return t("Not checked yet");
	}

	const when = displayDate(new Date(lastSyncedAt), {});
	return lastError ? t("Last check failed {when}: {lastError}", { when, lastError }) : t("Last checked {when}", { when });
}

function connectedAccountsSection(): string {
	if (state.mailAccounts.items.length === 0) {
		return "";
	}

	const rows = state.mailAccounts.items
		.map((account) => {
			const options = SYNC_INTERVAL_CHOICES.map(
				([minutes, label]) => `<option value="${minutes}" ${account.sync.intervalMinutes === minutes ? "selected" : ""}>${label}</option>`,
			).join("");
			return `
    <tr>
      <td><strong>${escape(account.label)}</strong><small>${escape(account.email)}</small></td>
      <td><select aria-label="${t("How often to check {label}", { label: escape(account.label) })}" data-change="mail-account-sync-interval" data-id="${escape(account.id)}">${options}</select></td>
      <td${account.sync.lastError ? ` class="sync-error"` : ""}>${escape(mailAccountSyncStatus(account))}</td>
      <td><div class="mailbox-actions"><button type="button" class="table-action" data-action="edit-mail-account" data-mail-account="${escape(account.id)}">${t("Edit")}</button><button type="button" class="table-action danger" data-action="remove-mail-account" data-mail-account="${escape(account.id)}">${t("Remove")}</button></div></td>
    </tr>`;
		})
		.join("");

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Connected accounts")}</span><h3>${t("Checking for new mail")}</h3></div></div>
      <p class="domain-help">${t("The server checks connected accounts for new mail and encrypts it into your vault, even while this app is closed.")}</p>
      <div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Account")}</th><th>${t("Check")}</th><th>${t("Status")}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    </section>`;
}

async function changeMailAccountSyncInterval(id: string, minutes: number): Promise<void> {
	try {
		const updated = await setMailAccountSyncInterval(state.auth.serverUrl, id, minutes);
		state.mailAccounts.items = state.mailAccounts.items.map((item) => (item.id === id ? updated : item));
		toast(
			minutes === 0
				? t("{label} is checked only when you ask", { label: updated.label })
				: minutes === 60
					? t("{label} is checked every hour", { label: updated.label })
					: plural(minutes, "{label} is checked every minute", "{label} is checked every {count} minutes", { label: updated.label }),
		);
	} catch (error) {
		reportActionError(error);
	}

	render();
}

function mailAppsSection(): string {
	if (state.auth.account?.mode !== "standard") {
		return `
      <section class="domain-section">
        <div class="domain-section-heading"><div><span class="eyebrow">${t("Other mail apps")}</span><h3>${t("Not available for zero-access mailboxes")}</h3></div></div>
        <p class="domain-help">${t("Only you hold the key to this mailbox, so the server cannot serve it to other mail apps. CalDAV and CardDAV access from other apps also requires a standard mailbox.")}</p>
      </section>`;
	}

	const rows = mailApps.items
		.map(
			(item) => `
    <tr>
      <td><strong>${escape(item.label)}</strong><small>${t("Created {date}", { date: escape(displayDate(new Date(item.createdAt), {})) })}</small></td>
      <td>${item.lastUsedAt ? t("Last used {date}", { date: escape(displayDate(new Date(item.lastUsedAt), {})) }) : t("Never used")}</td>
      <td><button type="button" class="table-action" data-action="delete-app-password" data-app-password="${escape(item.id)}" ${mailApps.busy ? "disabled" : ""}>${t("Remove")}</button></td>
    </tr>`,
		)
		.join("");
	const { imap, submission, jmap } = mailApps.settings;
	const email = state.auth.account?.email ?? "";
	const caldavUrl = state.auth.account ? new URL(`/caldav/calendars/${encodeURIComponent(state.auth.account.id)}/default/`, state.auth.serverUrl).href : "";
	const carddavUrl = state.auth.account
		? new URL(`/carddav/addressbooks/${encodeURIComponent(state.auth.account.id)}/default/`, state.auth.serverUrl).href
		: "";

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Other mail apps")}</span><h3>${t("Connect other apps")}</h3></div></div>
      <p class="domain-help">${t("Use Thunderbird, Outlook, Apple Mail or your phone's mail app with this mailbox. Create an app password below, then choose manual setup in the app and enter these settings. Never use your account password in other apps.")}</p>
      <div class="connection-grid">
        ${connectionCard(
					t("Incoming mail"),
					"IMAP",
					imap
						? [
								[t("Server"), imap.host, true],
								[t("Port"), String(imap.port), true],
								[t("Security"), "SSL/TLS", false],
								[t("User name"), email, true],
								[t("Password"), t("An app password"), false],
							]
						: null,
					t("This server does not offer IMAP, so other apps cannot read mail."),
				)}
        ${connectionCard(
					t("Outgoing mail"),
					"SMTP",
					submission
						? [
								[t("Server"), submission.host, true],
								[t("Port"), String(submission.tlsPort ?? submission.port), true],
								[t("Security"), submission.tlsPort ? "SSL/TLS" : "STARTTLS", false],
								[t("User name"), email, true],
								[t("Password"), t("An app password"), false],
							]
						: null,
					t("This server does not accept outgoing mail from other apps."),
					submission?.tlsPort
						? t("If port {tlsPort} is blocked on your network, use port {port} with STARTTLS.", { tlsPort: submission.tlsPort, port: submission.port })
						: "",
				)}
        ${
					jmap
						? connectionCard(
								t("Mail over JMAP"),
								"JMAP",
								[
									[t("Address"), jmap.url, true],
									[t("User name"), email, true],
									[t("Password"), t("An app password"), false],
								],
								"",
								t("For apps that speak JMAP. It reads and sends mail over HTTPS, so it works where the mail ports are blocked."),
								true,
							)
						: ""
				}
        ${connectionCard(
					t("Calendars"),
					"CalDAV",
					[
						[t("Address"), caldavUrl, true],
						[t("User name"), email, true],
					],
					"",
					"",
					true,
				)}
        ${connectionCard(
					t("Contacts"),
					"CardDAV",
					[
						[t("Address"), carddavUrl, true],
						[t("User name"), email, true],
					],
					"",
					"",
					true,
				)}
      </div>
      <form class="license-redeem-form" data-form="app-password">
        <label for="app-password-label"><span>${t("Name of the app or device")}</span><input id="app-password-label" name="app-password-label" data-input="app-password-label" value="${escape(mailApps.label)}" placeholder="${t("Phone")}" maxlength="100" required></label>
        <button class="secondary-button" type="submit" ${mailApps.busy ? "disabled" : ""}>${t("Create")}</button>
      </form>
      ${mailApps.created ? `<div class="invitation-secret"><div><strong>${t("Copy this app password now")}</strong><span>${t("It is shown only once, for {label}", { label: escape(mailApps.created.label) })}</span></div><code>${escape(mailApps.created.secret)}</code><button type="button" data-action="copy-app-password">${t("Copy")}</button></div>${imap && submission && !nativeAndroid ? `<div class="apple-profile"><button type="button" class="secondary-button" data-action="download-apple-profile">${t("Profile for iPhone, iPad and Mac")}</button><p class="domain-help">${t("Sets up Apple Mail with this app password. Open the file on the device, install it in Settings, then delete it.")}</p></div>` : ""}` : ""}
      ${rows ? `<div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("App password")}</th><th>${t("Activity")}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
    </section>`;
}

function sendApiExample(): string {
	const example = {
		from: state.auth.account?.email ?? "you@example.com",
		to: "friend@example.org",
		subject: "Hello",
		text: t("Sent from a script"),
	};
	return [
		`curl ${new URL("/api/v1/emails", state.auth.serverUrl).href} \\`,
		`  -H "Authorization: Bearer ${sendApi.created?.secret ?? "rmk_..."}" \\`,
		`  -H "Content-Type: application/json" \\`,
		`  -d '${JSON.stringify(example, null, 2).replaceAll("\n", "\n  ")}'`,
	].join("\n");
}

const API_KEY_SCOPE_TEXT: Record<ApiKeyScope, string> = {
	send: t("Send mail"),
	aliases: t("Manage private aliases"),
	"mail:read": t("Read mail"),
	"mail:write": t("File and delete mail"),
	webhooks: t("Manage webhooks"),
};

function apiKeyAccess(scopes: ApiKeyScope[]): string {
	return API_KEY_SCOPE_ORDER.filter((scope) => scopes.includes(scope))
		.map((scope, index) => (index === 0 ? API_KEY_SCOPE_TEXT[scope] : API_KEY_SCOPE_TEXT[scope].toLowerCase()))
		.join(", ");
}

function apiKeyExpiryText(item: ApiKey): string {
	if (item.expired) return t("Expired");
	return item.expiresAt ? t("Expires {date}", { date: displayDate(new Date(item.expiresAt), {}) }) : t("Never expires");
}

function apiKeyScopes(): ApiKeyScope[] {
	return state.auth.account?.mode === "zero-access" ? API_KEY_SCOPE_ORDER.filter((scope) => !scope.startsWith("mail:")) : [...API_KEY_SCOPE_ORDER];
}

function apiReferenceUrl(): string {
	return new URL("/api/v1/docs", state.auth.serverUrl).href;
}

function sendApiSection(): string {
	if (!state.mailAccounts.nativeSending) {
		return "";
	}

	const rows = sendApi.items
		.map(
			(item) => `
    <tr>
      <td><strong>${escape(item.label)}</strong><small>${t("Created {date}", { date: escape(displayDate(new Date(item.createdAt), {})) })}</small><small class="${item.expired ? "api-key-expired" : ""}">${escape(apiKeyExpiryText(item))}</small></td>
      <td>${escape(apiKeyAccess(item.scopes ?? ["send"]))}${item.allowedAddresses?.length ? `<small>${t("Only from {allowedAddresses}", { allowedAddresses: escape(item.allowedAddresses.join(", ")) })}</small>` : ""}</td>
      <td>${item.lastUsedAt ? `${t("Last used {date}", { date: escape(displayDate(new Date(item.lastUsedAt), {})) })}${item.lastUsedAddress ? `<small>${t("from {address}", { address: escape(item.lastUsedAddress) })}</small>` : ""}` : t("Never used")}</td>
      <td><button type="button" class="table-action" data-action="delete-api-key" data-api-key="${escape(item.id)}" ${sendApi.busy ? "disabled" : ""}>${t("Remove")}</button></td>
    </tr>`,
		)
		.join("");

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("API keys")}</span><h3>${t("Use this mailbox from your own programs")}</h3></div></div>
      <p class="domain-help">${t("Scripts, websites and servers can use this mailbox over HTTPS.")} ${state.auth.account?.mode === "zero-access" ? t("They can send mail, create private aliases and manage webhooks. This is a zero-access mailbox, so no API key can read its mail.") : t("They can send mail, read and file it, create private aliases and manage webhooks.")} ${t("Give each API key only what its program needs, an expiry, and if you can, the IP addresses it may be used from. Messages sent this way count toward your sending limits and a copy is saved in Sent.")}</p>
      <div class="api-reference-links"><button type="button" class="secondary-button" data-action="open-api-reference">${icon("notes", 15)}${t("API reference")}</button><span>${t("Every request a key can make, with its fields, answers and webhook events. Tools such as Postman can import <code>{href}</code>.", { href: escape(new URL("/api/v1/openapi.json", state.auth.serverUrl).href) })}</span></div>
      <div class="api-example"><pre>${escape(sendApiExample())}</pre><button type="button" class="connection-copy" data-action="copy-send-example" aria-label="${t("Copy example")}" title="${t("Copy")}">${icon("copy", 14)}</button></div>
      <p class="domain-help">${t("Apps made for Resend work too. Give them an API key from here and set the Resend API address to <code>{href}</code>, for example with RESEND_BASE_URL.", { href: escape(new URL("/api/resend", state.auth.serverUrl).href) })}</p>
      <form class="license-redeem-form" data-form="api-key">
        <label for="api-key-label"><span>${t("Name of the program")}</span><input id="api-key-label" name="api-key-label" data-input="api-key-label" value="${escape(sendApi.label)}" placeholder="${t("Website contact form")}" maxlength="100" required></label>
        <button class="secondary-button" type="submit" ${sendApi.busy || sendApi.scopes.length === 0 ? "disabled" : ""}>${t("Create")}</button>
        <div class="api-key-scopes" role="group" aria-label="${t("What the API key may do")}">
          ${apiKeyScopes()
						.map(
							(scope) =>
								`<label class="mail-rules-check"><input type="checkbox" data-input="api-key-scope" value="${scope}" ${sendApi.scopes.includes(scope) ? "checked" : ""}><span>${escape(API_KEY_SCOPE_TEXT[scope])}</span></label>`,
						)
						.join("")}
        </div>
        <div class="api-key-limits">
          <label for="api-key-expiry"><span>${t("Expires after")}</span><select id="api-key-expiry" name="api-key-expiry" data-input="api-key-expiry">${[
						"7",
						"30",
						"90",
						"365",
						"never",
					]
						.map(
							(value) =>
								`<option value="${value}" ${sendApi.expiry === value ? "selected" : ""}>${value === "never" ? t("Never") : value === "365" ? t("1 year") : plural(Number(value), "{count} day", "{count} days")}</option>`,
						)
						.join("")}</select></label>
          <label for="api-key-addresses"><span>${t("Only from these IP addresses, optional")}</span><textarea id="api-key-addresses" name="api-key-addresses" data-input="api-key-addresses" rows="2" spellcheck="false" placeholder="203.0.113.7&#10;2001:db8::/32">${escape(sendApi.addresses)}</textarea></label>
        </div>
      </form>
      ${sendApi.created ? `<div class="invitation-secret"><div><strong>${t("Copy this API key now")}</strong><span>${t("It is shown only once, for {label}", { label: escape(sendApi.created.label) })}</span></div><code>${escape(sendApi.created.secret)}</code><button type="button" data-action="copy-api-key">${t("Copy")}</button></div>` : ""}
      ${rows ? `<div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("API key")}</th><th>${t("Can")}</th><th>${t("Activity")}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
      ${webhooksPart()}
      ${suppressionsPart()}
    </section>`;
}

function webhookEventsText(events: WebhookEvent[]): string {
	const delivery = events.includes("delivery");
	const received = events.includes("received");
	return delivery && received ? t("Delivery and incoming mail") : received ? t("Incoming mail") : t("Delivery of sent mail");
}

function webhooksPart(): string {
	const rows = sendApi.webhooks
		.map(
			(item) => `
    <tr>
      <td><strong class="webhook-url">${escape(item.url)}</strong><small>${t("{webhookEventsText}. Created {date}", { webhookEventsText: escape(webhookEventsText(item.events ?? ["delivery"])), date: escape(displayDate(new Date(item.createdAt), {})) })}</small></td>
      <td>${item.lastAttemptAt ? `${escape(item.lastResult ?? "")}<small>${escape(displayDate(new Date(item.lastAttemptAt), {}))}</small>` : t("Nothing sent yet")}</td>
      <td><div class="table-actions"><button type="button" class="table-action" data-action="test-webhook" data-webhook="${escape(item.id)}" ${sendApi.busy ? "disabled" : ""}>${t("Test")}</button><button type="button" class="table-action" data-action="delete-webhook" data-webhook="${escape(item.id)}" ${sendApi.busy ? "disabled" : ""}>${t("Remove")}</button></div></td>
    </tr>`,
		)
		.join("");

	return `
      <h4 class="send-api-subheading">${t("Webhooks")}</h4>
      <p class="domain-help">${t("RabbitMail calls these addresses when a message sent through the API is delivered, delayed, bounced, reported as unwanted or left out because of the suppression list, or when new mail arrives, as you choose for each webhook. Each request is signed with the webhook's secret following the Standard Webhooks format, so you can check that it came from this server. Failed calls are retried for about 20 hours.")}</p>
      <p class="domain-help">${
				state.auth.account?.mode === "zero-access"
					? t(
							"For incoming mail this zero-access mailbox only sends who the message is from and to, the folder, the size and the time. The subject, the text and the attachments stay encrypted.",
						)
					: t(
							"For incoming mail the event has the sender, the recipients, the subject, up to 16,000 characters of the text and the names and sizes of attachments. It is sent for mail filed in Junk too, marked as junk.",
						)
			}</p>
      <form class="license-redeem-form" data-form="webhook">
        <label for="webhook-url"><span>${t("Address that receives events")}</span><input id="webhook-url" name="webhook-url" data-input="webhook-url" type="url" value="${escape(sendApi.webhookUrl)}" placeholder="https://example.com/rabbitmail-events" maxlength="2048" required></label>
        <button class="secondary-button" type="submit" ${sendApi.busy || sendApi.webhookEvents.length === 0 ? "disabled" : ""}>${t("Add")}</button>
        <div class="api-key-scopes" role="group" aria-label="${t("Events the webhook receives")}">
          <label class="mail-rules-check"><input type="checkbox" data-input="webhook-event" value="delivery" ${sendApi.webhookEvents.includes("delivery") ? "checked" : ""}><span>${t("Delivery of mail sent through the API")}</span></label>
          <label class="mail-rules-check"><input type="checkbox" data-input="webhook-event" value="received" ${sendApi.webhookEvents.includes("received") ? "checked" : ""}><span>${t("Incoming mail")}</span></label>
        </div>
      </form>
      ${sendApi.createdWebhook ? `<div class="invitation-secret"><div><strong>${t("Copy this signing secret now")}</strong><span>${t("It is shown only once")}</span></div><code>${escape(sendApi.createdWebhook.secret)}</code><button type="button" data-action="copy-webhook-secret">${t("Copy")}</button></div>` : ""}
      ${rows ? `<div class="domain-table-wrap"><table class="domain-table"><thead><tr><th>${t("Webhook")}</th><th>${t("Last call")}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}`;
}

const SUPPRESSION_PAGE = 10;
const SUPPRESSION_REASONS: Record<Suppression["reason"], string> = {
	bounce: t("Mailbox does not exist"),
	complaint: t("Reported as unwanted"),
	manual: t("Added by hand"),
};

function percentText(value: number): string {
	const percent = value * 100;
	return `${Number(percent.toFixed(percent >= 10 ? 0 : percent >= 1 ? 1 : 2))}%`;
}

function reputationPart(reputation: SendingReputation): string {
	const tile = (label: string, value: string, note: string, high = false) =>
		`<div class="send-api-stat${high ? " send-api-stat-high" : ""}"><span>${escape(label)}</span><strong>${escape(value)}</strong><small>${escape(note)}</small></div>`;
	const bounceLimit = reputation.hardBounceRateLimit ?? 0.01;
	const complaintLimit = reputation.complaintRateLimit ?? 0.003;
	const count = (value: number) => value.toLocaleString(locale());
	return `
      <div class="send-api-stats" role="group" aria-label="${t("Mail sent through the API in the last {days} days", { days: reputation.days })}">
        ${tile(t("Sent"), count(reputation.sent), t("Last {days} days", { days: reputation.days }))}
        ${tile(t("Mailbox does not exist"), percentText(reputation.hardBounceRate), t("{part} of {total}, keep under {limit}", { part: count(reputation.hardBounced), total: count(reputation.sent), limit: percentText(bounceLimit) }), reputation.hardBounceRate > bounceLimit)}
        ${tile(t("Reported as unwanted"), percentText(reputation.complaintRate), t("{part} of {total}, keep under {limit}", { part: count(reputation.complained), total: count(reputation.delivered), limit: percentText(complaintLimit) }), reputation.complaintRate > complaintLimit)}
        ${tile(t("Left out"), count(reputation.suppressed), t("Recipients on the list below"))}
      </div>`;
}

function suppressionsPart(): string {
	if (!sendApi.suppressionsShown) {
		return "";
	}

	const rows = sendApi.suppressions
		.map(
			(item) => `
    <tr>
      <td><strong class="webhook-url">${escape(item.email)}</strong><small>${t("Added {date}", { date: escape(displayDate(new Date(item.createdAt), {})) })}</small></td>
      <td>${escape(SUPPRESSION_REASONS[item.reason] ?? item.reason)}${item.detail && item.reason === "bounce" ? `<small class="webhook-url">${escape(item.detail)}</small>` : ""}</td>
      <td><button type="button" class="table-action" data-action="remove-suppression" data-suppression="${escape(item.email)}" ${sendApi.busy ? "disabled" : ""}>${t("Remove")}</button></td>
    </tr>`,
		)
		.join("");
	const searched = sendApi.suppressionSearched;
	const searchable = sendApi.suppressionTotal > SUPPRESSION_PAGE || searched !== "";
	const first = sendApi.suppressionPage * SUPPRESSION_PAGE;
	const last = first + sendApi.suppressions.length;
	const pages = Math.ceil(sendApi.suppressionTotal / SUPPRESSION_PAGE);

	return `
      <h4 class="send-api-subheading">${t("Suppression list")}</h4>
      <p class="domain-help">${t("Mail sent through the API leaves these addresses out. RabbitMail adds an address when its mailbox does not exist or when the recipient reports a message as unwanted, because sending there again harms how other mail servers treat this mailbox. Remove an address to send to it again. Mail written in RabbitMail itself is not affected.")}</p>
      ${sendApi.reputation ? reputationPart(sendApi.reputation) : ""}
      <form class="license-redeem-form" data-form="suppression">
        <label for="suppression-email"><span>${t("Address to leave out")}</span><input id="suppression-email" name="suppression-email" data-input="suppression-email" type="email" value="${escape(sendApi.suppressionEmail)}" placeholder="name@example.com" maxlength="320" autocomplete="off" required></label>
        <button class="secondary-button" type="submit" ${sendApi.busy ? "disabled" : ""}>${t("Add")}</button>
      </form>
      ${
				searchable
					? `<form class="license-redeem-form send-api-search" data-form="suppression-search">
        <label for="suppression-search"><span>${t("Find an address")}</span><input id="suppression-search" name="suppression-search" data-input="suppression-search" type="search" value="${escape(sendApi.suppressionSearch)}" placeholder="${t("Part of an address")}" maxlength="320" autocomplete="off"></label>
        <button class="secondary-button" type="submit" ${sendApi.busy ? "disabled" : ""}>${t("Find")}</button>
      </form>`
					: ""
			}
      ${
				rows
					? `<div class="domain-table-wrap"><table class="domain-table suppression-table"><thead><tr><th>${t("Address")}</th><th>${t("Why")}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
					: `<p class="domain-help">${searched ? t("No address on the list contains {searched}.", { searched: escape(searched) }) : t("No address is on the list.")}</p>`
			}
      ${
				pages > 1
					? `<nav class="send-api-pages" aria-label="${t("Pages of the suppression list")}">
        <span>${t("{first} to {last} of {suppressionTotal}", { first: (first + 1).toLocaleString(locale()), last: last.toLocaleString(locale()), suppressionTotal: sendApi.suppressionTotal.toLocaleString(locale()) })}</span>
        <div>
          <button type="button" class="secondary-button" data-action="suppression-page" data-page="${sendApi.suppressionPage - 1}" ${sendApi.busy || sendApi.suppressionPage === 0 ? "disabled" : ""}>${t("Previous")}</button>
          <button type="button" class="secondary-button" data-action="suppression-page" data-page="${sendApi.suppressionPage + 1}" ${sendApi.busy || sendApi.suppressionPage >= pages - 1 ? "disabled" : ""}>${t("Next")}</button>
        </div>
      </nav>`
					: ""
			}`;
}

async function loadSuppressions(): Promise<void> {
	try {
		const list = (page: number) =>
			listSuppressions(state.auth.serverUrl, { search: sendApi.suppressionSearched, limit: SUPPRESSION_PAGE, offset: page * SUPPRESSION_PAGE });
		let [page, reputation] = await Promise.all([list(sendApi.suppressionPage), sendingReputation(state.auth.serverUrl).catch(() => null)]);
		const lastPage = Math.max(0, Math.ceil(page.total / SUPPRESSION_PAGE) - 1);

		if (sendApi.suppressionPage > lastPage) {
			sendApi.suppressionPage = lastPage;
			page = await list(lastPage);
		}

		sendApi.suppressions = page.suppressions;
		sendApi.suppressionTotal = page.total;
		sendApi.reputation = reputation;
		sendApi.suppressionsShown = true;
	} catch (error) {
		if (sendApi.suppressionsShown) {
			sendApi.error = error instanceof Error ? error.message : t("The suppression list could not be loaded");
		}
	}
}

async function changeSuppressions(work: () => Promise<void>, failure: string): Promise<void> {
	if (sendApi.busy) {
		return;
	}

	sendApi.busy = true;
	sendApi.error = "";
	render();

	try {
		await work();
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : failure;
	} finally {
		sendApi.busy = false;
		render();
	}
}

function submitSuppression(): Promise<void> {
	return changeSuppressions(async () => {
		const added = await addSuppression(state.auth.serverUrl, sendApi.suppressionEmail.trim());
		sendApi.suppressionEmail = "";
		sendApi.suppressionPage = 0;
		sendApi.message = t("{email} is on the suppression list", { email: added.email });
		await loadSuppressions();
	}, t("The address could not be added"));
}

function searchSuppressions(): Promise<void> {
	return changeSuppressions(async () => {
		sendApi.suppressionSearched = sendApi.suppressionSearch.trim();
		sendApi.suppressionPage = 0;
		await loadSuppressions();
	}, t("The suppression list could not be searched"));
}

function showSuppressionPage(page: number): Promise<void> {
	return changeSuppressions(async () => {
		sendApi.suppressionPage = Math.max(0, page);
		await loadSuppressions();
	}, t("The page could not be loaded"));
}

function dropSuppression(email: string): Promise<void> {
	return changeSuppressions(async () => {
		await removeSuppression(state.auth.serverUrl, email);
		sendApi.message = t("{email} can receive API mail again", { email });
		await loadSuppressions();
	}, t("The address could not be removed"));
}

async function submitWebhook(): Promise<void> {
	if (sendApi.busy) {
		return;
	}

	sendApi.busy = true;
	sendApi.error = "";
	render();

	try {
		sendApi.createdWebhook = await createWebhook(state.auth.serverUrl, sendApi.webhookUrl.trim(), sendApi.webhookEvents);
		sendApi.webhookUrl = "";
		sendApi.webhookEvents = ["delivery"];
		sendApi.webhooks = await listWebhooks(state.auth.serverUrl);
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : t("The webhook could not be added");
	} finally {
		sendApi.busy = false;
		render();
	}
}

async function runWebhookTest(id: string): Promise<void> {
	if (sendApi.busy) {
		return;
	}

	sendApi.busy = true;
	render();

	try {
		const result = await testWebhook(state.auth.serverUrl, id);

		if (result.ok) {
			sendApi.message = t("Test event sent. {result}", { result: result.result });
		} else {
			sendApi.error = t("Test event failed. {result}", { result: result.result });
		}

		sendApi.webhooks = await listWebhooks(state.auth.serverUrl);
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : t("The test event could not be sent");
	} finally {
		sendApi.busy = false;
		render();
	}
}

async function removeWebhook(id: string): Promise<void> {
	if (sendApi.busy) {
		return;
	}

	sendApi.busy = true;
	sendApi.error = "";
	render();

	try {
		await deleteWebhook(state.auth.serverUrl, id);
		sendApi.webhooks = sendApi.webhooks.filter((item) => item.id !== id);

		if (sendApi.createdWebhook?.id === id) {
			sendApi.createdWebhook = null;
		}
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : t("The webhook could not be removed");
	} finally {
		sendApi.busy = false;
		render();
	}
}

async function loadSendApi(): Promise<void> {
	try {
		[sendApi.items, sendApi.webhooks] = await Promise.all([listApiKeys(state.auth.serverUrl), listWebhooks(state.auth.serverUrl), loadSuppressions()]);
		sendApi.error = "";
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : t("API keys could not be loaded");
	}

	render();
}

async function submitApiKey(): Promise<void> {
	if (sendApi.busy) {
		return;
	}

	sendApi.busy = true;
	sendApi.error = "";
	render();

	try {
		sendApi.created = await createApiKey(state.auth.serverUrl, sendApi.label, sendApi.scopes, {
			expiresInDays: sendApi.expiry === "never" ? null : Number(sendApi.expiry),
			allowedAddresses: sendApi.addresses.split(/[\s,]+/u).filter(Boolean),
		});
		sendApi.label = "";
		sendApi.scopes = ["send"];
		sendApi.expiry = "90";
		sendApi.addresses = "";
		sendApi.items = await listApiKeys(state.auth.serverUrl);
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : t("The API key could not be created");
	} finally {
		sendApi.busy = false;
		render();
	}
}

async function removeApiKey(id: string): Promise<void> {
	if (sendApi.busy) {
		return;
	}

	sendApi.busy = true;
	sendApi.error = "";
	render();

	try {
		await deleteApiKey(state.auth.serverUrl, id);
		sendApi.items = sendApi.items.filter((item) => item.id !== id);

		if (sendApi.created?.id === id) {
			sendApi.created = null;
		}
	} catch (error) {
		sendApi.error = error instanceof Error ? error.message : t("The API key could not be removed");
	} finally {
		sendApi.busy = false;
		render();
	}
}

function connectionCard(title: string, protocol: string, rows: Array<[string, string, boolean]> | null, unavailable = "", note = "", wide = false): string {
	const body = rows
		? `<dl>${rows
				.map(
					([label, value, copyable]) =>
						`<div><dt>${escape(label)}</dt><dd>${copyable ? `<code>${escape(value)}</code><button type="button" class="connection-copy" data-action="copy-connection-value" data-value="${escape(value)}" aria-label="${t("Copy {label}", { label: escape(label.toLowerCase()) })}" title="${t("Copy")}">${icon("copy", 14)}</button>` : `<span>${escape(value)}</span>`}</dd></div>`,
				)
				.join("")}</dl>${note ? `<p>${escape(note)}</p>` : ""}`
		: `<p>${escape(unavailable)}</p>`;
	return `<div class="connection-card${wide ? " connection-wide" : ""}"><h4>${escape(title)}<span>${escape(protocol)}</span></h4>${body}</div>`;
}

async function loadMailApps(): Promise<void> {
	if (state.auth.account?.mode !== "standard") {
		return;
	}

	try {
		const [items, settings] = await Promise.all([listAppPasswords(state.auth.serverUrl), mailAppSettings(state.auth.serverUrl)]);
		mailApps.items = items;
		mailApps.settings = settings;
		mailApps.error = "";
	} catch (error) {
		mailApps.error = error instanceof Error ? error.message : t("App passwords could not be loaded");
	}

	render();
}

async function submitAppPassword(): Promise<void> {
	if (mailApps.busy) {
		return;
	}

	mailApps.busy = true;
	mailApps.error = "";
	render();

	try {
		mailApps.created = await createAppPassword(state.auth.serverUrl, mailApps.label);
		mailApps.label = "";
		mailApps.items = await listAppPasswords(state.auth.serverUrl);
	} catch (error) {
		mailApps.error = error instanceof Error ? error.message : t("The app password could not be created");
	} finally {
		mailApps.busy = false;
		render();
	}
}

async function removeAppPassword(id: string): Promise<void> {
	if (mailApps.busy) {
		return;
	}

	mailApps.busy = true;
	mailApps.error = "";
	render();

	try {
		await deleteAppPassword(state.auth.serverUrl, id);
		mailApps.items = mailApps.items.filter((item) => item.id !== id);

		if (mailApps.created?.id === id) {
			mailApps.created = null;
		}
	} catch (error) {
		mailApps.error = error instanceof Error ? error.message : t("The app password could not be removed");
	} finally {
		mailApps.busy = false;
		render();
	}
}

function authField(label: string, name: string, type: "email" | "password" | "url" = "password", value = "", autocomplete = "off", required = true): string {
	return `
    <label class="auth-field" for="${name}">
      <span>${label}</span>
      <input id="${name}" name="${name}" data-input="${name}" type="${type}" value="${escape(value)}" autocomplete="${autocomplete}" ${required ? "required" : ""}>
    </label>`;
}

function modeChoice(mode: MailboxMode, title: string, detail: string): string {
	return `
    <label class="mode-choice ${state.auth.mode === mode ? "mode-choice-active" : ""}" for="auth-mode-${mode}">
      <input id="auth-mode-${mode}" name="auth-mode" data-input="auth-mode" type="radio" value="${mode}" ${state.auth.mode === mode ? "checked" : ""}>
      <span><strong>${title}</strong><small>${detail}</small></span>
    </label>`;
}

function mailboxSwitchLinks(): string {
	const others = otherMailboxes();

	if (addingMailbox() || others.length === 0) {
		return "";
	}

	return `<p class="auth-switch auth-mailboxes"><span>${t("Open another mailbox")}</span>${others
		.map((mailbox) => `<button data-action="open-mailbox" data-slot="${escape(mailbox.slot)}">${escape(mailbox.email)}</button>`)
		.join("")}</p>`;
}

function authScreen(): string {
	const auth = state.auth;
	const adding = addingMailbox() !== null;
	const savedHere = !adding && savedMailboxes().some((mailbox) => mailbox.slot === sessionSlot());
	let content: string;

	if (auth.stage === "connect") {
		content = connectScreen();
	} else if (auth.stage === "checking") {
		content = `
      <div class="auth-loading">
        <span class="auth-spinner"></span>
        <h1>${t("Opening your mailbox")}</h1>
        <p>${t("Checking the RabbitMail Server session.")}</p>
      </div>`;
	} else if (auth.stage === "register") {
		content = `
      <div class="auth-heading"><span class="eyebrow">${t("Create an account")}</span><h1>${t("Your mail, under your keys")}</h1><p>${t("Choose who holds the key to this mailbox. Stored mail is encrypted either way.")}</p></div>
      <form class="auth-form" data-form="register">
        ${authField(t("Email address"), "auth-email", "email", auth.email, "email")}
        ${authField(t("Invitation, if you have one"), "invitation-code", "password", auth.invitationCode, "off", false)}
        ${authField(auth.mode === "standard" ? t("Password") : t("Server authentication password"), "auth-password", "password", auth.authenticationPassword, "new-password")}
        <div class="auth-divider"><span>${t("Mailbox type")}</span></div>
        <div class="mode-choices">
          ${modeChoice("zero-access", t("Zero-access"), t("Only you hold the key. The server cannot read your mail. Works in RabbitMail apps only and needs a master password."))}
          ${modeChoice("standard", t("Standard"), t("The server holds the key, so it can read your mail. One password, and required for other mail apps."))}
        </div>
        ${
					auth.mode === "zero-access"
						? `
        ${authField(t("Master password"), "master-password", "password", auth.masterPassword, "new-password")}
        ${authField(t("Confirm master password"), "confirm-master-password", "password", auth.confirmMasterPassword, "new-password")}`
						: ""
				}
        ${authField(t("RabbitMail Server"), "server-url", "url", auth.serverUrl, "url")}
        ${auth.error ? `<p class="auth-error">${escape(auth.error)}</p>` : ""}
        <button class="auth-primary" type="submit" ${auth.busy ? "disabled" : ""}>${auth.busy ? t("Creating encrypted vault") : t("Create account")}</button>
      </form>
      <p class="auth-switch">${t("Already registered?")} <button data-action="show-login">${t("Sign in")}</button>${adding ? `<button data-action="cancel-add-mailbox">${t("Cancel")}</button>` : ""}</p>`;
	} else if (auth.stage === "unlock") {
		content = `
      <div class="auth-heading"><span class="eyebrow">${t("Vault locked")}</span><h1>${t("Welcome back")}</h1><p>${isOffline() ? (nativeApp ? t("RabbitMail Server cannot be reached. Unlock the copy of {email} kept on this device.", { email: escape(auth.account?.email ?? t("this account")) }) : t("RabbitMail Server cannot be reached. Unlock the copy of {email} kept on this browser.", { email: escape(auth.account?.email ?? t("this account")) })) : t("Your server session is active for {email}. Unlock the private vault key locally.", { email: escape(auth.account?.email ?? t("this account")) })}</p></div>
      <form class="auth-form" data-form="unlock">
        ${authField(t("Master password"), "master-password", "password", auth.masterPassword, "current-password")}
        ${auth.error ? `<p class="auth-error">${escape(auth.error)}</p>` : ""}
        <button class="auth-primary" type="submit" ${auth.busy ? "disabled" : ""}>${auth.busy ? t("Unlocking vault") : t("Unlock vault")}</button>
        ${auth.account?.vaultRegistration.passkeys?.length && passkeysSupported() ? `<button class="auth-secondary" type="button" data-action="unlock-passkey" ${auth.busy ? "disabled" : ""}>${icon("key", 17)}${t("Unlock with passkey")}</button>` : ""}
      </form>
      <p class="auth-switch"><button data-action="show-recover">${t("Forgot the master password")}</button><button data-action="logout">${t("Sign out of this mailbox")}</button></p>
      ${mailboxSwitchLinks()}`;
	} else if (auth.stage === "recover") {
		content = `
      <div class="auth-heading"><span class="eyebrow">${t("Recovery")}</span><h1>${t("Set a new master password")}</h1><p>${t("Enter the recovery code you saved when this mailbox was created. Your mail stays as it is.")}</p></div>
      <form class="auth-form" data-form="recover">
        ${authField(t("Recovery code"), "recovery-code", "password", security.recoveryCode, "off")}
        ${authField(t("New master password"), "new-master-password", "password", security.newMaster, "new-password")}
        ${authField(t("Confirm new master password"), "confirm-new-master-password", "password", security.confirmMaster, "new-password")}
        ${auth.error ? `<p class="auth-error">${escape(auth.error)}</p>` : ""}
        <button class="auth-primary" type="submit" ${auth.busy ? "disabled" : ""}>${auth.busy ? t("Recovering vault") : t("Recover vault")}</button>
      </form>
      <p class="auth-switch"><button data-action="show-unlock">${t("Back")}</button></p>`;
	} else if (auth.stage === "recovery") {
		content = `
      <div class="auth-heading"><span class="eyebrow">${t("Recovery code")}</span><h1>${t("Save this somewhere safe")}</h1><p>${t("This is the only way to reset the master password without an already trusted device.")}</p></div>
      <div class="recovery-code"><code>${escape(auth.recoveryCode)}</code><button data-action="copy-recovery">${t("Copy")}</button></div>
      <label class="recovery-confirm" for="recovery-saved"><input id="recovery-saved" name="recovery-saved" data-input="recovery-saved" type="checkbox" ${auth.recoverySaved ? "checked" : ""}><span>${t("I stored the recovery code in a safe place")}</span></label>
      <button class="auth-primary" data-action="finish-recovery" ${auth.recoverySaved ? "" : "disabled"}>${t("Open RabbitMail")}</button>`;
	} else if (singleSignOn.pending) {
		content = `
      <div class="auth-heading"><span class="eyebrow">${t("Two-factor sign-in")}</span><h1>${t("One more step")}</h1><p>${t("Enter the code from your authenticator app or a recovery code to finish signing in.")}</p></div>
      <form class="auth-form" data-form="sso-code">
        <label class="auth-field" for="auth-code"><span>${t("Code from your authenticator app or a recovery code")}</span><input id="auth-code" name="auth-code" data-input="auth-code" type="text" value="${escape(auth.twoFactorCode)}" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required autofocus></label>
        ${auth.error ? `<p class="auth-error">${escape(auth.error)}</p>` : ""}
        <button class="auth-primary" type="submit" ${auth.busy ? "disabled" : ""}>${auth.busy ? t("Signing in") : t("Continue")}</button>
      </form>
      <p class="auth-switch"><button data-action="sso-cancel">${t("Cancel")}</button></p>`;
	} else {
		scheduleSsoProviders();
		content = `
      ${
				adding
					? `<div class="auth-heading"><span class="eyebrow">${t("Add a mailbox")}</span><h1>${t("Sign in to another mailbox")}</h1><p>${t("It stays signed in next to your other mailboxes. Switch between them from the bar on the left.")}</p></div>`
					: `<div class="auth-heading"><span class="eyebrow">${t("Welcome to RabbitMail")}</span><h1>${t("One calm place for every inbox")}</h1><p>${t("Sign in to your server and unlock your encrypted vault on this device.")}</p></div>`
			}
      <form class="auth-form" data-form="login">
        ${authField(t("Email address"), "auth-email", "email", auth.email, "email")}
        ${authField(t("Password"), "auth-password", "password", auth.authenticationPassword, "current-password")}
        ${
					auth.twoFactorRequired
						? `<label class="auth-field" for="auth-code"><span>${t("Code from your authenticator app or a recovery code")}</span><input id="auth-code" name="auth-code" data-input="auth-code" type="text" value="${escape(auth.twoFactorCode)}" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required autofocus></label>`
						: ""
				}
        ${authField(t("Master password, for zero-access mailboxes"), "master-password", "password", auth.masterPassword, "current-password", false)}
        ${authField(t("RabbitMail Server"), "server-url", "url", auth.serverUrl, "url")}
        ${auth.notice ? `<p class="auth-notice" role="status">${escape(auth.notice)}</p>` : ""}
        ${auth.error ? `<p class="auth-error">${escape(auth.error)}</p>` : ""}
        <button class="auth-primary" type="submit" ${auth.busy ? "disabled" : ""}>${auth.busy ? t("Signing in") : t("Sign in")}</button>
        ${passkeySignInSupported() ? `<button class="auth-secondary" type="button" data-action="sign-in-passkey" ${auth.busy ? "disabled" : ""}>${icon("key", 17)}${auth.twoFactorRequired ? t("Use a passkey instead of the code") : t("Sign in with a passkey")}</button>` : ""}
        ${singleSignOn.providers.map((provider) => `<button class="auth-secondary" type="button" data-action="sign-in-sso" data-provider="${escape(provider.id)}" ${auth.busy ? "disabled" : ""}>${icon("shield", 17)}${t("Sign in with {name}", { name: escape(provider.name) })}</button>`).join("")}
      </form>
      <div class="auth-options"><button data-action="show-register">${t("Create an account")}</button>${nativeApp ? `<button data-action="show-connect">${t("Use another mail server")}</button>` : ""}${
				adding
					? `<button data-action="cancel-add-mailbox">${t("Cancel")}</button>`
					: savedHere
						? `<button data-action="logout">${t("Remove from this device")}</button>`
						: `<button data-action="demo">${t("Explore demo")}</button>`
			}</div>
      ${mailboxSwitchLinks()}`;
	}

	return `
    <main class="auth-shell">
      <section class="auth-brand">
        <div class="auth-logo"><div class="logo">${LOGO_SVG}</div><strong>RabbitMail</strong></div>
        <div><span class="auth-kicker">${t("Private by architecture")}</span><h2>${t("Your server stores ciphertext. Your device holds the key.")}</h2></div>
        <div class="auth-points"><span>${icon("shield", 16)}${t("Client-controlled vault")}</span><span>${icon("lock", 16)}${t("OpenPGP ready")}</span><span>${icon("check", 16)}${t("Multiple mailboxes")}</span></div>
      </section>
      <section class="auth-panel"><div class="auth-card">${content}</div></section>
    </main>`;
}

const LIST_WIDTH_KEY = "rabbitmail.listWidth";
const LIST_WIDTH_MIN = 300;
const LIST_WIDTH_MAX = 1200;
const LIST_WIDTH_DEFAULT = 410;

function savedListWidth(): number | null {
	const value = Number(localStorage.getItem(LIST_WIDTH_KEY));
	return Number.isFinite(value) && value >= LIST_WIDTH_MIN && value <= LIST_WIDTH_MAX ? Math.round(value) : null;
}

function applyListWidth(app: HTMLElement, handle: HTMLElement, width: number): void {
	const value = Math.round(Math.min(LIST_WIDTH_MAX, Math.max(LIST_WIDTH_MIN, width)));
	app.style.setProperty("--list-width", `${value}px`);
	handle.setAttribute("aria-valuenow", String(Math.round(handle.parentElement?.getBoundingClientRect().width ?? value)));
}

function saveListWidth(handle: HTMLElement): void {
	const width = handle.parentElement?.getBoundingClientRect().width;

	if (width) {
		localStorage.setItem(LIST_WIDTH_KEY, String(Math.round(width)));
		handle.setAttribute("aria-valuenow", String(Math.round(width)));
	}
}

function resetListWidth(app: HTMLElement, handle: HTMLElement): void {
	localStorage.removeItem(LIST_WIDTH_KEY);
	app.style.removeProperty("--list-width");
	handle.setAttribute("aria-valuenow", String(Math.round(handle.parentElement?.getBoundingClientRect().width ?? LIST_WIDTH_DEFAULT)));
}

function listResizeParts(target: EventTarget | null): { app: HTMLElement; handle: HTMLElement } | null {
	const handle = (target as Element | null)?.closest?.<HTMLElement>(".column-resizer");
	const app = handle?.closest<HTMLElement>(".mail-app");
	return handle && app ? { app, handle } : null;
}

document.addEventListener("pointerdown", (event) => {
	const parts = listResizeParts(event.target);

	if (!parts || event.button !== 0) {
		return;
	}

	const { app, handle } = parts;
	const startX = event.clientX;
	const startWidth = handle.parentElement?.getBoundingClientRect().width ?? LIST_WIDTH_DEFAULT;
	event.preventDefault();
	handle.setPointerCapture(event.pointerId);
	app.classList.add("resizing");
	const move = (moved: PointerEvent) => applyListWidth(app, handle, startWidth + moved.clientX - startX);
	const end = () => {
		handle.removeEventListener("pointermove", move);
		handle.removeEventListener("pointerup", end);
		handle.removeEventListener("pointercancel", end);
		app.classList.remove("resizing");
		saveListWidth(handle);
	};
	handle.addEventListener("pointermove", move);
	handle.addEventListener("pointerup", end);
	handle.addEventListener("pointercancel", end);
});

document.addEventListener("dblclick", (event) => {
	const parts = listResizeParts(event.target);

	if (parts) {
		resetListWidth(parts.app, parts.handle);
	}
});

document.addEventListener("keydown", (event) => {
	const parts = listResizeParts(event.target);

	if (!parts || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) {
		return;
	}

	event.preventDefault();
	const width = parts.handle.parentElement?.getBoundingClientRect().width ?? LIST_WIDTH_DEFAULT;
	applyListWidth(parts.app, parts.handle, width + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 96 : 24));
	saveListWidth(parts.handle);
});

const iconTip = document.createElement("div");
iconTip.className = "icon-tip";
iconTip.setAttribute("role", "tooltip");
iconTip.hidden = true;
document.body.append(iconTip);

function iconTipLines(target: HTMLElement): unknown[] {
	try {
		const lines: unknown = JSON.parse(target.dataset.iconTip ?? "[]");
		return Array.isArray(lines) ? lines : [];
	} catch {
		return [];
	}
}

function showIconTip(target: HTMLElement): void {
	const lines = iconTipLines(target);

	if (lines.length === 0) {
		return;
	}

	iconTip.replaceChildren(
		...lines.map((line, index) => {
			const element = document.createElement(index === 0 ? "strong" : "p");
			element.textContent = String(line);
			return element;
		}),
	);
	iconTip.dataset.kind = target.dataset.iconKind ?? "";
	iconTip.hidden = false;
	const box = target.getBoundingClientRect();
	const width = iconTip.offsetWidth;
	const height = iconTip.offsetHeight;
	const left = Math.min(Math.max(8, box.left), window.innerWidth - width - 8);
	const below = box.bottom + 8 + height <= window.innerHeight;
	iconTip.style.left = `${left}px`;
	iconTip.style.top = `${below ? box.bottom + 8 : Math.max(8, box.top - height - 8)}px`;
}

function hideIconTip(): void {
	iconTip.hidden = true;
}

const hold = { timer: 0, hideTimer: 0, x: 0, y: 0, shown: false, suppressUntil: 0, tipUntil: 0 };

document.addEventListener("mouseover", (event) => {
	if (Date.now() < hold.tipUntil) {
		return;
	}

	const target = (event.target as Element | null)?.closest?.<HTMLElement>("[data-icon-tip]");

	if (target) {
		showIconTip(target);
	} else if (!iconTip.hidden) {
		hideIconTip();
	}
});
document.addEventListener("scroll", hideIconTip, true);
window.addEventListener("blur", hideIconTip);

const HOLD_MS = 450;
const HOLD_SLOP = 10;
const HOLD_TIP_MS = 1500;

function holdTarget(element: Element | null): HTMLElement | null {
	const target = element?.closest?.<HTMLElement>("[data-icon-tip], [title]") ?? null;

	if (!target || target.closest("input, textarea, select, [contenteditable]")) {
		return null;
	}

	return target.dataset.iconTip || target.title.trim() ? target : null;
}

function showHoldTip(target: HTMLElement): void {
	const lines = target.dataset.iconTip ? iconTipLines(target) : [target.title.trim()];

	if (lines.length === 0) {
		return;
	}

	iconTip.replaceChildren(
		...lines.map((line, index) => {
			const element = document.createElement(index === 0 ? "strong" : "p");
			element.textContent = String(line);
			return element;
		}),
	);
	iconTip.dataset.kind = target.dataset.iconKind ?? "";
	iconTip.hidden = false;
	const box = target.getBoundingClientRect();
	const width = iconTip.offsetWidth;
	const height = iconTip.offsetHeight;
	const left = Math.min(Math.max(8, box.left + box.width / 2 - width / 2), window.innerWidth - width - 8);
	const above = box.top - height - 10 >= 8;
	iconTip.style.left = `${left}px`;
	iconTip.style.top = `${above ? box.top - height - 10 : Math.min(box.bottom + 10, window.innerHeight - height - 8)}px`;
}

function cancelHold(): void {
	window.clearTimeout(hold.timer);
	hold.timer = 0;
}

document.addEventListener(
	"pointerdown",
	(event) => {
		window.clearTimeout(hold.hideTimer);
		cancelHold();
		hold.shown = false;
		hold.tipUntil = 0;

		if (!iconTip.hidden) {
			hideIconTip();
		}

		if (event.pointerType !== "touch" || !event.isPrimary) {
			return;
		}

		const target = holdTarget(event.target as Element | null);

		if (!target) {
			return;
		}

		hold.x = event.clientX;
		hold.y = event.clientY;
		hold.timer = window.setTimeout(() => {
			hold.timer = 0;

			if (target.isConnected) {
				hold.shown = true;
				hold.tipUntil = Number.MAX_SAFE_INTEGER;
				showHoldTip(target);
			}
		}, HOLD_MS);
	},
	true,
);

document.addEventListener(
	"pointermove",
	(event) => {
		if (hold.timer && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > HOLD_SLOP) {
			cancelHold();
		}
	},
	true,
);

document.addEventListener("pointercancel", cancelHold, true);

document.addEventListener(
	"pointerup",
	() => {
		cancelHold();

		if (hold.shown) {
			hold.suppressUntil = Date.now() + 700;
			hold.tipUntil = Date.now() + HOLD_TIP_MS;
			hold.hideTimer = window.setTimeout(hideIconTip, HOLD_TIP_MS);
		}
	},
	true,
);

document.addEventListener(
	"click",
	(event) => {
		if (hold.shown && Date.now() < hold.suppressUntil) {
			event.preventDefault();
			event.stopImmediatePropagation();
			hold.shown = false;
		}
	},
	true,
);

document.addEventListener(
	"contextmenu",
	(event) => {
		if ((hold.timer || hold.shown) && holdTarget(event.target as Element | null)) {
			event.preventDefault();
		}
	},
	true,
);

let iconPatchPending = false;

function patchSenderIcons(): void {
	if (iconPatchPending) {
		return;
	}

	iconPatchPending = true;
	requestAnimationFrame(() => {
		iconPatchPending = false;

		for (const element of root.querySelectorAll<HTMLElement>("[data-avatar]")) {
			const message = state.messages.find((candidate) => candidate.id === element.dataset.avatar);

			if (message) {
				const appeared = !element.classList.contains("avatar-picture");
				const html = senderAvatar(message, element.classList.contains("avatar-small"));
				element.outerHTML = appeared ? html.replace('class="avatar avatar-picture', 'class="avatar avatar-fade avatar-picture') : html;
			}
		}

		for (const element of root.querySelectorAll<HTMLElement>("[data-mailbox-avatar]")) {
			const email = element.dataset.mailboxAvatar ?? "";

			if ((accountPicture(email) ?? "") !== element.dataset.picture) {
				element.outerHTML = mailboxBadge(email, !element.dataset.picture);
			}
		}

		for (const element of root.querySelectorAll<HTMLElement>("[data-account-avatar]")) {
			const address = element.dataset.accountAvatar ?? "";

			if ((accountPicture(address) ?? "") !== element.dataset.picture) {
				const account = { address, color: element.dataset.accountColor ?? "", initials: element.dataset.accountInitials ?? "" };
				element.outerHTML = avatar(account, element.classList.contains("avatar-small"), !element.dataset.picture);
			}
		}

		for (const element of root.querySelectorAll<HTMLElement>("[data-message-security]")) {
			const message = state.messages.find((candidate) => candidate.id === element.dataset.messageSecurity);

			if (message) {
				element.outerHTML = securityButton(message);
			}
		}
	});
}

function flushFeedback(): void {
	const sources: Array<{ message?: string; error: string }> = [
		state.mailAccounts,
		state.domainManagement,
		security,
		keyRotation,
		passkeyForm,
		twoFactor,
		filters,
		rules,
		signature,
		pgp,
		mailApps,
		sendApi,
		mailImport,
	];

	for (const source of sources) {
		if (source.message) {
			toast(source.message, "success");
			source.message = "";
		}

		if (source.error) {
			toast(source.error, "error");
			source.error = "";
		}
	}
}

let appDrawn = false;
let quietRender = false;
const watchedFrames = new Map<HTMLIFrameElement, number>();
const frameWatcher = new ResizeObserver((entries) => {
	for (const entry of entries) {
		const frame = entry.target as HTMLIFrameElement;
		const width = Math.round(entry.contentRect.width);
		const known = watchedFrames.get(frame);

		if (known === undefined || known === width) {
			continue;
		}

		watchedFrames.set(frame, width);

		if (known >= 0) {
			measureFrame(frame);
		}
	}
});

function keptAttribute(element: Element, attribute: string): boolean {
	return attribute === "data-menu-open" || (attribute === "srcdoc" && element.classList.contains("mail-frame"));
}

function typingIn(element: Element | null): element is HTMLElement {
	return (
		element instanceof HTMLElement &&
		root.contains(element) &&
		(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement || element.isContentEditable)
	);
}

function render(): void {
	flushFeedback();

	if (switchingTo !== null) {
		if (!switchSettled()) {
			holdSwitchingScreen(switchingTo);
			return;
		}

		switchingTo = null;
		clearTimeout(switchHold);
		mailboxEntering = true;
	}

	syncUnified();

	if (pendingOpen) {
		queueMicrotask(openPending);
	}

	if (state.auth.stage !== "ready" && state.auth.stage !== "local") {
		appDrawn = false;
		root.innerHTML = authScreen();
		scheduleAppBadge();
		return;
	}

	scheduleAppBadge();
	const entering = mailboxEntering;
	mailboxEntering = false;
	const listScroll = root.querySelector(".message-list")?.scrollTop ?? 0;
	const readerScroll = root.querySelector(".message-reader")?.scrollTop ?? 0;
	const settingsScroll = root.querySelector("[data-settings-panel]")?.scrollTop ?? 0;
	const settingsNavScroll = root.querySelector(".settings-nav")?.scrollLeft ?? 0;
	captureCalendarView(root);
	const dialogKey = (card: Element) => [...card.classList].filter((name) => name !== "settled").join(" ");
	const openDialogs = new Set([...root.querySelectorAll(".compose-card")].map(dialogKey));
	pendingFrames.clear();
	hideIconTip();
	const quiet = quietRender && appDrawn;
	const focused = document.activeElement;
	const typing = typingIn(focused);

	if (!quiet || !state.compose.open) {
		suggestions.field = "";
		suggestions.items = [];
	}

	if (state.auth.stage === "ready") {
		connectSenderIcons(state.auth.serverUrl, patchSenderIcons);
	}

	screenStale = false;
	const page = `
    <main class="mail-app mobile-${state.mobileView}${state.view === "calendar" ? " calendar-mode" : ""}${entering ? " mailbox-entering" : ""}"${savedListWidth() ? ` style="--list-width:${savedListWidth()}px"` : ""}>
      ${profileRail()}
      ${navigation()}
      ${state.view === "calendar" ? calendarScreen() : state.view === "scheduled" ? scheduledScreen() : state.view === "contacts" ? addressBookScreen() : `${messageColumn()}${reader()}${canWrite() ? `<button class="mobile-compose" data-action="compose" aria-label="${t("Compose")}">${icon("pen", 21)}</button>` : ""}`}
      ${composeDialog()}
      ${mailAccountDialog()}
      ${domainManagementDialog()}
      ${detailsDialog()}
      ${securityDialog()}
      ${reminderDialog()}
			${storageDetailsDialog()}
    </main>`;

	if (appDrawn) {
		morph(root, page, { quiet, keys: ["data-message", "data-frame", "data-slot"], keep: keptAttribute });
	} else {
		root.innerHTML = page;
		appDrawn = true;
	}

	for (const card of root.querySelectorAll(".compose-card")) {
		if (openDialogs.has(dialogKey(card))) {
			card.classList.add("settled");
		}
	}

	const list = root.querySelector(".message-list");
	const article = root.querySelector(".message-reader");
	restoreCalendarView(root);

	if (list) {
		list.scrollTop = listScroll;
	}

	if (article) {
		article.scrollTop = readerScroll;
	}

	const settingsPanel = root.querySelector("[data-settings-panel]");
	const settingsNav = root.querySelector(".settings-nav");

	if (settingsPanel) {
		settingsPanel.scrollTop = settingsScroll;
	}

	if (settingsNav) {
		settingsNav.scrollLeft = settingsNavScroll;
	}

	const opened = conversationOf(state.selectedId);
	const reading =
		opened && opened.members.length > 1
			? opened.members.filter((member) => threadView.expanded.has(member.id))
			: opened
				? [opened.inFolder.at(-1) ?? opened.latest]
				: [];

	for (const member of reading) {
		if (!fullMessage(member) && !messageErrors.has(member.id)) {
			void loadFullMessage(member.id);
		}
	}

	for (const frame of root.querySelectorAll<HTMLIFrameElement>("iframe.mail-frame")) {
		const content = frameDocument(frame.dataset.frame ?? "");

		if (content && frame.srcdoc !== content) {
			frame.srcdoc = content;
		}

		if (watchedFrames.has(frame)) {
			continue;
		}

		watchedFrames.set(frame, -1);
		frameWatcher.observe(frame);
		frame.addEventListener("load", () => {
			routeExternalLinks(frame.contentDocument);
			frame.contentDocument?.addEventListener("keydown", deleteOpenMessageOnKey);
			measureFrame(frame);
		});
	}

	for (const frame of watchedFrames.keys()) {
		if (!frame.isConnected) {
			frameWatcher.unobserve(frame);
			watchedFrames.delete(frame);
		}
	}

	const active = document.activeElement;

	if (typing && focused.isConnected && (active === null || active === document.body)) {
		focused.focus({ preventScroll: true });
	} else if (!typing && active === focused && active instanceof HTMLElement && !(active instanceof HTMLIFrameElement) && root.contains(active)) {
		active.blur();
	}

	catchUp();
}

let frameResizeTimer: ReturnType<typeof setTimeout> | undefined;

window.addEventListener("resize", () => {
	clearTimeout(frameResizeTimer);
	frameResizeTimer = setTimeout(() => {
		for (const frame of root.querySelectorAll<HTMLIFrameElement>("iframe.mail-frame")) {
			measureFrame(frame);
		}
	}, 150);
});

function measureFrame(frame: HTMLIFrameElement): void {
	const documentElement = frame.contentDocument?.documentElement;

	if (!documentElement) {
		return;
	}

	const key = frame.dataset.frame ?? "";
	const previous = frame.style.height;
	frame.style.height = "0px";
	const height = Math.min(20_000, Math.max(60, Math.ceil(documentElement.scrollHeight) + 4));
	frame.style.height = previous;

	if (frameHeights.get(key) !== height || previous !== `${height}px`) {
		frameHeights.set(key, height);
		frame.style.height = `${height}px`;
	}
}

function mailboxes(value: Address | Address[] | undefined): Mailbox[] {
	const addresses = value === undefined ? [] : Array.isArray(value) ? value : [value];
	return addresses.flatMap((address) => address.group ?? [address]);
}

function textFromHtml(html: string): string {
	const documentValue = new DOMParser().parseFromString(html, "text/html");
	documentValue.querySelectorAll("script, style, template, noscript").forEach((node) => node.remove());
	return documentValue.body.textContent ?? "";
}

function readableBody(email: Email): string[] {
	const source = email.text?.trim() || (email.html ? textFromHtml(email.html).trim() : "");

	if (!source) {
		return [t("This message has no readable text body.")];
	}

	const limited = source.length > 500_000 ? `${source.slice(0, 500_000)}\n\n${t("Message display was shortened.")}` : source;
	const paragraphs = limited
		.replace(/\r\n?/gu, "\n")
		.split(/\n{2,}/u)
		.map((paragraph) => paragraph.replace(/[ \t]+\n/gu, "\n").trim())
		.filter(Boolean);

	return paragraphs.slice(0, 500);
}

function attachmentSize(attachment: Attachment): number {
	if (typeof attachment.content === "string") {
		return attachment.encoding === "base64" ? Math.floor(attachment.content.length * 0.75) : new TextEncoder().encode(attachment.content).length;
	}

	return attachment.content.byteLength;
}

function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function eraseAttachments(attachments: Attachment[]): void {
	for (const attachment of attachments) {
		if (attachment.content instanceof ArrayBuffer) {
			new Uint8Array(attachment.content).fill(0);
		} else if (ArrayBuffer.isView(attachment.content)) {
			new Uint8Array(attachment.content.buffer, attachment.content.byteOffset, attachment.content.byteLength).fill(0);
		}
	}
}

function messageDate(value: string | null): { short: string; full: string } {
	const date = value ? new Date(value) : new Date();
	const safeDate = Number.isFinite(date.getTime()) ? date : new Date();
	const today = new Date();
	const sameDay = safeDate.getFullYear() === today.getFullYear() && safeDate.getMonth() === today.getMonth() && safeDate.getDate() === today.getDate();

	return {
		short: sameDay ? displayTime(safeDate, { hour: "2-digit", minute: "2-digit" }) : displayDate(safeDate, { month: "short", day: "numeric" }),
		full: displayDateTime(safeDate),
	};
}

function pgpEncrypted(email: Email): boolean {
	const contentType = email.headers.find((header) => header.key === "content-type")?.value ?? "";
	return (
		/multipart\/encrypted|application\/pgp-encrypted/iu.test(contentType) ||
		email.attachments.some((attachment) => attachment.mimeType === "application/pgp-encrypted")
	);
}

function messageFolder(metadata: Pick<StoredMailMessageMetadata, "source" | "mailbox">): Folder {
	const mailbox = metadata.mailbox.toLowerCase();

	if (metadata.source === "local" && mailbox === "sent") {
		return "sent";
	}

	if (/(^|[/.])sent(?:[/.]|$)/u.test(mailbox)) return "sent";
	if (/(^|[/.])drafts?(?:[/.]|$)/u.test(mailbox)) return "drafts";
	if (/(^|[/.])archive(?:[/.]|$)/u.test(mailbox)) return "archive";
	if (/(^|[/.])(?:junk|spam)(?:[/.]|$)/u.test(mailbox)) return "junk";
	if (/(^|[/.])(?:trash|deleted)(?:[/.]|$)/u.test(mailbox)) return "trash";
	return "inbox";
}

const POSTAL_OPTIONS = {
	attachmentEncoding: "arraybuffer",
	maxNestingDepth: 64,
	maxHeadersSize: 2 * 1024 * 1024,
	maxRfc822NestingDepth: 5,
} as const;

const pgpStates = new Map<string, PgpState>();

function pgpCandidate(email: Email): boolean {
	const contentType = email.headers.find((header) => header.key === "content-type")?.value ?? "";
	return pgpEncrypted(email) || /multipart\/signed/iu.test(contentType) || /-----BEGIN PGP (?:SIGNED )?MESSAGE-----/u.test(email.text ?? "");
}

let remembered: { vault: UnlockedVault; attempt: Promise<void> } | undefined;

async function openRemembered(vault: UnlockedVault): Promise<void> {
	const serverUrl = state.auth.serverUrl;
	const key = await openPgpUnlockKey(serverUrl);

	if (!key || unlockedVault !== vault) {
		return;
	}

	if (await unlockKeyringWithKey(key)) {
		reopenLockedMail();
	} else if (keyring.protection === "locked") {
		await forgetOpenPgpUnlockKey(serverUrl);
	}
}

async function ensureKeyring(): Promise<boolean> {
	try {
		if (localMode()) {
			const id = local.mailbox?.account.id;

			if (!id) {
				return false;
			}

			await startStoredKeyring(await localKeyStore(id));
			return true;
		}

		const registration = state.auth.account?.vaultRegistration;
		const vault = unlockedVault;

		if (!vault || !registration) {
			return false;
		}

		const account = state.auth.account;
		await startKeyring(state.auth.serverUrl, vault, registration, account?.mode === "standard", account ? deviceKeys(account.id) : undefined);

		if (nativeApp && keyring.protection === "locked" && remembered?.vault !== vault) {
			remembered = { vault, attempt: openRemembered(vault).catch(() => undefined) };
		}

		if (remembered?.vault === vault) {
			await remembered.attempt;
		}

		return true;
	} catch {
		return false;
	}
}

async function openPgpMessage(id: string, raw: Uint8Array, outer: Email): Promise<Email> {
	const contentType = outer.headers.find((header) => header.key === "content-type")?.value ?? "";
	const certified = smimeCandidate(contentType);

	if (!certified && !pgpCandidate(outer)) {
		pgpStates.delete(id);
		return outer;
	}

	await ensureKeyring();
	const sent = outer.date ? new Date(outer.date) : undefined;
	const opened = certified
		? await openSmime({ raw, sender: outer.from?.address ?? "", ...(sent && !Number.isNaN(sent.valueOf()) && { date: sent }) })
		: await openProtected({
				raw,
				contentType,
				text: outer.text ?? "",
				attachments: outer.attachments.map((attachment) => ({ mimeType: attachment.mimeType, content: attachment.content })),
				sender: outer.from?.address ?? "",
			});

	if (!opened) {
		pgpStates.delete(id);
		return outer;
	}

	pgpStates.set(id, opened.state);

	if (opened.mime) {
		try {
			const inner = await parseMail(opened.mime, POSTAL_OPTIONS);
			const innerType = opened.state.kind === "decrypted" ? (inner.headers.find((header) => header.key === "content-type")?.value ?? "") : "";
			const protectedHeaders = /protected-headers\s*=\s*"?v1/iu.test(innerType);
			return {
				...outer,
				text: inner.text,
				html: inner.html,
				attachments: inner.attachments,
				...(protectedHeaders && inner.subject !== undefined && { subject: inner.subject }),
			};
		} finally {
			opened.mime.fill(0);
		}
	}

	if (opened.text !== undefined) {
		return {
			...outer,
			text: opened.text,
			html: undefined,
			attachments: outer.attachments.filter((item) => !/pgp-(?:encrypted|signature)/iu.test(item.mimeType)),
		};
	}

	if (certified) {
		return { ...outer, attachments: outer.attachments.filter((item) => !/^application\/(?:x-)?pkcs7-(?:mime|signature)$/iu.test(item.mimeType)) };
	}

	return opened.state.kind === "signed" ? { ...outer, attachments: outer.attachments.filter((item) => item.mimeType !== "application/pgp-signature") } : outer;
}

async function decryptVaultMail(id: string): Promise<{
	email: Email;
	metadata: StoredMailMessageMetadata;
	release: () => void;
}> {
	if (localMode()) {
		return openLocalMail(id);
	}

	if (!unlockedVault) {
		throw new Error(t("Vault is locked"));
	}

	const vault = unlockedVault;
	const kept = await hasStoredVaultObject(state.auth.serverUrl, id);
	const stored = await getVaultObject(state.auth.serverUrl, id, true);
	const plaintext = await decryptVaultObject(vault, stored.object).catch(async (error: unknown) => {
		if (!kept || isOffline()) {
			throw error;
		}

		return decryptVaultObject(vault, (await getVaultObject(state.auth.serverUrl, id)).object);
	});

	try {
		const decoded = decodeStoredMailMessage(plaintext);
		const outer = await parseMail(decoded.raw, POSTAL_OPTIONS);
		const email = await openPgpMessage(id, decoded.raw, outer);
		return {
			email,
			metadata: decoded.metadata,
			release: () => {
				eraseAttachments(email.attachments);

				if (email !== outer) {
					eraseAttachments(outer.attachments);
				}

				plaintext.fill(0);
			},
		};
	} catch (error) {
		plaintext.fill(0);
		throw error;
	}
}

function messageFromSummary(id: string, accountId: string, summary: MailSummary): MailMessage {
	const date = messageDate(summary.date ?? summary.internalDate);
	const attachments = summary.attachments.map((attachment) => ({ name: attachment.name || t("Attachment"), size: humanSize(attachment.size) }));
	const entry = mailboxEntries.get(id);
	const connected = connectedEntries.get(id);
	const flags = entry?.flags ?? connected?.flags ?? summary.flags;

	return {
		id,
		accountId,
		sender: summary.from?.name || summary.from?.address || t("Unknown sender"),
		senderAddress: summary.from?.address || t("Unknown address"),
		recipients: summary.to,
		cc: summary.cc,
		...(summary.replyTo && { replyTo: summary.replyTo }),
		...(summary.messageId && { messageId: summary.messageId }),
		...(summary.inReplyTo && { inReplyTo: summary.inReplyTo }),
		...(summary.references.length > 0 && { references: summary.references }),
		subject: summary.subject || t("No subject"),
		preview: summary.preview,
		body: [],
		time: date.short,
		date: date.full,
		...sortTimes(id, summary.messageId ?? undefined, Date.parse(summary.date ?? summary.internalDate ?? "") || 0),
		unread: !flags.includes("\\Seen"),
		starred: flags.includes("\\Flagged"),
		labels: labelKeywords(flags),
		encrypted: summary.encrypted,
		...(attachments[0] && { attachment: attachments[0], attachments }),
		folder: entry ? folderIdFor(entry.folder) : connected ? folderIdFor(connected.folder) : messageFolder(summary),
		...(entry && { indexed: true }),
		...(connected && { connected: true }),
		...(summary.analysis && { analysis: summary.analysis }),
	};
}

function summaryEntry(id: string, summary: MailSummary): MailboxEntry {
	return {
		id,
		folder: BUILT_IN_FOLDERS[messageFolder(summary)] ?? "INBOX",
		flags: summary.flags,
		internalDate: summary.internalDate ?? new Date().toISOString(),
		size: summary.rawSize,
	};
}

function rememberSummary(id: string, accountId: string, summary: MailSummary): void {
	messageCache.set(id, messageFromSummary(id, accountId, summary));
	vaultMetadata.set(id, summaryEntry(id, summary));
}

async function openSummaryCache(): Promise<SummaryCache | undefined> {
	const account = state.auth.account;

	if (demoMode || !unlockedVault || !account) {
		return undefined;
	}

	if (summaryCache?.keyId === unlockedVault.keyId) {
		return summaryCache;
	}

	summaryCache?.close();
	summaryCache = await currentSessionOnly(SummaryCache.open(account.id, unlockedVault.keyId, await deriveLocalStorageKey(unlockedVault, "message summaries")));
	return summaryCache;
}

async function encryptSummary(descriptor: VaultObjectRecord["descriptor"], summary: MailSummary): Promise<EncryptedVaultObject | undefined> {
	const registration = state.auth.account?.vaultRegistration;

	if (!registration) {
		return undefined;
	}

	const encoded = encodeMailSummary(summary);

	try {
		return await encryptVaultObject(registration, { ...descriptor, purpose: "summary" }, encoded);
	} finally {
		encoded.fill(0);
	}
}

function unsubscribeOptions(email: Email): MailMessage["unsubscribe"] {
	const header = (name: string) => email.headers.find((item) => item.key === name)?.value ?? "";
	const links = [...header("list-unsubscribe").matchAll(/<([^<>\s]{1,2048})>/gu)].map((match) => match[1]!);
	const https = links.find((link) => /^https:\/\//iu.test(link));
	const web = https ?? links.find((link) => /^http:\/\//iu.test(link));
	const mailto = links.find((link) => /^mailto:[^\s@]+@[^\s@]+/iu.test(link));
	const oneClick = https && /(?:^|[\s;])List-Unsubscribe=One-Click(?:$|[\s;])/iu.test(header("list-unsubscribe-post")) ? https : undefined;

	return oneClick || web || mailto ? { ...(oneClick && { oneClick }), ...(web && { web }), ...(mailto && { mailto }) } : undefined;
}

function fullMessageFrom(id: string, accountId: string, email: Email, metadata: StoredMailMessageMetadata): MailMessage {
	const summary = summarizeMail(email, metadata);
	const unsubscribe = unsubscribeOptions(email);
	const html = email.html && email.html.length <= 2 * 1024 * 1024 ? sanitizeMailHtml(resolveInlineMailImages(email.html, email.attachments)) : "";
	const calendarInvite = calendarInvitation(email);
	return {
		...messageFromSummary(id, accountId, summary),
		body: readableBody(email),
		...(html && { html }),
		...(calendarInvite && { calendarInvite }),
		...(unsubscribe && { unsubscribe }),
	};
}

async function backfillSummary(record: VaultObjectRecord): Promise<MailSummary> {
	const { email, metadata, release } = await decryptVaultMail(record.id);

	try {
		const summary = summarizeMail(email, metadata);
		rememberFull(fullMessageFrom(record.id, record.descriptor.accountId, email, metadata));
		const opened = pgpStates.get(record.id)?.kind;
		const encrypted = opened === "locked" || (opened === "decrypted" && serverReadsVault()) ? undefined : await encryptSummary(record.descriptor, summary);

		if (encrypted) {
			await putMessageSummary(state.auth.serverUrl, record.id, encrypted).catch(() => undefined);
		}

		return summary;
	} finally {
		release();
	}
}

function serverReadsVault(): boolean {
	return state.auth.account?.mode === "standard";
}

async function refreshPgpSummary(id: string, summary: MailSummary): Promise<void> {
	const record = pagedRecords.get(id) ?? searchRecords.get(id);
	const cached = messageCache.get(id);
	const attachments = summary.attachments.map((attachment) => ({ name: attachment.name || t("Attachment"), size: humanSize(attachment.size) }));
	const update = (item: MailMessage): MailMessage => {
		const { attachment: _attachment, attachments: _attachments, ...rest } = item;
		return { ...rest, subject: summary.subject || item.subject, preview: summary.preview, ...(attachments[0] && { attachment: attachments[0], attachments }) };
	};

	if (cached) {
		messageCache.set(id, update(cached));
	}

	state.messages = state.messages.map((item) => (item.id === id ? update(item) : item));
	await summaryCache?.putMany([[id, summary]]).catch(() => undefined);

	if (localMode()) {
		local.mailbox?.describe(id, summary.subject, summary.preview);
		return;
	}

	if (record && !serverReadsVault()) {
		const encrypted = await encryptSummary(record.descriptor, summary);

		if (encrypted) {
			await putMessageSummary(state.auth.serverUrl, id, encrypted).catch(() => undefined);
		}
	}
}

function rememberFull(message: MailMessage): void {
	fullMessages.delete(message.id);
	fullMessages.set(message.id, message);

	while (fullMessages.size > FULL_MESSAGE_CACHE) {
		const oldest = fullMessages.keys().next().value;

		if (oldest === undefined) {
			break;
		}

		fullMessages.delete(oldest);
	}
}

async function loadFullMessage(id: string): Promise<void> {
	const listed = state.messages.find((item) => item.id === id);

	if (!listed || fullMessages.has(id) || loadingMessages.has(id)) {
		return;
	}

	loadingMessages.add(id);

	try {
		const { email, metadata, release } = await decryptVaultMail(id);

		try {
			const full = fullMessageFrom(id, listed.accountId, email, metadata);
			rememberFull(full);

			if (pgpStates.get(id)?.kind === "decrypted" && (listed.subject !== full.subject || listed.preview !== full.preview)) {
				await refreshPgpSummary(id, summarizeMail(email, metadata));
			}
		} finally {
			release();
		}
	} catch (error) {
		messageErrors.set(id, error instanceof Error ? error.message : t("The message could not be opened"));
	} finally {
		loadingMessages.delete(id);
	}

	if (state.selectedId === id || threadView.expanded.has(id)) {
		render();
	}
}

function publishMessages(records: VaultObjectRecord[]): void {
	state.messages = records
		.map((record) => messageCache.get(record.id))
		.filter((message): message is MailMessage => message !== undefined)
		.sort((left, right) => (right.sortTime ?? 0) - (left.sortTime ?? 0));

	if (state.selectedId && !state.messages.some((message) => message.id === state.selectedId) && state.sync.status !== "syncing") {
		state.selectedId = "";
	}

	selectPending();
}

async function loadVaultMessages(records: VaultObjectRecord[], onProgress?: () => void): Promise<number> {
	rangeRecords = records;
	const listed = new Set(records.map((record) => record.id));
	const extras = [...searchRecords.values()].filter((record) => !listed.has(record.id));
	extraIds = new Set(extras.map((record) => record.id));
	const messageRecords = [...records, ...extras].filter((record) => record.descriptor.purpose === "message");
	const known = new Set(messageRecords.map((record) => record.id));
	let failed = 0;

	for (const id of [...messageCache.keys()]) {
		if (!known.has(id)) {
			messageCache.delete(id);
			vaultMetadata.delete(id);
			fullMessages.delete(id);
		}
	}

	const cache = await openSummaryCache().catch(() => undefined);
	const missing = messageRecords.filter((record) => !messageCache.has(record.id));
	const cached =
		(await currentSessionOnly(cache?.getMany(missing.map((record) => record.id)).catch(() => undefined) ?? Promise.resolve(undefined))) ??
		new Map<string, MailSummary>();

	for (const record of missing) {
		const summary = cached.get(record.id);

		if (summary) {
			rememberSummary(record.id, record.descriptor.accountId, summary);
		}
	}

	const remaining = missing
		.filter((record) => !messageCache.has(record.id))
		.sort((left, right) => Number(folderOf(right.id) === state.folder) - Number(folderOf(left.id) === state.folder));
	const backfill: VaultObjectRecord[] = [];
	publishMessages(messageRecords);
	onProgress?.();

	for (let start = 0; start < remaining.length; start += SUMMARY_BATCH) {
		const batch = remaining.slice(start, start + SUMMARY_BATCH);
		const fetched: Array<[string, MailSummary]> = [];

		try {
			const summaries = await fetchSummaries(
				state.auth.serverUrl,
				batch.map((record) => record.id),
			);
			await Promise.all(
				batch.map(async (record) => {
					const encrypted = summaries[record.id];

					if (!encrypted || !unlockedVault) {
						backfill.push(record);
						return;
					}

					try {
						const plaintext = await decryptVaultObject(unlockedVault, encrypted);
						const summary = decodeMailSummary(plaintext);
						plaintext.fill(0);
						rememberSummary(record.id, record.descriptor.accountId, summary);
						fetched.push([record.id, summary]);
					} catch {
						backfill.push(record);
					}
				}),
			);
		} catch {
			backfill.push(...batch);
		}

		await cache?.putMany(fetched).catch(() => undefined);
		publishMessages(messageRecords);
		onProgress?.();
	}

	let next = 0;
	const workers = Array.from({ length: BACKFILL_WORKERS }, async () => {
		while (next < backfill.length) {
			const record = backfill[next];
			next += 1;

			if (!record) {
				continue;
			}

			try {
				const summary = await backfillSummary(record);
				rememberSummary(record.id, record.descriptor.accountId, summary);
				await cache?.putMany([[record.id, summary]]).catch(() => undefined);
			} catch {
				failed += 1;
			}

			if (next % 10 === 0) {
				publishMessages(messageRecords);
				onProgress?.();
			}
		}
	});
	await Promise.all(workers);
	publishMessages(messageRecords);
	return failed;
}

function folderOf(id: string): string | undefined {
	const entry = mailboxEntries.get(id);
	return entry ? folderIdFor(entry.folder) : undefined;
}

function nativeAccountId(): string {
	return state.auth.account ? `native:${state.auth.account.id}` : "";
}

function loadedRecords(): VaultObjectRecord[] {
	const records = new Map(otherAccountRecords.map((record) => [record.id, record]));

	for (const [id, record] of pagedRecords) {
		records.set(id, record);
	}

	return [...records.values()];
}

function forgetPages(): void {
	mailboxEntries.clear();
	pagedRecords.clear();
	otherAccountRecords = [];
	connectedEntries.clear();
	folderPages.clear();
	folderTotals.clear();
	starredTotals = null;
}

function applyOverview(overview: MailboxOverview): void {
	folderTotals.clear();

	for (const folder of overview.folders) {
		folderTotals.set(folderIdFor(folder.name), { total: folder.total, unread: folder.unread });
	}

	state.customFolders = overview.folders.map((folder) => folder.name).filter((name) => !(name.toLowerCase() in BUILT_IN_FOLDERS));
	setServerLabels(overview.labels ?? []);
	starredTotals = overview.starred ?? null;
}

function nativeFolderCount(folder: string, unreadOnly: boolean): number | null {
	if (folderTotals.size === 0 || state.auth.stage !== "ready") {
		return null;
	}

	const totals = folderTotals.get(folder) ?? { total: 0, unread: 0 };
	const native = nativeAccountId();
	let count = unreadOnly ? totals.unread : totals.total;

	for (const message of rangedMessages()) {
		const entry = message.accountId === native ? mailboxEntries.get(message.id) : undefined;

		if (!entry) {
			continue;
		}

		const before = folderIdFor(entry.folder) === folder && (!unreadOnly || !entry.flags.includes("\\Seen"));
		const now = message.folder === folder && (!unreadOnly || message.unread);
		count += Number(now) - Number(before);
	}

	return Math.max(0, count);
}

function labelCount(accountIds: string[], keyword: string, unreadOnly: boolean): number {
	const native = nativeAccountId();
	const counted = (folder: string, labels: readonly string[], unread: boolean) =>
		folder !== "trash" && folder !== "junk" && labels.includes(keyword) && (!unreadOnly || unread);
	const summary =
		state.auth.stage === "ready" && accountIds.includes(native) && folderTotals.size > 0
			? labelState.items.find((item) => item.keyword === keyword)
			: undefined;
	let count = summary ? (unreadOnly ? summary.unread : summary.total) : 0;

	for (const message of rangedMessages()) {
		if (!accountIds.includes(message.accountId)) {
			continue;
		}

		const now = counted(message.folder, message.labels ?? [], message.unread);

		if (summary && message.accountId === native) {
			const entry = mailboxEntries.get(message.id);

			if (entry) {
				count += Number(now) - Number(counted(folderIdFor(entry.folder), labelKeywords(entry.flags), !entry.flags.includes("\\Seen")));
			}
		} else {
			count += Number(now);
		}
	}

	return Math.max(0, count);
}

function starredCount(accountIds: string[], unreadOnly: boolean): number {
	const native = nativeAccountId();
	const counted = (folder: string, starred: boolean, unread: boolean) => folder !== "trash" && folder !== "junk" && starred && (!unreadOnly || unread);
	const summary = state.auth.stage === "ready" && accountIds.includes(native) && folderTotals.size > 0 ? starredTotals : null;
	let count = summary ? (unreadOnly ? summary.unread : summary.total) : 0;

	for (const message of rangedMessages()) {
		if (!accountIds.includes(message.accountId)) {
			continue;
		}

		const now = counted(message.folder, message.starred, message.unread);

		if (summary && message.accountId === native) {
			const entry = mailboxEntries.get(message.id);

			if (entry) {
				count += Number(now) - Number(counted(folderIdFor(entry.folder), entry.flags.includes("\\Flagged"), !entry.flags.includes("\\Seen")));
			}
		} else {
			count += Number(now);
		}
	}

	return Math.max(0, count);
}

function folderCount(accountIds: string[], folder: string, unreadOnly: boolean): number {
	if (folder === STARRED_VIEW) {
		return starredCount(accountIds, unreadOnly);
	}

	const keyword = labelView(folder);

	if (keyword) {
		return labelCount(accountIds, keyword, unreadOnly);
	}

	const native = nativeAccountId();
	const server = accountIds.includes(native) ? nativeFolderCount(folder, unreadOnly) : null;
	return (
		(server ?? 0) +
		rangedMessages().filter(
			(message) =>
				accountIds.includes(message.accountId) &&
				(server === null || message.accountId !== native) &&
				message.folder === folder &&
				(!unreadOnly || message.unread),
		).length
	);
}

async function loadFolderPage(folder: string, more = false): Promise<boolean> {
	if (state.auth.stage !== "ready" || !state.auth.account) {
		return false;
	}

	const keyword = labelView(folder);
	const name = pageKey(folder);
	const known = folderPages.get(name);

	if (more && !known?.next) {
		return false;
	}

	const changes = localChanges;
	const selector = folder === STARRED_VIEW ? ({ view: "starred" } as const) : keyword ? { label: keyword } : name;
	const page = await getMailboxPage(state.auth.serverUrl, selector, selectedRange(), more ? (known?.next ?? null) : null);

	if (!more && localChanges !== changes) {
		return false;
	}

	if (!more && !crossFolderView(folder)) {
		const listed = new Set(page.messages.map((entry) => entry.id));
		const oldest = page.next === null ? "" : (page.messages.at(-1)?.internalDate ?? "");

		for (const [id, entry] of mailboxEntries) {
			if (folderIdFor(entry.folder) === folder && !listed.has(id) && entry.internalDate >= oldest) {
				mailboxEntries.delete(id);
				pagedRecords.delete(id);
			}
		}
	}

	for (const entry of page.messages) {
		mailboxEntries.set(entry.id, entry);
	}

	for (const record of page.records) {
		pagedRecords.set(record.id, record);
	}

	folderPages.set(name, !more && known && known.pages > 1 ? known : { next: page.next, pages: (more ? (known?.pages ?? 0) : 0) + 1 });
	return true;
}

async function fileUnindexed(overview: MailboxOverview, range: DateRange): Promise<MailboxOverview> {
	let current = overview;

	for (let round = 0; round < 50 && current.unindexed.length > 0; round += 1) {
		for (const record of current.unindexed) {
			pagedRecords.set(record.id, record);
		}

		await loadVaultMessages(loadedRecords());
		const reportable = current.unindexed.map((record) => vaultMetadata.get(record.id)).filter((entry): entry is MailboxEntry => entry !== undefined);

		if (reportable.length === 0) {
			break;
		}

		for (let start = 0; start < reportable.length; start += 100) {
			await indexMailboxMessages(state.auth.serverUrl, reportable.slice(start, start + 100));
		}

		current = await getMailboxOverview(state.auth.serverUrl, range);
	}

	return current;
}

function applyEntries(): void {
	state.messages = state.messages.map((message) => {
		const entry = mailboxEntries.get(message.id) ?? connectedEntries.get(message.id);

		if (!entry) {
			return message;
		}

		const updated: MailMessage = {
			...message,
			folder: folderIdFor(entry.folder),
			unread: !entry.flags.includes("\\Seen"),
			starred: entry.flags.includes("\\Flagged"),
			labels: labelKeywords(entry.flags),
			...(mailboxEntries.has(message.id) ? { indexed: true } : { connected: true }),
		};
		messageCache.set(message.id, updated);
		return updated;
	});
	overlayQueued();
}

async function refreshMailbox(full: boolean, onProgress?: () => void): Promise<number> {
	const range = selectedRange();
	const changes = localChanges;
	const accountId = state.auth.account?.id;
	const [overview, others, storage, connected, reminders] = await Promise.all([
		getMailboxOverview(state.auth.serverUrl, range),
		listVaultObjects(state.auth.serverUrl, range, true),
		getMailboxStorageUsage(state.auth.serverUrl).catch(() => null),
		getConnectedMessages(state.auth.serverUrl).catch(() => null),
		remindersAvailable() ? mailReminders(state.auth.serverUrl).catch(() => null) : Promise.resolve(null),
	]);
	if (state.auth.account?.id === accountId) state.sync.storage = storage;

	if (full) {
		forgetPages();
	}

	otherAccountRecords = others;

	if (connected) {
		connectedEntries.clear();
		connected.forEach((entry) => connectedEntries.set(entry.id, entry));
	}

	const followUpsDue = reminders?.followUps.some((item) => item.dueAt !== null) ?? false;
	await Promise.all([
		loadFolderPage(state.folder),
		(conversationViewEnabled() || (followUpsDue && state.folder === "inbox")) && state.folder !== "sent" ? loadFolderPage("sent").catch(() => false) : false,
	]);
	const filed = await fileUnindexed(overview, range);
	const records = loadedRecords();
	state.sync.objectCount = records.filter((record) => record.descriptor.purpose === "message").length;
	const failed = await loadVaultMessages(records, onProgress);

	if (full || localChanges === changes) {
		applyOverview(filed);
		applyEntries();
	}

	if (reminders) {
		await applyReminders(reminders);
	}

	void openEncryptedSummaries();
	void loadSmime();
	return failed;
}

let openingEncrypted = false;

async function openEncryptedSummaries(): Promise<void> {
	if (openingEncrypted || (serverless() && !localMode()) || !(await ensureKeyring()) || (keyring.own.length === 0 && keyring.smime.length === 0)) {
		return;
	}

	openingEncrypted = true;

	try {
		const waiting = state.messages.filter((item) => item.encrypted && item.subject === "..." && !pgpStates.has(item.id)).slice(0, 25);

		for (const item of waiting) {
			await loadFullMessage(item.id);
		}

		if (waiting.length > 0) {
			render();
		}
	} finally {
		openingEncrypted = false;
	}
}

async function openFolder(folder: string): Promise<void> {
	if (localMode()) {
		if (crossFolderView(folder)) {
			render();
			return;
		}

		await openLocalFolder(folder);
		return;
	}

	if (state.auth.stage !== "ready" || !unlockedVault) {
		return;
	}

	pageLoading = folder;
	render();

	try {
		if (await loadFolderPage(folder)) {
			await loadVaultMessages(loadedRecords());
			applyEntries();
			await matchLoadedFollowUps();
		}
	} catch {
		if (isOffline()) {
			notKeptOffline.add(folder);
		} else {
			state.sync.error = t("This folder could not be loaded");
		}
	} finally {
		pageLoading = "";
	}

	render();
}

async function loadOlderMessages(): Promise<void> {
	if (pageLoading) {
		return;
	}

	if (localMode()) {
		await openLocalFolder(state.folder, true);
		return;
	}

	pageLoading = state.folder;
	render();

	try {
		if (await loadFolderPage(state.folder, true)) {
			await loadVaultMessages(loadedRecords());
			applyEntries();
			await matchLoadedFollowUps();
			state.listLimit += 200;
		}
	} catch {
		state.sync.error = t("Older messages could not be loaded");
	} finally {
		pageLoading = "";
	}

	render();
}

async function restoreSession(): Promise<void> {
	const slot = activeMailboxSlot();
	const saved = savedMailboxes().find((mailbox) => mailbox.slot === slot);
	const adding = addingMailbox();
	const serverOf = saved ?? savedMailboxes().find((mailbox) => mailbox.slot === adding?.from);
	setSessionSlot(slot);
	state.auth.serverUrl = normalizeServerUrl(serverOf?.serverUrl ?? state.auth.serverUrl);
	const returned = singleSignOn.returned;
	singleSignOn.returned = null;

	if (returned?.handoff) {
		await finishSsoSignIn(returned.handoff);
		return;
	}

	if (adding) {
		state.auth.stage = "login";
		render();
		return;
	}

	if (saved?.kind === "imap") {
		await openLocal(saved);
		return;
	}

	const kept = saved?.accountId ? await currentSessionOnly(loadOfflineAccount(state.auth.serverUrl, slot, saved.accountId)) : null;

	try {
		const account = kept ? await reachAccount(state.auth.serverUrl, 8000) : await currentAccount(state.auth.serverUrl);

		if (account) {
			rememberActiveMailbox(account);
			state.auth.account = account;
			state.auth.email = account.email;
			state.auth.stage = "unlock";

			const keptVault = keptVaults.get(slot);

			if (account.mode === "standard") {
				await openStandardVault(account);
			} else if (keptVault && keptVault.keyId === account.vaultRegistration.keyId && keepUnlocked()) {
				keptVaults.delete(slot);
				unlockedVault = keptVault;
				state.messages = [];
				state.selectedId = "";
				state.auth.stage = "ready";
				void synchronizeVaultIndex();
			}
		} else if (saved?.shared) {
			const remaining = forgetMailbox(slot);
			await forgetSessionToken(state.auth.serverUrl, slot);

			if (remaining[0]) {
				void switchMailbox(remaining[0].slot);
				return;
			}

			state.auth.stage = "login";
			state.auth.email = "";
		} else {
			if (kept) {
				void destroyOfflineCopy(state.auth.serverUrl, slot, kept.account.id);
				dropUnusedShell(kept.account.id);
			}

			state.auth.stage = "login";
			state.auth.email = saved?.email ?? "";
		}
	} catch (error) {
		if (kept && error instanceof UnreachableError && (await openKeptMailbox(slot, kept))) {
			render();
			return;
		}

		state.auth.stage = "login";
		state.auth.email = saved?.email ?? "";
		state.auth.error = t("RabbitMail Server could not be reached. Check its address or open the demo.");
	}

	render();
}

async function openKeptMailbox(slot: string, kept: OfflineAccount): Promise<boolean> {
	if (kept.account.mode === "standard" && !kept.vaultKey) {
		return false;
	}

	setOffline(true);
	selectMailbox(slot);
	restoreAccountFilter(kept.account.id);
	state.auth.account = kept.account;
	state.auth.email = kept.account.email;
	state.auth.stage = "unlock";

	if (kept.account.mode === "standard") {
		try {
			await openStandardVault(kept.account, kept.vaultKey);
		} catch {
			setOffline(false);
			return false;
		}
	}

	return true;
}

function offlineAvailable(): boolean {
	return !demoMode && !serverless() && Boolean(state.auth.account) && !sharedAccess() && typeof indexedDB !== "undefined";
}

function closeOfflineCopy(): void {
	clearInterval(offlineRefresh);
	clearTimeout(keptRefresh);
	useOfflineSource(null);
	offlineCopy?.close();
	offlineCopy = undefined;
	offlineDownload.run += 1;
	offlineDownload.done = 0;
	offlineDownload.wanted = 0;
	notKeptOffline.clear();
	queued = [];
	flushing = undefined;
}

async function openOfflineCopy(): Promise<void> {
	const account = state.auth.account;
	const vault = unlockedVault;

	if (!account || !vault || !offlineAvailable() || !offlineKept(account.id)) {
		closeOfflineCopy();
		return;
	}

	if (offlineCopy?.accountId === account.id && offlineCopy.keyId === vault.keyId) {
		return;
	}

	closeOfflineCopy();
	const source = { serverUrl: state.auth.serverUrl, slot: sessionSlot(), accountId: account.id, keyId: vault.keyId };
	const [key, nameKey] = await Promise.all([deriveLocalStorageKey(vault, "offline copy"), deriveLocalStorageKey(vault, "offline copy names")]);
	const copy = await OfflineCopy.open(source, key, nameKey);

	if (state.auth.account !== account || unlockedVault !== vault || offlineCopy) {
		copy?.close();
		return;
	}

	offlineCopy = copy;
	useOfflineSource(copy ?? null);

	if (copy) {
		offlineRefresh = setInterval(() => void downloadForOffline(true), OFFLINE_REFRESH_MS);
		queued = sortQueued((await copy.queued().catch(() => [])).map(parseQueued).filter((change): change is QueuedChange => change !== null));
	}

	if (copy && !isOffline()) {
		void keepShell();
		void navigator.storage?.persist?.().catch(() => false);
		void saveOfflineAccount(source.serverUrl, source.slot, { account, ...(account.mode === "standard" && standardVaultKey && { vaultKey: standardVaultKey }) });
	}
}

async function changeOfflineKept(accountId: string, kept: boolean): Promise<void> {
	if (!kept && !(await keepQueuedOrConfirm(t("Remove the copy and lose what waits for the server?"), t("Remove the copy")))) {
		render();
		return;
	}

	keepOffline(accountId, kept);

	if (kept) {
		await synchronizeVaultIndex();
	} else {
		const slot = sessionSlot();
		closeOfflineCopy();
		await destroyOfflineCopy(state.auth.serverUrl, slot, accountId);
		dropUnusedShell(accountId);
	}

	render();
}

function unreachable(error: unknown): boolean {
	return error instanceof Error && error.message === UNREACHABLE;
}

function waitingChanges(): QueuedChange[] {
	return queued.filter((change) => !(change.kind === "send" && change.failed));
}

function failedSends(): QueuedSend[] {
	return queued.filter((change): change is QueuedSend => change.kind === "send" && change.failed !== undefined);
}

function queueing(): boolean {
	return offlineCopy !== undefined && (isOffline() || waitingChanges().length > 0);
}

function composeKey(compose: ComposeState): string {
	const known = composeKeys.get(compose);

	if (known) {
		return known;
	}

	const key = crypto.randomUUID();
	composeKeys.set(compose, key);
	return key;
}

async function enqueue(change: QueuedChange): Promise<void> {
	const copy = offlineCopy;

	if (!copy) {
		throw new Error(UNREACHABLE);
	}

	if (queued.length >= MAX_QUEUED_CHANGES) {
		applyEntries();
		throw new Error(t("Too many changes are waiting for RabbitMail Server. Connect before making more"));
	}

	await copy.queue(change.id, JSON.stringify(change));

	if (offlineCopy !== copy) {
		return;
	}

	queued.push(change);

	if (!isOffline()) {
		void flushQueue();
	}
}

async function dequeue(id: string): Promise<void> {
	queued = queued.filter((change) => change.id !== id);
	await offlineCopy?.unqueue(id);
}

function refreshKeptSoon(): void {
	if (!offlineCopy) {
		return;
	}

	clearTimeout(keptRefresh);
	keptRefresh = setTimeout(() => void refreshKept(), KEPT_REFRESH_DELAY_MS);
}

async function refreshKept(): Promise<void> {
	if (!offlineCopy || isOffline() || waitingChanges().length > 0) {
		return;
	}

	if (changesInFlight > 0) {
		refreshKeptSoon();
		return;
	}

	await refreshQuietly();
	await downloadForOffline(true);
}

async function serverChange(change: () => QueuedChange, work: () => Promise<unknown>): Promise<void> {
	if (!queueing()) {
		changesInFlight += 1;

		try {
			await work();
			refreshKeptSoon();
			return;
		} catch (error) {
			if (!offlineCopy || !isOffline() || !unreachable(error)) {
				throw error;
			}
		} finally {
			changesInFlight -= 1;
		}
	}

	await enqueue(change());
}

async function deliverQueued(change: QueuedChange): Promise<void> {
	const server = state.auth.serverUrl;

	if (change.kind === "flags") {
		await (change.scope === "connected" ? changeConnectedFlags : changeMailboxFlags)(server, change.ids, change.add, change.remove);
		return;
	}

	if (change.kind === "move") {
		await (change.scope === "connected" ? moveConnectedMessages : moveMailboxMessages)(server, change.ids, change.folder);
		return;
	}

	if (change.kind === "draft") {
		if (state.compose.open && !state.compose.sent && composeKeys.get(state.compose) === change.compose) {
			state.compose.dirty = true;
			return;
		}

		await saveDraft(server, change.draft as Parameters<typeof saveDraft>[1]);
		return;
	}

	const message = change.message as unknown as Parameters<typeof sendQueuedMail>[1];
	const result = await sendQueuedMail(server, message, change.key);

	if (change.draftId) {
		await deleteMailboxMessages(server, [change.draftId]).catch(() => undefined);
	}

	if (!result && change.remindDays) {
		toast(t("A message written offline was sent, but its reply reminder could not be set"), "error");
	}

	if (result && change.remindDays && remindersAvailable()) {
		const at = new Date(Date.now() + change.remindDays * 24 * 60 * 60_000);
		await hashMessageIds([result.messageId])
			.then(async () => applyReminders(await setFollowUp(server, result.messageId, at)))
			.catch(() => undefined);
	}

	await clearAnsweredFollowUps([message.inReplyTo ?? "", ...(message.references ?? [])].filter(Boolean)).catch(() => undefined);
}

function flushQueue(): Promise<void> {
	const copy = offlineCopy;

	if (!copy) {
		return Promise.resolve();
	}

	if (flushing?.copy === copy) {
		return flushing.work;
	}

	const work = (async () => {
		let failures = 0;
		let delivered = 0;
		await Promise.resolve();

		while (offlineCopy === copy && !isOffline()) {
			const change = waitingChanges()[0];

			if (!change) {
				break;
			}

			try {
				await deliverQueued(change);
			} catch (error) {
				if (offlineCopy !== copy || isOffline() || unreachable(error) || (error instanceof ApiError && [401, 409, 429, 502, 503, 504].includes(error.status))) {
					break;
				}

				if (change.kind === "send") {
					const failed: QueuedSend = { ...change, failed: error instanceof Error ? error.message : t("The message could not be sent") };
					queued = queued.map((item) => (item.id === change.id ? failed : item));
					await copy.queue(failed.id, JSON.stringify(failed)).catch(() => undefined);
					failures += 1;
					continue;
				}
			}

			await dequeue(change.id);
			delivered += 1;
		}

		if (flushing?.copy === copy) {
			flushing = undefined;
		}

		if (delivered > 0) {
			refreshKeptSoon();
		}

		if (offlineCopy === copy && !isOffline() && waitingChanges().length > 0) {
			setTimeout(() => void flushQueue(), 30_000);
		}

		if (failures > 0) {
			toast(
				failures === 1
					? t("A message written offline could not be sent. Open the status below the folders to change or remove it")
					: t("{failures} messages written offline could not be sent. Open the status below the folders to change or remove them", { failures }),
				"error",
			);
		}

		if (state.compose.open && state.compose.dirty && !state.compose.sent && !localMode()) {
			void saveComposeDraft();
		}

		render();
	})();
	flushing = { copy, work };
	return work;
}

function overlayQueued(): void {
	const affected = queuedMessageIds(queued);

	if (affected.size === 0) {
		return;
	}

	state.messages = state.messages.map((message) => {
		if (!affected.has(message.id)) {
			return message;
		}

		const updated = applyQueued(message.id, message, queued, folderIdFor);

		if (messageCache.has(message.id)) {
			messageCache.set(message.id, updated);
		}

		return updated;
	});
}

function dropUnusedShell(leaving: string): void {
	if (!savedMailboxes().some((mailbox) => mailbox.accountId && mailbox.accountId !== leaving && offlineKept(mailbox.accountId))) {
		void dropShell();
	}
}

function offlineFolders(): string[] {
	return ["inbox", "sent", "drafts", "archive", "snoozed", ...state.customFolders.map((name) => `custom:${name}`), STARRED_VIEW];
}

async function loadFoldersForOffline(limit: number, fresh: boolean, current: () => boolean): Promise<void> {
	let added = false;

	for (const folder of offlineFolders()) {
		const name = pageKey(folder);

		try {
			let loaded = (folderPages.has(name) && (!fresh || folder === state.folder)) || (await loadFolderPage(folder));
			added ||= loaded;

			while (loaded && current() && folderPages.get(name)?.next && (folderPages.get(name)?.pages ?? 0) * 200 < limit) {
				loaded = await loadFolderPage(folder, true);
			}
		} catch {
			continue;
		}

		if (!current()) {
			return;
		}
	}

	if (added) {
		await loadVaultMessages(loadedRecords());
		applyEntries();
		render();
	}
}

async function downloadForOffline(fresh = false): Promise<void> {
	const copy = offlineCopy;
	const account = state.auth.account;

	if (!copy || !account || isOffline() || state.auth.stage !== "ready" || (fresh && (offlineDownload.wanted > offlineDownload.done || pageLoading))) {
		return;
	}

	const run = ++offlineDownload.run;
	const current = () => run === offlineDownload.run && offlineCopy === copy && state.auth.account === account && !isOffline();
	const limit = offlineMessages(account.id);

	if (limit > 0) {
		await loadFoldersForOffline(limit, fresh, current);
	}

	if (!current()) {
		return;
	}

	const listed = [...mailboxEntries.values()]
		.filter((entry) => pagedRecords.get(entry.id)?.descriptor.purpose === "message")
		.sort((left, right) => (left.internalDate < right.internalDate ? 1 : left.internalDate > right.internalDate ? -1 : 0))
		.slice(0, limit);
	offlineDownload.wanted = listed.length;
	offlineDownload.done = 0;
	const waiting: string[] = [];

	for (const entry of listed) {
		if (await hasStoredVaultObject(copy.serverUrl, entry.id)) {
			offlineDownload.done += 1;
		} else if ((pagedRecords.get(entry.id)?.plaintextSize ?? 0) <= OFFLINE_DOWNLOAD_MAX_BYTES) {
			waiting.push(entry.id);
		} else {
			offlineDownload.wanted -= 1;
		}
	}

	showOfflineProgress();

	for (const id of waiting) {
		if (!current()) {
			return;
		}

		await getVaultObject(copy.serverUrl, id).catch(() => undefined);

		if (!current()) {
			return;
		}

		offlineDownload.done += 1;
		showOfflineProgress();
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
}

function offlineProgressText(): string {
	if (!offlineCopy) {
		return "";
	}

	const kept = nativeApp
		? t("{bytes} kept on this device", { bytes: humanSize(offlineCopy.bytes) })
		: t("{bytes} kept on this browser", { bytes: humanSize(offlineCopy.bytes) });
	return offlineDownload.wanted > offlineDownload.done
		? t("{kept}. Downloading message {done} of {wanted}", { kept, done: offlineDownload.done + 1, wanted: offlineDownload.wanted })
		: kept;
}

function showOfflineProgress(): void {
	const element = root.querySelector<HTMLElement>("[data-offline-progress]");

	if (element) {
		element.textContent = offlineProgressText();
	}
}

let offlineProbe: ReturnType<typeof setInterval> | undefined;
let offlineProbing = false;

async function probeServer(): Promise<void> {
	const account = state.auth.account;

	if (offlineProbing || !isOffline() || !account || serverless()) {
		return;
	}

	offlineProbing = true;

	try {
		const reached = await currentSessionOnly(reachAccount(state.auth.serverUrl, 8000));

		if (reached?.id === account.id) {
			setOffline(false);
		} else if (reached === null) {
			void switchMailbox(sessionSlot());
		}
	} catch {
		return;
	} finally {
		offlineProbing = false;
	}
}

let resuming = false;
let resumeAgain = false;

async function resumeAfterOffline(): Promise<void> {
	if (resuming) {
		resumeAgain = true;
		return;
	}

	resuming = true;

	try {
		do {
			resumeAgain = false;

			if (isOffline() || state.auth.stage !== "ready" || !unlockedVault || serverless()) {
				break;
			}

			await synchronizeVaultIndex();
		} while (resumeAgain);
	} finally {
		resuming = false;
	}
}

onConnectionChange(() => {
	clearInterval(offlineProbe);

	if (isOffline()) {
		offlineProbe = setInterval(() => void probeServer(), 15_000);
	} else {
		notKeptOffline.clear();
		void resumeAfterOffline();
	}

	queueMicrotask(render);
});

if (typeof window !== "undefined") {
	window.addEventListener("online", () => void probeServer());
}

const otherMailboxUnread = new Map<string, number | null>();
let otherMailboxesRefreshing = false;
let otherMailboxesStale = false;

function rememberActiveMailbox(account: ServerAccount): void {
	const slot = sessionSlot();
	const replaced = rememberMailbox({
		slot,
		serverUrl: state.auth.serverUrl,
		email: account.email,
		accountId: account.id,
		...(account.shared && { shared: true }),
	});
	selectMailbox(slot);
	restoreAccountFilter(account.id);
	loadServerVersion();

	if (!account.shared) {
		void refreshPush(state.auth.serverUrl, slot).catch(() => undefined);
	}

	for (const mailbox of replaced) {
		otherMailboxUnread.delete(mailbox.slot);
		void logout(mailbox.serverUrl, mailbox.slot).catch(() => undefined);
	}
}

let appBadgeTimer: ReturnType<typeof setTimeout> | undefined;
let appBadgeSent: { counts: UnreadCounts; seen: string | null } | null = null;
let appBadgeStored: UnreadCounts | null = null;

function scheduleAppBadge(): void {
	clearTimeout(appBadgeTimer);
	appBadgeTimer = setTimeout(() => void syncAppBadge(), 400);
}

function currentInboxUnread(): number | null {
	if (localMode()) {
		return local.mailbox?.count("inbox", true) ?? null;
	}

	return nativeAccountView() ? nativeFolderCount("inbox", true) : null;
}

async function syncAppBadge(): Promise<void> {
	const mailboxes = savedMailboxes();

	if (demoMode || (state.auth.stage !== "ready" && !localMode() && mailboxes.length > 0)) {
		return;
	}

	appBadgeStored ??= await readUnread();
	const stored = appBadgeStored;
	const current = sessionSlot();
	const counts: UnreadCounts = {};

	for (const mailbox of mailboxes) {
		const known = mailbox.slot === current ? currentInboxUnread() : otherMailboxUnread.get(mailbox.slot);
		const value = typeof known === "number" ? known : stored[mailbox.email];

		if (value !== undefined) {
			counts[mailbox.email] = value;
		}
	}

	const seen = document.visibilityState === "visible" ? (mailboxes.find((mailbox) => mailbox.slot === current)?.email ?? null) : null;

	if (appBadgeSent && appBadgeSent.seen === seen && sameUnread(appBadgeSent.counts, counts)) {
		return;
	}

	appBadgeSent = { counts, seen };

	if (!sameUnread(stored, counts)) {
		appBadgeStored = counts;
		await writeUnread(counts);
	}

	await showBadge(navigator as Navigator & BadgeNavigator, counts);
	await setAndroidBadge(counts, seen, mailboxes.length === 0);

	if (seen) {
		await closeMailNotifications(seen);
	}
}

function appBadgeVisibility(): void {
	appBadgeSent = null;
	appBadgeStored = null;
	scheduleAppBadge();
}

function otherMailboxes() {
	return savedMailboxes().filter((mailbox) => mailbox.slot !== sessionSlot());
}

function keepUnlocked(): boolean {
	return localStorage.getItem(KEEP_UNLOCKED_KEY) === "on";
}

function unifiedMailboxes(): SavedMailbox[] {
	return savedMailboxes().filter((mailbox) => !mailbox.shared);
}

function unifiedAvailable(): boolean {
	return !demoMode && (state.auth.stage === "ready" || localMode()) && unifiedMailboxes().length > 1;
}

function unifiedShown(): boolean {
	return unifiedOn && unifiedAvailable() && state.view === "mail" && state.folder === "inbox";
}

function setUnified(on: boolean): void {
	if (unifiedOn === on) {
		return;
	}

	unifiedOn = on;

	if (on) {
		localStorage.setItem(UNIFIED_KEY, "on");
	} else {
		localStorage.removeItem(UNIFIED_KEY);
		pendingOpen = null;
	}
}

function unifiedChanged(): void {
	if (unifiedOn) {
		screenStale = true;
		catchUp();
	}
}

function syncUnified(): void {
	if (!unifiedOn || demoMode) {
		if (unifiedSession) {
			unified.close();
			clearInterval(unifiedTimer);
			unifiedSession = "";
		}

		return;
	}

	if (state.auth.stage !== "ready" && !localMode()) {
		return;
	}

	const mailboxes = unifiedMailboxes();
	const key = `${sessionSlot()}|${mailboxes.map((mailbox) => `${mailbox.slot}:${mailbox.email}`).join(",")}`;

	if (key === unifiedSession) {
		return;
	}

	unifiedSession = key;
	unified.update(mailboxes.length > 1 ? mailboxes : [], sessionSlot());
	clearInterval(unifiedTimer);
	unifiedTimer = setInterval(() => {
		if (unifiedShown() && !document.hidden) {
			void unified.refresh();
		}
	}, UNIFIED_REFRESH_MS);
}

function activeInboxRows(slot: string): UnifiedRow[] {
	return rangedMessages()
		.filter((message) => message.folder === "inbox")
		.map((message) => ({
			slot,
			id: message.id,
			sender: message.sender,
			address: message.senderAddress,
			subject: message.subject,
			preview: message.preview,
			encrypted: message.encrypted,
			attachment: message.attachment !== undefined,
			loaded: true,
			flags: [...(message.unread ? [] : ["\\Seen"]), ...(message.starred ? ["\\Flagged"] : [])],
			time: message.sortTime ?? 0,
			connected: message.connected === true,
		}));
}

function leaveForUnified(next: string | null): void {
	if (!unifiedOn) {
		return;
	}

	if (next !== null) {
		unified.release(next);
	}

	const slot = sessionSlot();
	const leaving = unifiedMailboxes().find((mailbox) => mailbox.slot === slot);

	if (!leaving || slot === next || (state.auth.stage !== "ready" && !localMode())) {
		return;
	}

	if (state.auth.stage === "ready" && state.auth.account?.mode === "zero-access") {
		if (!keepUnlocked() || !unlockedVault) {
			return;
		}

		keptVaults.set(slot, unlockedVault);
	}

	unified.seed(leaving, activeInboxRows(slot));
	unifiedSession = "";
}

function pendingMessage(): { id: string; found: boolean; settled: boolean } | null {
	const pending = pendingOpen;

	if (!pending) {
		return null;
	}

	if (pending.slot !== sessionSlot()) {
		if (switchingTo === null) {
			pendingOpen = null;
		}

		return null;
	}

	if (state.auth.stage !== "ready" && !localMode()) {
		return null;
	}

	return {
		id: pending.id,
		found: state.messages.some((message) => message.id === pending.id),
		settled: state.sync.status !== "syncing" && state.sync.status !== "idle" && !pageLoading,
	};
}

function selectPending(): void {
	const pending = pendingMessage();

	if (pending?.found) {
		state.selectedId = pending.id;
		state.mobileView = "reader";
	}
}

function openPending(): void {
	const pending = pendingMessage();

	if (!pending?.settled || !pendingOpen) {
		return;
	}

	if (pending.found) {
		pendingOpen = null;
		openMessage(pending.id);
		render();
	} else if (state.folder === "inbox" && activeInboxOlder() && pendingOpen.pages < PENDING_PAGES) {
		pendingOpen.pages += 1;
		void loadOlderMessages();
	} else {
		pendingOpen = null;
	}
}

function openForeign(slot: string, id: string): void {
	const blocked = switchBlocked();

	if (blocked) {
		toast(blocked, "error");
		return;
	}

	pendingOpen = { slot, id, pages: 0 };
	void switchMailbox(slot);
}

async function starForeign(slot: string, id: string): Promise<void> {
	const source = unified.source(slot);
	const row = source?.rows.find((item) => item.id === id);

	if (!source || !row) {
		return;
	}

	const work = source.flag(id, "\\Flagged", !hasFlag(row.flags, "\\Flagged"));
	render();

	try {
		await work;
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The change could not be saved"), "error");
	}

	render();
}

function hasFlag(flags: string[], flag: string): boolean {
	return flags.some((item) => item.toLowerCase() === flag.toLowerCase());
}

function activeInboxOlder(): boolean {
	return Boolean(localMode() ? local.mailbox?.hasOlder("inbox") : state.auth.stage === "ready" && folderPages.get(pageKey("inbox"))?.next);
}

function activeInboxTimes(): number[] {
	return rangedMessages()
		.filter((message) => message.folder === "inbox" && (localMode() || message.indexed))
		.map((message) => message.dateTime ?? message.sortTime ?? 0);
}

function unifiedHorizonNow(): number {
	return unifiedHorizon([
		{ times: activeInboxTimes(), more: activeInboxOlder() },
		...unified.sources().map((source) => ({ times: source.rows.map((row) => row.time), more: source.more })),
	]);
}

function unifiedUnread(activeUnread: number): number {
	const active = sessionSlot();
	return unifiedMailboxes()
		.filter((mailbox) => mailbox.slot !== active)
		.reduce(
			(total, mailbox) => total + (mailbox.kind === "imap" ? (unified.source(mailbox.slot)?.unread ?? 0) : (otherMailboxUnread.get(mailbox.slot) ?? 0)),
			activeUnread,
		);
}

function unifiedNotice(source: UnifiedSource): string {
	const email = `<strong>${escape(source.email)}</strong>`;
	const open = (label: string) => `<button type="button" class="text-button" data-action="open-mailbox" data-slot="${escape(source.slot)}">${label}</button>`;

	if (source.status === "locked") {
		return keepUnlocked()
			? `<div class="unified-notice"><span>${t("{email} is locked. Unlock it once to see its mail here.", { email })}</span>${open(t("Unlock"))}</div>`
			: `<div class="unified-notice"><span>${t("{email} is a zero-access mailbox and locks when you open another one. To see its mail here, turn on Keep zero-access mailboxes unlocked under Settings, Privacy.", { email })}</span>${open(t("Open"))}</div>`;
	}

	if (source.status === "signed-out") {
		return `<div class="unified-notice"><span>${t("{email} is signed out.", { email })}</span>${open(t("Sign in"))}</div>`;
	}

	if (source.status === "error") {
		return `<div class="unified-notice"><span>${t("{email} could not be loaded.", { email })}</span><button type="button" class="text-button" data-action="unified-retry" data-slot="${escape(source.slot)}">${t("Try again")}</button></div>`;
	}

	return "";
}

function foreignCard(row: UnifiedRow, email: string): string {
	const unread = !hasFlag(row.flags, "\\Seen");
	const starred = hasFlag(row.flags, "\\Flagged");
	const words = row.sender
		.replace(/[^\p{L}\p{N}\s@.]/gu, " ")
		.trim()
		.split(/[\s@.]+/u)
		.filter(Boolean);
	const initials = ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? "")).toUpperCase();
	const target = `data-slot="${escape(row.slot)}" data-message="${escape(row.id)}"`;
	return `
    <article class="${unread ? "message-unread" : ""}" data-action="unified-message" ${target}>
      <span class="unread-marker"></span>${unread ? `<span class="visually-hidden">${t("Unread.")} </span>` : ""}
      <div class="message-topline"><div class="sender-wrap"><span class="avatar avatar-small" style="background-color:${accountColor(row.address || row.sender)}">${escape(initials)}</span><strong>${escape(row.sender)}</strong></div><time>${escape(messageDate(row.time ? new Date(row.time).toISOString() : null).short)}</time></div>
      <h3>${escape(row.subject)}</h3>
      <p>${escape(previewWithoutQuote(row.preview))}</p>
      <div class="message-meta">
        <span class="account-pill"><i style="background-color:${accountColor(email)}"></i>${escape(email)}</span>
        ${row.encrypted ? icon("lock", 14) : ""}
        ${row.attachment ? icon("paperclip", 14) : ""}
        <button class="${starred ? "star-active" : ""}" data-action="unified-star" ${target} aria-label="${t("Toggle star")}">${icon("star", 15, starred)}</button>
      </div>
    </article>`;
}

function unifiedList(conversations: Array<Conversation<MailMessage>>): {
	cards: Array<{ time: number; html: () => string }>;
	notices: string;
	more: string;
	loading: boolean;
} {
	const sources = unified.sources();
	const horizon = unifiedHorizonNow();
	const query = searchText(state.query.trim());
	const cards = [
		...conversations.map((conversation) => ({ time: conversation.latest.sortTime ?? 0, html: () => messageCard(conversation) })),
		...sources.flatMap((source) =>
			source.rows
				.filter((row) => !query || searchText(`${row.sender} ${row.address} ${row.subject} ${row.preview}`).includes(query))
				.map((row) => ({ time: row.time, html: () => foreignCard(row, source.email) })),
		),
	]
		.filter((card) => card.time >= horizon)
		.sort((left, right) => right.time - left.time);
	const older = unifiedOlderLoading || pageLoading === "inbox";
	const loading =
		older ||
		sources.some((source) => source.status === "loading" && source.rows.length === 0) ||
		(state.sync.status === "syncing" && state.messages.length < state.sync.objectCount);
	const more =
		cards.length > state.listLimit
			? `<button class="list-more" data-action="show-more-messages">${t("Show more messages")}</button>`
			: older
				? `<p class="list-progress">${t("Loading messages")}</p>`
				: horizon > 0
					? `<button class="list-more" data-action="load-older-messages">${t("Load older messages")}</button>`
					: "";
	return { cards, notices: sources.map(unifiedNotice).join(""), more, loading };
}

async function loadOlderUnified(): Promise<void> {
	if (unifiedOlderLoading || pageLoading) {
		return;
	}

	const horizon = unifiedHorizonNow();
	const active = activeInboxOlder() && activeInboxTimes().reduce((oldest, time) => Math.min(oldest, time), Number.POSITIVE_INFINITY) >= horizon;
	unifiedOlderLoading = true;
	render();

	try {
		await Promise.all([unified.older(horizon), active ? loadOlderMessages() : Promise.resolve()]);

		if (!active) {
			state.listLimit += 200;
		}
	} finally {
		unifiedOlderLoading = false;
	}

	render();
}

function showAllInboxes(): void {
	setUnified(true);

	if (state.accountFilter) {
		filterAccount("");
	}

	chooseFolder("inbox");
	syncUnified();
	void unified.refresh();
}

function unifiedSettingsSection(): string {
	if (demoMode || unifiedMailboxes().length < 2) {
		return "";
	}

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Privacy")}</span><h3>${t("All inboxes")}</h3></div></div>
      <p class="domain-help">${nativeApp ? t("All inboxes shows the mail of every mailbox in this app in one list. A zero-access mailbox locks again when you open another mailbox, so its mail is missing from that list. Turn this on to keep a zero-access mailbox unlocked in memory after you unlock it, until you close the app or sign out of it. Nothing is written to the device.") : t("All inboxes shows the mail of every mailbox in this app in one list. A zero-access mailbox locks again when you open another mailbox, so its mail is missing from that list. Turn this on to keep a zero-access mailbox unlocked in memory after you unlock it, until you close or reload this page or sign out of it. Nothing is written to the device.")}</p>
      <label class="sign-default"><input type="checkbox" data-change="keep-unlocked" ${keepUnlocked() ? "checked" : ""}><span>${t("Keep zero-access mailboxes unlocked for All inboxes")}</span></label>
    </section>`;
}

async function refreshOtherMailboxes(light = false): Promise<void> {
	const reading = unifiedOn ? unified.refresh(undefined, light).catch(() => undefined) : undefined;
	const others = otherMailboxes().filter((mailbox) => mailbox.kind !== "imap");

	if ((state.auth.stage !== "ready" && !localMode()) || others.length === 0) {
		return;
	}

	if (otherMailboxesRefreshing) {
		otherMailboxesStale = true;
		return;
	}

	otherMailboxesRefreshing = true;
	otherMailboxesStale = false;
	let changed = false;

	try {
		await Promise.all(
			others.map(async (mailbox) => {
				try {
					await reading;
					const source = reading ? unified.source(mailbox.slot) : undefined;
					const unread = source?.status === "ready" && source.unread !== null ? source.unread : await inboxUnread(mailbox.serverUrl, mailbox.slot);
					noticeUnread(mailbox.slot, mailbox.email, unread);

					if (otherMailboxUnread.get(mailbox.slot) !== unread) {
						otherMailboxUnread.set(mailbox.slot, unread);
						changed = true;
					}
				} catch {
					return;
				}
			}),
		);
	} finally {
		otherMailboxesRefreshing = false;
	}

	if (changed) {
		screenStale = true;
		catchUp();
	}

	if (otherMailboxesStale) {
		void refreshOtherMailboxes();
	}
}

function openMailbox(slot: string): void {
	if (slot === sessionSlot() && !addingMailbox()) {
		state.mobileView = "messages";
		render();
		return;
	}

	const blocked = switchBlocked();

	if (blocked) {
		toast(blocked, "error");
		return;
	}

	void switchMailbox(slot);
}

function addMailbox(): void {
	if (state.compose.open) {
		toast(t("Send or close the message you are writing before adding a mailbox."), "error");
		return;
	}

	if (demoMode || !canAddMailbox()) {
		toast(t("This device already holds the most mailboxes it can keep signed in."), "error");
		return;
	}

	const blocked = switchBlocked();

	if (blocked) {
		toast(blocked, "error");
		return;
	}

	startAddingMailbox(sessionSlot());
	void switchMailbox(null);
}

function cancelAddingMailbox(): void {
	const adding = addingMailbox();
	void switchMailbox(adding?.from ?? "");
}

async function synchronizeVaultIndex(): Promise<void> {
	if (serverless() || !unlockedVault) {
		return;
	}

	state.sync.status = "syncing";
	state.sync.error = "";
	await openOfflineCopy();

	if (!isOffline()) {
		await flushQueue();
	}

	if (!unlockedVault) {
		return;
	}

	void loadSignature();
	if (!filters.loaded) void loadFilters();
	const delegated = Boolean(sharedAccess());

	if (delegated) {
		void loadSharedActivity();
	} else {
		void loadAddressBook(state.auth.serverUrl, () => state.view === "contacts" && render(), true);
		void loadSharedMemberships();
	}

	state.mailAccounts.loading = true;
	state.mailAccounts.error = "";
	render();

	const [accountsResult, nativeResult] = await Promise.allSettled([
		delegated ? Promise.resolve([]) : listMailAccounts(state.auth.serverUrl),
		nativeMailStatus(state.auth.serverUrl),
	]);

	state.mailAccounts.nativeSending = nativeResult.status === "fulfilled" && nativeResult.value.sending;
	state.mailAccounts.nativeAddresses = nativeResult.status === "fulfilled" ? nativeResult.value.addresses : [];
	state.mailAccounts.maxMessageBytes = (nativeResult.status === "fulfilled" && nativeResult.value.maxMessageBytes) || DEFAULT_MAX_MESSAGE_BYTES;
	state.mailAccounts.scheduledLimit = (nativeResult.status === "fulfilled" && nativeResult.value.sending && nativeResult.value.scheduledLimit) || 0;
	state.mailAccounts.protectedMessages = nativeResult.status === "fulfilled" && nativeResult.value.sending && nativeResult.value.protectedMessages === true;

	if (state.mailAccounts.scheduledLimit > 0) {
		void loadScheduled();
	}

	if (accountsResult.status === "fulfilled") {
		state.mailAccounts.items = accountsResult.value;
	} else {
		state.mailAccounts.error = accountsResult.reason instanceof Error ? accountsResult.reason.message : t("Mail accounts could not be loaded");
	}

	try {
		const failedMessages = await refreshMailbox(true, render);
		state.sync.status = failedMessages > 0 ? "error" : "ready";
		state.sync.error =
			failedMessages > 0 ? plural(failedMessages, "{count} encrypted message could not be opened", "{count} encrypted messages could not be opened") : "";
	} catch (error) {
		state.messages = [];
		state.selectedId = "";
		state.sync.status = "error";
		state.sync.error = error instanceof Error ? error.message : t("Encrypted mail sync failed");
	}

	state.mailAccounts.loading = false;
	render();
	void refreshOtherMailboxes();
	startLiveUpdates();
	void downloadForOffline();

	if ((state.auth.account?.vaultRegistration.previousKeys?.length ?? 0) > 0) {
		void reencryptStoredMail();
	}
}

function mailboxSignature(): string {
	return (
		state.messages.map((message) => `${message.id}:${message.folder}:${message.unread}:${message.starred}`).join("|") + `#${state.customFolders.join("|")}`
	);
}

function quietRefreshAllowed(): boolean {
	return (
		((state.auth.stage === "ready" && unlockedVault !== undefined) || localMode()) &&
		state.sync.status !== "syncing" &&
		document.visibilityState === "visible" &&
		!state.mailAccountDraft.open &&
		!state.domainManagement.open &&
		!state.readerMenuOpen &&
		!details.open &&
		!document.querySelector("[data-menu-open]")
	);
}

let mailboxStale = false;
let screenStale = false;

function catchUp(): void {
	if (!quietRefreshAllowed()) {
		return;
	}

	if (mailboxStale) {
		void refreshQuietly();
	} else if (screenStale) {
		screenStale = false;
		quietRender = true;

		try {
			render();
		} finally {
			quietRender = false;
		}
	}
}

async function refreshQuietly(): Promise<void> {
	if (localMode()) {
		return;
	}

	if (refreshing || !quietRefreshAllowed()) {
		mailboxStale = true;
		return;
	}

	refreshing = true;
	mailboxStale = false;
	const before = mailboxSignature();
	let changed = false;

	try {
		await refreshMailbox(false);
		changed = mailboxSignature() !== before;
	} catch {
		changed = false;
	} finally {
		refreshing = false;
	}

	if (changed) {
		screenStale = true;

		if (quietRefreshAllowed()) {
			void loadSharedActivity();
		}
	}

	catchUp();
}

function resetMailAccountDraft(): void {
	state.mailAccountDraft = {
		open: false,
		editingId: "",
		busy: false,
		error: "",
		label: "",
		email: "",
		displayName: "",
		imapHost: "",
		imapPort: "993",
		imapSecurity: "tls",
		imapUsername: "",
		imapPassword: "",
		smtpHost: "",
		smtpPort: "587",
		smtpSecurity: "starttls",
		smtpUsername: "",
		smtpPassword: "",
	};
}

async function submitMailAccount(): Promise<void> {
	const draft = state.mailAccountDraft;
	draft.busy = true;
	draft.error = "";
	render();

	const input: CreateServerMailAccount = {
		label: draft.label,
		email: draft.email,
		displayName: draft.displayName,
		imap: {
			host: draft.imapHost,
			port: Number(draft.imapPort),
			security: draft.imapSecurity,
			username: draft.imapUsername,
		},
		smtp: {
			host: draft.smtpHost,
			port: Number(draft.smtpPort),
			security: draft.smtpSecurity,
			username: draft.smtpUsername,
		},
		credentials: {
			imapPassword: draft.imapPassword,
			smtpPassword: draft.smtpPassword,
		},
	};

	try {
		if (draft.editingId) {
			const account = await updateMailAccount(state.auth.serverUrl, draft.editingId, input);
			state.mailAccounts.items = state.mailAccounts.items.map((item) => (item.id === account.id ? account : item));
			toast(t("{label} connected and was saved.", { label: account.label }), "success");
		} else {
			const account = await createMailAccount(state.auth.serverUrl, input);
			state.mailAccounts.items = [...state.mailAccounts.items, account];
			state.mailAccounts.message = t("{label} was added", { label: account.label });
		}

		state.mailAccounts.error = "";
		resetMailAccountDraft();
	} catch (error) {
		draft.error = error instanceof Error ? error.message : t("Mail account could not be saved");
		draft.busy = false;
	} finally {
		input.credentials.imapPassword = "";
		input.credentials.smtpPassword = "";
		render();
	}
}

function editMailAccount(id: string): void {
	const account = state.mailAccounts.items.find((item) => item.id === id);

	if (!account) {
		return;
	}

	resetMailAccountDraft();
	Object.assign(state.mailAccountDraft, {
		open: true,
		editingId: account.id,
		label: account.label,
		email: account.email,
		displayName: account.displayName,
		imapHost: account.imap.host,
		imapPort: String(account.imap.port),
		imapSecurity: account.imap.security,
		imapUsername: account.imap.username,
		smtpHost: account.smtp.host,
		smtpPort: String(account.smtp.port),
		smtpSecurity: account.smtp.security,
		smtpUsername: account.smtp.username,
	});
}

async function removeMailAccount(id: string): Promise<void> {
	const account = state.mailAccounts.items.find((item) => item.id === id);

	if (
		!account ||
		!(await confirmDialog({
			title: t("Remove {label}?", { label: account.label }),
			message: t("RabbitMail stops checking it and sending through it, and forgets its passwords. Mail already copied into your vault stays."),
			confirm: t("Remove account"),
			danger: true,
		}))
	) {
		return;
	}

	state.mailAccountDraft.busy = true;
	render();

	try {
		await deleteMailAccount(state.auth.serverUrl, id);
		state.mailAccounts.items = state.mailAccounts.items.filter((item) => item.id !== id);
		resetMailAccountDraft();
		toast(t("{label} was removed.", { label: account.label }), "success");
	} catch (error) {
		state.mailAccountDraft.busy = false;
		reportActionError(error);
	}

	render();
}

async function testStoredMailAccount(id: string): Promise<void> {
	const account = state.mailAccounts.items.find((item) => item.id === id);

	if (!account || state.mailAccounts.testingId || state.mailAccounts.syncingId) {
		return;
	}

	state.mailAccounts.testingId = id;
	state.mailAccounts.message = "";
	state.mailAccounts.error = "";
	render();

	try {
		await testMailAccount(state.auth.serverUrl, id);
		state.mailAccounts.message = t("{label} connected to IMAP and SMTP", { label: account.label });
	} catch (error) {
		state.mailAccounts.error = error instanceof Error ? error.message : t("{label} connection test failed", { label: account.label });
	} finally {
		state.mailAccounts.testingId = "";
		render();
	}
}

async function syncStoredMailAccount(id: string): Promise<void> {
	const account = state.mailAccounts.items.find((item) => item.id === id);

	if (!account || state.mailAccounts.testingId || state.mailAccounts.syncingId) {
		return;
	}

	state.mailAccounts.syncingId = id;
	state.mailAccounts.message = "";
	state.mailAccounts.error = "";
	render();

	try {
		const result = await syncMailAccount(state.auth.serverUrl, id);
		state.mailAccounts.message =
			result.imported === 0
				? t("{label} is up to date", { label: account.label })
				: plural(result.imported, "{count} message encrypted from {account}", "{count} messages encrypted from {account}", { account: account.label });
		await synchronizeVaultIndex();
	} catch (error) {
		state.mailAccounts.error = error instanceof Error ? error.message : t("{label} synchronization failed", { label: account.label });
	} finally {
		state.mailAccounts.syncingId = "";
		render();
	}
}

function spinOffset(): string {
	return `style="--spin-offset:-${Date.now() % 1200}ms"`;
}

async function syncAllMailAccounts(): Promise<void> {
	if (localMode()) {
		await refreshLocal(true);
		return;
	}

	if (state.mailAccounts.syncingId || refreshingMail) {
		return;
	}

	refreshingMail = true;
	render();
	const shown = new Promise((resolve) => setTimeout(resolve, 600));

	try {
		await refreshMailAccounts();
	} finally {
		await shown;
		refreshingMail = false;
		render();
	}
}

async function refreshMailAccounts(): Promise<void> {
	if (state.mailAccounts.items.length === 0) {
		state.mailAccounts.error = "";
		await synchronizeVaultIndex();
		render();
		return;
	}

	let imported = 0;
	let failed = 0;
	state.mailAccounts.message = "";
	state.mailAccounts.error = "";

	for (const account of state.mailAccounts.items) {
		state.mailAccounts.syncingId = account.id;
		render();

		try {
			const result = await syncMailAccount(state.auth.serverUrl, account.id);
			imported += result.imported;
		} catch {
			failed += 1;
		}
	}

	state.mailAccounts.syncingId = "";
	await synchronizeVaultIndex();
	state.mailAccounts.message = imported === 0 ? t("All accounts are up to date") : plural(imported, "{count} message encrypted", "{count} messages encrypted");
	state.mailAccounts.error = failed > 0 ? plural(failed, "{count} account could not be synchronized", "{count} accounts could not be synchronized") : "";
	render();
}

function reportActionError(error: unknown): void {
	state.sync.status = "error";
	state.sync.error = error instanceof Error ? error.message : t("The change could not be saved");
	toast(state.sync.error, "error");
	render();
}

function changeMessages(ids: string[], change: (message: MailMessage) => MailMessage): void {
	localChanges += 1;
	const wanted = new Set(ids);
	state.messages = state.messages.map((message) => {
		if (!wanted.has(message.id)) {
			return message;
		}

		const updated = change(message);

		if (messageCache.has(message.id)) {
			messageCache.set(message.id, updated);
		}

		return updated;
	});
}

function connectedIds(ids: string[]): string[] {
	const wanted = new Set(ids);
	return state.messages.filter((message) => wanted.has(message.id) && message.connected).map((message) => message.id);
}

function rememberConnected(id: string, change: (entry: ConnectedMessageState) => ConnectedMessageState): void {
	const entry = connectedEntries.get(id);

	if (entry) {
		connectedEntries.set(id, change(entry));
	}
}

function indexedIds(ids: string[]): string[] {
	const wanted = new Set(ids);
	return state.messages.filter((message) => wanted.has(message.id) && message.indexed).map((message) => message.id);
}

async function setMessageLabel(ids: string[], keyword: string, on: boolean): Promise<void> {
	const wanted = new Set(ids);
	const targets = state.messages
		.filter((message) => wanted.has(message.id) && canLabel(message) && (message.labels?.includes(keyword) ?? false) !== on)
		.map((message) => message.id);

	if (targets.length === 0) {
		return;
	}

	changeMessages(targets, (message) => ({
		...message,
		labels: on ? [...(message.labels ?? []), keyword] : (message.labels ?? []).filter((item) => item !== keyword),
	}));

	if (localMode()) {
		countLocalLabels(state.messages);
	}

	render();

	if (localMode()) {
		try {
			await local.mailbox?.setFlag(targets, keyword, on);
		} catch (error) {
			reportActionError(error);
			void refreshLocal(false);
		}

		return;
	}

	const labelled = indexedIds(targets);
	const add = on ? [keyword] : [];
	const remove = on ? [] : [keyword];

	try {
		await serverChange(
			() => ({ kind: "flags", id: newChangeId(), scope: "mailbox", ids: labelled, add, remove }),
			() => changeMailboxFlags(state.auth.serverUrl, labelled, add, remove),
		);
	} catch (error) {
		reportActionError(error);
	}
}

async function submitLabelForm(form: HTMLFormElement): Promise<void> {
	const data = new FormData(form);
	const key = labelFormKey(form);
	const messageId = form.dataset.message ?? "";
	const targets = messageId ? (form.dataset.thread ? (conversationOf(messageId)?.inFolder.map((member) => member.id) ?? [messageId]) : [messageId]) : [];
	labelState.busy = true;
	render();

	try {
		if (form.dataset.keyword) {
			await editLabel(state.auth.serverUrl, form.dataset.keyword, String(data.get("label-name") ?? ""), String(data.get("label-color") ?? ""));
			toast(t("The label was saved"));
		} else {
			const label = await addLabel(state.auth.serverUrl, String(data.get("label-name") ?? ""), String(data.get("label-color") ?? ""));

			if (targets.length > 0) {
				labelState.menuFor = messageId;
				await setMessageLabel(targets, label.keyword, true);
			} else {
				toast(t("{name} was added", { name: label.name }));
			}
		}

		labelState.drafts.delete(key);
	} catch (error) {
		reportActionError(error);
	} finally {
		labelState.busy = false;
		render();
	}
}

async function deleteLabelEverywhere(keyword: string): Promise<void> {
	const label = labelFor(keyword);

	if (
		!(await confirmDialog({
			title: t("Delete the label {name}?", { name: label.name }),
			message: t("It is taken off every message, and the messages stay where they are."),
			confirm: t("Delete label"),
			danger: true,
		}))
	) {
		return;
	}

	labelState.busy = true;
	render();

	try {
		await removeLabel(state.auth.serverUrl, keyword);
		const labelled = state.messages.filter((message) => message.labels?.includes(keyword)).map((message) => message.id);

		if (localMode()) {
			await setMessageLabel(labelled, keyword, false);
		} else {
			changeMessages(labelled, (message) => ({ ...message, labels: (message.labels ?? []).filter((item) => item !== keyword) }));
		}

		if (state.folder === labelViewId(keyword)) {
			chooseFolder("inbox");
		}

		toast(t("{name} was deleted", { name: label.name }));
	} catch (error) {
		reportActionError(error);
	} finally {
		labelState.busy = false;
		render();
	}
}

async function setMessageFlag(ids: string[], flag: "\\Seen" | "\\Flagged", on: boolean): Promise<void> {
	changeMessages(ids, (message) => (flag === "\\Seen" ? { ...message, unread: !on } : { ...message, starred: on }));
	render();

	if (localMode()) {
		try {
			await local.mailbox?.setFlag(ids, flag, on);
		} catch (error) {
			reportActionError(error);
			void refreshLocal(false);
		}

		return;
	}
	const stored = indexedIds(ids);
	const connected = connectedIds(ids);
	const add = on ? [flag] : [];
	const remove = on ? [] : [flag];
	connected.forEach((id) => rememberConnected(id, (entry) => ({ ...entry, flags: [...entry.flags.filter((item) => item !== flag), ...add] })));

	try {
		await Promise.all([
			stored.length > 0 &&
				serverChange(
					() => ({ kind: "flags", id: newChangeId(), scope: "mailbox", ids: stored, add, remove }),
					() => changeMailboxFlags(state.auth.serverUrl, stored, add, remove),
				),
			connected.length > 0 &&
				serverChange(
					() => ({ kind: "flags", id: newChangeId(), scope: "connected", ids: connected, add, remove }),
					() => changeConnectedFlags(state.auth.serverUrl, connected, add, remove),
				),
		]);
	} catch (error) {
		reportActionError(error);
	}
}

function selectAfterRemoval(ids: string[]): void {
	const leaving = new Set(ids);

	if (!leaving.has(state.selectedId)) {
		return;
	}

	const listed = listConversations();
	const index = listed.findIndex((conversation) => conversation.members.some((member) => member.id === state.selectedId));
	const remains = (conversation: Conversation<MailMessage> | undefined) =>
		conversation !== undefined && conversation.inFolder.some((member) => !leaving.has(member.id));
	const current = listed[index];

	if (remains(current)) {
		state.selectedId = current!.inFolder.filter((member) => !leaving.has(member.id)).at(-1)!.id;
		return;
	}

	const next = listed.slice(index + 1).find(remains) ?? listed.slice(0, Math.max(0, index)).reverse().find(remains);
	state.selectedId = next?.id ?? "";

	if (!next) {
		state.mobileView = "messages";
	} else {
		openMessage(next.id);
	}
}

async function moveMessage(id: string, folder: string): Promise<void> {
	await moveMessages([id], folder);
}

async function moveMessages(ids: string[], folder: string): Promise<void> {
	const wanted = new Set(ids);
	const moving = state.messages.filter((item) => wanted.has(item.id) && canMoveTo(item, folder) && item.folder !== folder);

	if (moving.length === 0) {
		return;
	}

	const previous = new Map(moving.map((item) => [item.id, item.folder]));
	const movingIds = [...previous.keys()];
	selectAfterRemoval(movingIds);
	changeMessages(movingIds, (item) => ({ ...item, folder }));
	render();

	if (localMode()) {
		try {
			if (folder === "inbox") local.filters?.ignore(moving.map((item) => item.messageId));
			await local.mailbox?.move(movingIds, folder);
			publishLocal();
			render();
			syncLocalFolder(folder);
		} catch (error) {
			changeMessages(movingIds, (item) => ({ ...item, folder: previous.get(item.id) ?? item.folder }));
			reportActionError(error);
		}

		return;
	}

	const connected = moving.filter((item) => item.connected).map((item) => item.id);
	const native = movingIds.filter((id) => !connected.includes(id));
	connected.forEach((id) => rememberConnected(id, (entry) => ({ ...entry, folder: folderNameFor(folder) })));

	const target = folderNameFor(folder);

	try {
		await Promise.all([
			native.length > 0 &&
				serverChange(
					() => ({ kind: "move", id: newChangeId(), scope: "mailbox", ids: native, folder: target }),
					() => moveMailboxMessages(state.auth.serverUrl, native, target),
				),
			connected.length > 0 &&
				serverChange(
					() => ({ kind: "move", id: newChangeId(), scope: "connected", ids: connected, folder: target }),
					() => moveConnectedMessages(state.auth.serverUrl, connected, target),
				),
		]);
	} catch (error) {
		connected.forEach((id) => rememberConnected(id, (entry) => ({ ...entry, folder: folderNameFor(previous.get(id) ?? "inbox") })));
		changeMessages(movingIds, (item) => ({ ...item, folder: previous.get(item.id) ?? item.folder }));
		reportActionError(error);
	}
}

async function confirmPermanentDelete(ids: string[]): Promise<boolean> {
	const wanted = new Set(ids);
	const permanent = state.messages.filter((item) => wanted.has(item.id) && !(canMoveTo(item, "trash") && item.folder !== "trash")).length;
	if (permanent === 0) return true;
	return confirmDialog({
		title:
			permanent === 1
				? t("Delete this message permanently?")
				: plural(permanent, "Delete {count} message permanently?", "Delete {count} messages permanently?"),
		message: permanent === 1 ? t("It is deleted for good. This cannot be undone.") : t("They are deleted for good. This cannot be undone."),
		confirm: t("Delete permanently"),
		danger: true,
	});
}

async function deleteMessages(ids: string[]): Promise<void> {
	const wanted = new Set(ids);
	const messages = state.messages.filter((item) => wanted.has(item.id));
	const toTrash = messages.filter((item) => canMoveTo(item, "trash") && item.folder !== "trash").map((item) => item.id);

	if (toTrash.length > 0) {
		await moveMessages(toTrash, "trash");
	}

	const permanent = messages.filter((item) => !toTrash.includes(item.id)).map((item) => item.id);
	selectAfterRemoval(permanent);

	for (const id of permanent) {
		await deleteMessage(id);
	}
}

async function deleteMessage(id: string): Promise<void> {
	const message = state.messages.find((item) => item.id === id);

	if (!message) {
		return;
	}

	if (canMoveTo(message, "trash") && message.folder !== "trash") {
		await moveMessage(id, "trash");
		return;
	}

	selectAfterRemoval([id]);
	localChanges += 1;
	state.messages = state.messages.filter((item) => item.id !== id);
	render();

	if (localMode()) {
		try {
			await local.mailbox?.remove([id]);
			fullMessages.delete(id);
			render();
		} catch (error) {
			state.messages = [...state.messages, message];
			reportActionError(error);
		}

		return;
	}

	try {
		if (message.indexed) {
			await deleteMailboxMessages(state.auth.serverUrl, [id]);
			refreshKeptSoon();
		} else {
			await deleteVaultObject(state.auth.serverUrl, id);
		}

		connectedEntries.delete(id);
		messageCache.delete(id);
		vaultMetadata.delete(id);
		fullMessages.delete(id);
		void summaryCache?.delete([id]);
		state.sync.objectCount = Math.max(0, state.sync.objectCount - 1);
		state.sync.storage = await getMailboxStorageUsage(state.auth.serverUrl).catch(() => state.sync.storage);
		render();
	} catch (error) {
		state.messages = [...state.messages, message];
		reportActionError(error);
	}
}

async function emptyTrash(): Promise<void> {
	if (localMode()) {
		await emptyLocalTrash();
		return;
	}

	if (emptyTrashBusy || state.auth.stage !== "ready" || !state.auth.account) return;
	if (
		!(await confirmDialog({
			title: t("Empty Trash?"),
			message: t("Every message in this mailbox's Trash is deleted for good. This cannot be undone."),
			confirm: t("Empty Trash"),
			danger: true,
		}))
	)
		return;
	const accountId = state.auth.account.id;
	const serverUrl = state.auth.serverUrl;

	emptyTrashBusy = true;
	render();

	try {
		const result = await emptyMailboxTrash(serverUrl);
		refreshKeptSoon();
		if (state.auth.account?.id !== accountId) return;
		await refreshMailbox(true);
		toast(plural(result.deleted, "{count} message permanently deleted from Trash.", "{count} messages permanently deleted from Trash."));
	} catch (error) {
		reportActionError(error);
	} finally {
		emptyTrashBusy = false;
		render();
	}
}

function openMessage(id: string): void {
	const conversation = conversationOf(id);
	state.selectedId = id;
	state.readerMenuOpen = false;
	state.mobileView = "reader";

	if (!conversation) {
		return;
	}

	if (conversation.members.length > 1) {
		syncThreadView(conversation);
	}

	const unread = conversation.members.filter((member) => member.unread).map((member) => member.id);

	if (unread.length > 0) {
		void setMessageFlag(unread, "\\Seen", true);
	}
}

function plistText(value: string): string {
	return value.replace(/[&<>]/gu, (character) => `&#${character.charCodeAt(0)};`);
}

function appleProfile(email: string, password: string, settings: MailAppSettings): string {
	const { imap, submission } = settings;
	const accountId = crypto.randomUUID().toUpperCase();
	const profileId = crypto.randomUUID().toUpperCase();
	const entries = (values: [string, string | number | boolean][]) =>
		values
			.map(
				([key, value]) =>
					`<key>${key}</key>${typeof value === "boolean" ? (value ? "<true/>" : "<false/>") : typeof value === "number" ? `<integer>${value}</integer>` : `<string>${plistText(value)}</string>`}`,
			)
			.join("");

	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>PayloadContent</key><array><dict>${entries([
		["EmailAccountDescription", email],
		["EmailAccountType", "EmailTypeIMAP"],
		["EmailAddress", email],
		["IncomingMailServerAuthentication", "EmailAuthPassword"],
		["IncomingMailServerHostName", imap?.host ?? ""],
		["IncomingMailServerPortNumber", imap?.port ?? 993],
		["IncomingMailServerUseSSL", true],
		["IncomingMailServerUsername", email],
		["IncomingPassword", password],
		["OutgoingMailServerAuthentication", "EmailAuthPassword"],
		["OutgoingMailServerHostName", submission?.host ?? ""],
		["OutgoingMailServerPortNumber", submission?.tlsPort ?? submission?.port ?? 587],
		["OutgoingMailServerUseSSL", true],
		["OutgoingMailServerUsername", email],
		["OutgoingPasswordSameAsIncomingPassword", true],
		["PayloadDisplayName", email],
		["PayloadIdentifier", `mail.rabbitmail.account.${accountId}`],
		["PayloadType", "com.apple.mail.managed"],
		["PayloadUUID", accountId],
		["PayloadVersion", 1],
	])}</dict></array>${entries([
		["PayloadDescription", `Sets up Apple Mail for ${email}`],
		["PayloadDisplayName", `RabbitMail ${email}`],
		["PayloadIdentifier", `mail.rabbitmail.profile.${profileId}`],
		["PayloadRemovalDisallowed", false],
		["PayloadType", "Configuration"],
		["PayloadUUID", profileId],
		["PayloadVersion", 1],
	])}</dict></plist>
`;
}

function downloadAppleProfile(password: string): void {
	const email = state.auth.email;
	const url = URL.createObjectURL(new Blob([appleProfile(email, password, mailApps.settings)], { type: "application/x-apple-aspen-config" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = `${email.replace(/[^a-zA-Z0-9.@_-]/gu, "_")}.mobileconfig`;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function downloadAttachment(id: string, index: number): Promise<void> {
	try {
		const { email, release } = await decryptVaultMail(id);

		try {
			const attachment = email.attachments.filter((item) => item.disposition !== "inline" || !item.contentId)[index];

			if (!attachment) {
				throw new Error(t("Attachment was not found"));
			}

			const content = typeof attachment.content === "string" ? new TextEncoder().encode(attachment.content) : new Uint8Array(attachment.content).slice();
			if (nativeAndroid) {
				await saveAndroidFile((attachment.filename || "attachment").replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_"), "application/octet-stream", content);
				return;
			}
			const url = URL.createObjectURL(new Blob([content], { type: "application/octet-stream" }));
			const link = document.createElement("a");
			link.href = url;
			link.download = (attachment.filename || "attachment").replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_");
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} finally {
			release();
		}
	} catch (error) {
		reportActionError(error);
	}
}

function prefixedSubject(prefix: string, subject: string): string {
	return new RegExp(`^${prefix}:`, "iu").test(subject.trim()) ? subject : `${prefix}: ${subject}`;
}

const UNSUBSCRIBED_KEY = "rabbitmail.unsubscribed";
const unsubscribing = new Set<string>();

function unsubscribedLists(): string[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(UNSUBSCRIBED_KEY) ?? "[]");
		return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

function unsubscribeButton(message: MailMessage, full: MailMessage | undefined): string {
	const options = full?.unsubscribe;

	if (!options || state.auth.stage !== "ready" || message.folder === "sent" || message.folder === "drafts" || ownMessage(message)) {
		return "";
	}

	if (options.oneClick && unsubscribedLists().includes(options.oneClick)) {
		return `<span class="unsubscribe-button unsubscribe-done">${icon("check", 13)}${t("Unsubscribed")}</span>`;
	}

	const busy = unsubscribing.has(message.id);
	return `<button type="button" class="unsubscribe-button" data-action="unsubscribe" data-message="${escape(message.id)}" ${busy ? "disabled" : ""} title="${t("Stop getting mail like this from {senderAddress}", { senderAddress: escape(message.senderAddress) })}">${busy ? t("Unsubscribing") : t("Unsubscribe")}</button>`;
}

async function unsubscribe(id: string): Promise<void> {
	const listed = state.messages.find((item) => item.id === id);
	const message = listed && fullMessage(listed);
	const options = message?.unsubscribe;

	if (!message || !options || unsubscribing.has(id)) {
		return;
	}

	const sender = message.senderAddress;

	if (options.oneClick) {
		if (
			!(await confirmDialog({
				title: t("Unsubscribe from mail sent by {sender}?", { sender }),
				message: localMode()
					? t("This device asks the sender to remove you, so the sender sees your IP address.")
					: t("RabbitMail's server asks the sender to remove you, so your device's address is not shared."),
				confirm: t("Unsubscribe"),
			}))
		)
			return;
		unsubscribing.add(id);
		render();

		try {
			await (localMode() ? localUnsubscribe(options.oneClick) : unsubscribeOneClick(state.auth.serverUrl, options.oneClick));
			localStorage.setItem(UNSUBSCRIBED_KEY, JSON.stringify([...unsubscribedLists(), options.oneClick].slice(-500)));
			toast(t("You are unsubscribed from {sender}. Mail already on its way can still arrive.", { sender }), "success");
		} catch (error) {
			toast(
				`${error instanceof Error ? error.message : t("The sender could not be reached.")}${options.web ? ` ${t("Try the sender's unsubscribe page instead.")}` : ""}`,
				"error",
			);
		} finally {
			unsubscribing.delete(id);
			render();
		}

		return;
	}

	if (options.mailto) {
		const link = new URL(options.mailto);
		const address = decodeURIComponent(link.pathname).split(",")[0]!.trim();
		const body = link.searchParams.get("body") ?? "";
		openWriteTo(address, id);
		state.compose.subject = (link.searchParams.get("subject") ?? "").slice(0, 200) || "Unsubscribe";

		if (body) {
			state.compose.html = `<p>${escapeHtml(body.slice(0, 2000))}</p>${state.compose.html}`;
		}

		render();
		toast(t("Send this message to {address} to unsubscribe.", { address }));
		return;
	}

	if (
		options.web &&
		(await confirmDialog({
			title: t("Open {hostname} to unsubscribe?", { hostname: new URL(options.web).hostname }),
			message: t("The sender's page for mail from {sender} opens in your browser and can see your IP address.", { sender }),
			confirm: t("Open page"),
		}))
	) {
		window.open(options.web, "_blank", "noopener,noreferrer");
	}
}

function senderAddressButton(message: MailMessage): string {
	const address = message.senderAddress;

	if (!/^[^\s@<>]+@[^\s@<>]+$/u.test(address)) {
		return `<span class="sender-address">&lt;${escape(address)}&gt;</span>`;
	}

	return `<button type="button" class="sender-address" data-action="write-to" data-message="${escape(message.id)}" data-address="${escape(address)}" title="${t("Write to {address}", { address: escape(address) })}">&lt;${escape(address)}&gt;</button>`;
}

type AddressField = "compose-to" | "compose-cc" | "compose-bcc";
const ADDRESS_FIELDS: Record<AddressField, "to" | "cc" | "bcc"> = { "compose-to": "to", "compose-cc": "cc", "compose-bcc": "bcc" };
const suggestions: { field: AddressField | ""; items: Contact[]; index: number } = fresh({ field: "", items: [], index: 0 });
let contactIndex: { source: MailMessage[]; own: string; saved: readonly unknown[]; contacts: Map<string, Contact> } | null = null;

function knownContacts(): Map<string, Contact> {
	const ownList = [...sendingAccounts().map((account) => account.address), state.auth.account?.email ?? ""]
		.map((address) => address.toLowerCase())
		.filter(Boolean);
	const own = ownList.join(",");

	const saved = savedContacts();

	if (!contactIndex || contactIndex.source !== state.messages || contactIndex.own !== own || contactIndex.saved !== saved) {
		const contacts = buildContacts(state.messages, new Set(ownList));
		const now = Date.now();

		for (const card of saved) {
			for (const address of card.emails) {
				const known = contacts.get(address) ?? { address, name: "", sent: 0, received: 0, last: 0 };
				contacts.set(address, { ...known, name: card.name || known.name, sent: known.sent + 3, last: Math.max(known.last, now) });
			}
		}

		contactIndex = { source: state.messages, own, saved, contacts };
	}

	return contactIndex.contacts;
}

function suggestionBox(field: AddressField): HTMLElement | null {
	return root.querySelector<HTMLElement>(`#suggest-${field}`);
}

function hideSuggestions(): void {
	if (suggestions.field) {
		const box = suggestionBox(suggestions.field);
		box?.setAttribute("hidden", "");
		box?.replaceChildren();
		root.querySelector(`#${suggestions.field}`)?.setAttribute("aria-expanded", "false");
	}

	suggestions.field = "";
	suggestions.items = [];
	suggestions.index = 0;
}

function drawSuggestions(): void {
	const field = suggestions.field;

	if (!field) {
		return;
	}

	const box = suggestionBox(field);
	const input = root.querySelector<HTMLInputElement>(`#${field}`);

	if (!box || !input) {
		return;
	}

	box.innerHTML = suggestions.items
		.map(
			(contact, index) =>
				`<button type="button" role="option" id="suggest-${field}-${index}" class="${index === suggestions.index ? "active" : ""}" aria-selected="${index === suggestions.index}" data-suggest-index="${index}" tabindex="-1">${contact.name ? `<strong>${escape(contact.name)}</strong>` : ""}<span>${escape(contact.address)}</span></button>`,
		)
		.join("");
	box.removeAttribute("hidden");
	input.setAttribute("aria-expanded", "true");
	input.setAttribute("aria-activedescendant", `suggest-${field}-${suggestions.index}`);
}

function updateSuggestions(input: HTMLInputElement, field: AddressField): void {
	const token = currentToken(input.value, input.selectionStart ?? input.value.length);
	const items = suggestContacts(knownContacts(), token.text, listedAddresses(input.value));

	if (suggestions.field && suggestions.field !== field) {
		hideSuggestions();
	}

	if (items.length === 0 || (items.length === 1 && items[0]!.address === token.text.toLowerCase())) {
		hideSuggestions();
		return;
	}

	suggestions.field = field;
	suggestions.items = items;
	suggestions.index = 0;
	drawSuggestions();
}

function acceptSuggestion(index: number): void {
	const field = suggestions.field;
	const contact = suggestions.items[index];
	const input = field ? root.querySelector<HTMLInputElement>(`#${field}`) : null;

	if (!field || !contact || !input) {
		return;
	}

	const next = insertContact(input.value, input.selectionStart ?? input.value.length, contact.address);
	input.value = next.value;
	input.setSelectionRange(next.caret, next.caret);
	state.compose[ADDRESS_FIELDS[field]] = next.value;
	markComposeDirty();
	hideSuggestions();
	input.focus();
}

function openWriteTo(address: string, messageId: string): void {
	const message = state.messages.find((item) => item.id === messageId);

	const available = sendingAccounts();
	const addressed = new Set([...(message?.recipients ?? []), ...(message?.cc ?? [])].map((value) => value.toLowerCase()));
	const account =
		(message &&
			(available.find((item) => item.id.startsWith(`${message.accountId}:`) && addressed.has(item.address)) ??
				available.find((item) => item.id === message.accountId))) ??
		available[0];
	detachCompose();
	openCompose();
	state.compose.accountId = account?.id ?? state.compose.accountId;
	state.compose.to = address;
}

function openReply(id: string, kind: "reply" | "reply-all" | "forward"): void {
	if (!canWrite()) {
		return;
	}

	const listed = state.messages.find((item) => item.id === id);
	const message = listed && fullMessage(listed);

	if (!message) {
		return;
	}

	const available = sendingAccounts();
	const addressed = new Set([...message.recipients, ...(message.cc ?? [])].map((address) => address.toLowerCase()));
	const account =
		available.find((item) => item.id.startsWith(`${message.accountId}:`) && addressed.has(item.address)) ??
		available.find((item) => item.id === message.accountId) ??
		available[0];
	const own = new Set(available.map((item) => item.address.toLowerCase()));
	const others = (addresses: string[]) => [...new Set(addresses)].filter((address) => !own.has(address.toLowerCase()));
	const author = message.replyTo ?? message.senderAddress;
	const sentByMe =
		own.has(message.senderAddress.toLowerCase()) && (message.folder === "sent" || message.recipients.some((address) => !own.has(address.toLowerCase())));
	detachCompose();
	state.compose.open = true;
	state.compose.accountId = account?.id ?? "";
	state.compose.encrypt = pgpStates.get(id)?.kind === "decrypted";

	if (kind === "forward") {
		state.compose.subject = prefixedSubject("Fwd", message.subject);
		state.compose.html = `${composeStart()}<p>${t("---------- Forwarded message ----------")}<br>${t("From: {sender}", { sender: escapeHtml(`${message.sender} <${message.senderAddress}>`) })}<br>${t("Date: {date}", { date: escapeHtml(message.date) })}<br>${t("Subject: {subject}", { subject: escapeHtml(message.subject) })}<br>${t("To: {recipients}", { recipients: escapeHtml(message.recipients.join(", ")) })}</p>${originalHtml(message)}`;
		return;
	}

	const to = sentByMe ? message.recipients : [author];
	const cc = kind === "reply-all" ? others([...(sentByMe ? [] : message.recipients), ...(message.cc ?? [])]).filter((address) => !to.includes(address)) : [];
	state.compose.to = to.join(", ");
	state.compose.cc = cc.join(", ");
	state.compose.showCopies = cc.length > 0;
	state.compose.subject = prefixedSubject("Re", message.subject);
	state.compose.html = `${composeStart()}<p>${t("On {date}, {name} wrote:", { date: escapeHtml(message.date), name: escapeHtml(message.sender) })}</p><blockquote>${originalHtml(message)}</blockquote>`;
	state.compose.inReplyTo = message.messageId ?? "";
	state.compose.references = message.messageId ? [...(message.references ?? []), message.messageId].slice(-20) : [];
	void checkComposeKeys();
}

let keyCheckTimer: ReturnType<typeof setTimeout> | undefined;
let keyCheckRun = 0;

function showKeyStatus(): void {
	const element = root.querySelector<HTMLElement>("[data-key-status]");

	if (element) {
		element.textContent = state.compose.keyStatus;
		element.hidden = !state.compose.encrypt || !state.compose.keyStatus;
	}
}

function scheduleKeyCheck(): void {
	clearTimeout(keyCheckTimer);

	if (state.compose.encrypt) {
		keyCheckTimer = setTimeout(() => void checkComposeKeys(), 700);
	}
}

interface EncryptionPlan {
	protocol: "openpgp" | "smime" | null;
	status: string;
}

async function encryptionPlan(address: string, recipients: string[]): Promise<EncryptionPlan> {
	if (!(await ensureKeyring())) {
		return { protocol: null, status: t("Your keys could not be loaded") };
	}

	if (keyring.protection === "locked") {
		return { protocol: null, status: t("Unlock your keys to encrypt this message") };
	}

	const emails = recipients.map((value) => parseAddress(value)?.address ?? value);
	const certificates = await smimeReadiness(address, emails);
	const hasKey = keyring.own.length > 0;

	if (!hasKey && !certificates.canEncrypt) {
		return {
			protocol: null,
			status:
				missingKeys().length > 0
					? t("Import your private key on this device under Settings first")
					: certificates.hasCertificate
						? t("None of your S/MIME certificates can encrypt mail from {address}", { address })
						: t("Create an OpenPGP key or import an S/MIME certificate under Settings first"),
		};
	}

	if (emails.length === 0) {
		return { protocol: null, status: t("Add recipients to check their keys") };
	}

	const withoutKey = hasKey ? [...(await findRecipientKeys(emails))].filter(([, key]) => !key).map(([email]) => email) : [];

	if (hasKey && withoutKey.length === 0) {
		return { protocol: "openpgp", status: t("Encrypted and signed with OpenPGP for every recipient") };
	}

	if (certificates.canEncrypt && certificates.missing.length === 0) {
		return {
			protocol: "smime",
			status: certificates.canSign
				? t("Encrypted and signed with S/MIME for every recipient. The subject stays readable")
				: t("Encrypted with S/MIME for every recipient. The subject stays readable"),
		};
	}

	const keys = withoutKey.join(", ");
	const missing = certificates.missing.join(", ");
	const status =
		hasKey && certificates.canEncrypt
			? t("No OpenPGP key for {keys} and no S/MIME certificate for {missing}", { keys, missing })
			: hasKey
				? t("No OpenPGP key for {keys}", { keys })
				: certificates.canEncrypt
					? t("No S/MIME certificate for {missing}", { missing })
					: "";
	return { protocol: null, status };
}

function composeAddress(): string {
	const available = sendingAccounts();
	return (available.find((item) => item.id === state.compose.accountId) ?? available[0])?.address ?? "";
}

async function checkComposeKeys(): Promise<void> {
	if (!state.compose.encrypt) {
		return;
	}

	const run = ++keyCheckRun;
	const recipients = [state.compose.to, state.compose.cc, state.compose.bcc].flatMap(composeRecipients);
	state.compose.keyStatus = t("Checking recipient keys");
	showKeyStatus();
	const plan = await encryptionPlan(composeAddress(), recipients);

	if (run === keyCheckRun) {
		state.compose.keyStatus = plan.status;
		showKeyStatus();
	}
}

function composeStart(): string {
	const saved = isHtmlDocument(signature.saved) ? emailDocumentFragment(signature.saved) : sanitizeComposeHtml(signature.saved);
	return `<p><br></p>${saved ? `<p><br></p><div>${saved}</div>` : ""}`;
}

function cleanEditorHtml(html: string): string {
	return isHtmlDocument(html) && !isVisualEditorDocument(html) ? sanitizeEmailDocument(html) : sanitizeComposeHtml(html);
}

function originalHtml(message: MailMessage): string {
	if (!message.html) return textToHtml(message.body.join("\n\n"));
	return isHtmlDocument(message.html) ? emailDocumentFragment(message.html) : sanitizeComposeHtml(message.html);
}

function openCompose(): void {
	if (!canWrite()) {
		return;
	}

	const availableAccounts = sendingAccounts();

	if (!state.compose.html && !state.compose.draftId) {
		state.compose.html = composeStart();
	}

	if (!availableAccounts.some((account) => account.id === state.compose.accountId)) {
		state.compose.accountId = availableAccounts[0]?.id ?? "";
	}

	state.compose.open = true;
	state.compose.sent = false;
	state.compose.error = "";
	state.compose.result = "";
}

function wipeCompose(compose: ComposeState): void {
	for (const attachment of compose.attachments) {
		attachment.content.fill(0);
	}
}

function detachCompose(): void {
	stopSendCountdown();
	clearTimeout(draftTimer);
	const previous = state.compose;
	state.compose = blankCompose();

	if (!previous.dirty || previous.sent) {
		void (draftPromise ?? Promise.resolve()).then(() => wipeCompose(previous));
		return;
	}

	void saveComposeDraft(previous).then(() => {
		if (!previous.dirty) {
			wipeCompose(previous);
			return;
		}

		if (!state.compose.open && state.compose.draftId === "" && !state.compose.dirty) {
			state.compose = previous;
		}

		toast(`${t("The draft could not be saved.")} ${previous.draftStatus.replace(/^Draft not saved\.? ?/u, "")}`.trim(), "error");
	});
}

function clearCompose(): void {
	stopSendCountdown();
	wipeCompose(state.compose);
	state.compose = blankCompose();
}

function blankCompose(): ComposeState {
	return {
		open: false,
		sent: false,
		busy: false,
		error: "",
		accountId: "",
		to: "",
		cc: "",
		bcc: "",
		showCopies: false,
		subject: "",
		html: "",
		htmlMode: false,
		result: "",
		inReplyTo: "",
		references: [],
		attachments: [],
		attaching: false,
		draftId: "",
		dirty: false,
		draftSaving: false,
		draftStatus: "",
		encrypt: false,
		sign: "default",
		keyStatus: "",
		countdown: 0,
		scheduling: false,
		scheduleAt: "",
		scheduledFor: "",
		protect: false,
		protectPassword: "",
		protectConfirm: "",
		protectHint: "",
		protectDays: PROTECTED_DEFAULT_DAYS,
		remind: false,
		remindDays: 3,
		waiting: false,
	};
}

function composeAttachmentBytes(): number {
	return state.compose.attachments.reduce((total, attachment) => total + attachment.content.byteLength, 0);
}

function composeContent(compose: ComposeState = state.compose): { text: string; html?: string } {
	if (isHtmlDocument(compose.html)) {
		const document = sanitizeEmailDocument(compose.html);
		return { text: htmlToText(document), html: document };
	}
	const clean = sanitizeComposeHtml(compose.html);
	return { text: htmlToText(clean), ...(hasHtmlFormatting(clean) && { html: messageHtml(clean) }) };
}

function encodedMessageBytes(text: string, attachmentBytes: number[]): number {
	const base64Bytes = (length: number) => Math.ceil(length / 57) * 78;
	return 16 * 1024 + base64Bytes(new TextEncoder().encode(text).byteLength) + attachmentBytes.reduce((total, bytes) => total + 1024 + base64Bytes(bytes), 0);
}

function composeTooLarge(extra: number[] = []): boolean {
	const sizes = [...state.compose.attachments.map((attachment) => attachment.content.byteLength), ...extra];
	const content = composeContent();
	return encodedMessageBytes(content.text + (content.html ?? ""), sizes) > state.mailAccounts.maxMessageBytes;
}

function composeSizeError(): string {
	return t("Attachments are too large. This server accepts messages up to {maxMessageBytes}, and files grow by about a third when sent.", {
		maxMessageBytes: humanSize(state.mailAccounts.maxMessageBytes),
	});
}

function attachmentType(value: string): string {
	const type = value.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(type) && type.length <= 255 ? type : "application/octet-stream";
}

function attachmentName(value: string): string {
	const name = value
		.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, "")
		.replace(/[\\/]/gu, "_")
		.trim();
	return (name || "attachment").slice(0, 255);
}

function addComposeAttachments(added: ComposeAttachment[]): boolean {
	if (state.compose.attachments.length + added.length > MAX_COMPOSE_ATTACHMENTS) {
		state.compose.error = t("A message can carry at most {limit} files", { limit: MAX_COMPOSE_ATTACHMENTS });
		return false;
	}

	if (composeTooLarge(added.map((attachment) => attachment.content.byteLength))) {
		state.compose.error = composeSizeError();
		return false;
	}

	state.compose.attachments.push(...added);
	state.compose.error = "";
	markComposeDirty();
	return true;
}

async function attachComposeFiles(files: File[]): Promise<void> {
	if (files.length === 0 || state.compose.busy || state.compose.attaching) {
		return;
	}

	if (composeTooLarge(files.map((file) => file.size))) {
		state.compose.error = composeSizeError();
		render();
		return;
	}

	state.compose.attaching = true;
	state.compose.error = "";
	render();
	const compose = state.compose;

	try {
		const added = await Promise.all(
			files.map(async (file) => ({ name: attachmentName(file.name), type: attachmentType(file.type), content: new Uint8Array(await file.arrayBuffer()) })),
		);

		if (state.compose !== compose || !addComposeAttachments(added)) {
			for (const attachment of added) {
				attachment.content.fill(0);
			}
		}
	} catch {
		compose.error = t("The files could not be read");
	} finally {
		compose.attaching = false;
		render();
	}
}

async function attachForwardedFiles(id: string): Promise<void> {
	const compose = state.compose;
	compose.attaching = true;
	render();

	try {
		const { email, release } = await decryptVaultMail(id);

		try {
			const added = email.attachments
				.filter((item) => item.disposition !== "inline" || !item.contentId)
				.map((item) => ({
					name: attachmentName(item.filename ?? ""),
					type: attachmentType(item.mimeType),
					content: typeof item.content === "string" ? new TextEncoder().encode(item.content) : new Uint8Array(item.content).slice(),
				}));

			if (state.compose !== compose || !addComposeAttachments(added)) {
				for (const attachment of added) {
					attachment.content.fill(0);
				}

				if (state.compose === compose) {
					compose.error = t("The original attachments were left out. {error}", { error: compose.error });
				}
			}
		} finally {
			release();
		}
	} catch {
		compose.error = t("The original attachments could not be added");
	} finally {
		compose.attaching = false;
		render();
	}
}

function removeComposeAttachment(index: number): void {
	const [removed] = state.compose.attachments.splice(index, 1);
	removed?.content.fill(0);
	markComposeDirty();

	if (state.compose.error === composeSizeError() && !composeTooLarge()) {
		state.compose.error = "";
	}
}

function base64(bytes: Uint8Array): string {
	const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;

	if (native) {
		return native.call(bytes);
	}

	let binary = "";

	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}

	return btoa(binary);
}

function syncEditor(editor: HTMLElement): void {
	if (editor.dataset.editor === "compose") {
		state.compose.html = editor.innerHTML;
		markComposeDirty();
	} else if (editor.dataset.editor === "signature") {
		signature.draft = editor.innerHTML;
	}
	saveEditorSelection(editor);
	updateEditorToolbar(editor.dataset.editor ?? "");
}

const editorSelections = new Map<string, Range>();

function selectionElement(node: Node | null): Element | null {
	return node instanceof Element ? node : (node?.parentElement ?? null);
}

function editorSelection(editor: HTMLElement): boolean {
	const selection = window.getSelection();
	return !!selection?.rangeCount && editor.contains(selection.anchorNode) && editor.contains(selection.focusNode);
}

function saveEditorSelection(editor: HTMLElement): void {
	if (editorSelection(editor)) {
		editorSelections.set(editor.dataset.editor ?? "", window.getSelection()!.getRangeAt(0).cloneRange());
	}
}

function restoreEditorSelection(editor: HTMLElement): void {
	const saved = editorSelections.get(editor.dataset.editor ?? "");
	editor.focus();
	if (!saved || !editor.contains(saved.startContainer) || !editor.contains(saved.endContainer)) return;
	const selection = window.getSelection();
	selection?.removeAllRanges();
	selection?.addRange(saved);
}

function colorHex(value: string): string | null {
	if (/^#[0-9a-f]{6}$/iu.test(value)) return value.toLowerCase();
	const rgb = value.match(/^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/iu);
	if (!rgb) return null;
	return `#${rgb
		.slice(1, 4)
		.map((part) => Math.min(255, Number(part)).toString(16).padStart(2, "0"))
		.join("")}`;
}

function updateEditorToolbar(editorName: string): void {
	const editor = root.querySelector<HTMLElement>(`[data-editor="${editorName}"]`);
	const toolbar = root.querySelector<HTMLElement>(`[data-editor-toolbar="${editorName}"]`);
	if (!editor || !toolbar || !editorSelection(editor) || toolbar.contains(document.activeElement)) return;
	const selected = selectionElement(window.getSelection()?.anchorNode ?? null);
	const block = selected?.closest("h1, h2, h3");
	const style = toolbar.querySelector<HTMLSelectElement>('[data-format-select="block"]');
	if (style) style.value = block?.tagName.toLowerCase() ?? "p";
	const size = toolbar.querySelector<HTMLSelectElement>('[data-format-select="size"]');
	if (size) {
		const sized = selected?.closest<HTMLElement>("font[size], [style*='font-size']");
		const sizes = ["", "10px", "13px", "16px", "18px", "24px", "32px", "48px"];
		const explicit = sized?.tagName === "FONT" ? sized.getAttribute("size") : String(sizes.indexOf(sized?.style.fontSize ?? ""));
		size.value = explicit && /^[1-7]$/u.test(explicit) ? explicit : "";
	}
	for (const button of toolbar.querySelectorAll<HTMLButtonElement>("[data-format][aria-pressed]")) {
		const format = button.dataset.format ?? "";
		const active =
			format === "blockquote" ? !!selected?.closest("blockquote") : format === "createLink" ? !!selected?.closest("a") : document.queryCommandState(format);
		button.setAttribute("aria-pressed", String(active));
		button.classList.toggle("active", active);
	}
	const textColor = toolbar.querySelector<HTMLInputElement>('[data-format-color="foreColor"]');
	const highlight = toolbar.querySelector<HTMLInputElement>('[data-format-color="hiliteColor"]');
	const foreground = selected && colorHex(getComputedStyle(selected).color);
	const background = selected?.closest<HTMLElement>("[style*='background-color']")?.style.backgroundColor;
	if (textColor && foreground) textColor.value = foreground;
	if (highlight && background) {
		const current = colorHex(background);
		if (current) highlight.value = current;
	}
	highlight?.closest(".editor-color-control")?.classList.toggle("active", !!background);
}

function linkAddress(value: string | null): string | null {
	const address = (value ?? "").trim();

	if (!address) {
		return null;
	}

	if (/^(?:https?:|mailto:)/iu.test(address)) {
		return address;
	}

	if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(address)) {
		return `mailto:${address}`;
	}

	return /^[^\s/]+\.[^\s]+$/u.test(address) ? `https://${address}` : null;
}

function applyFormat(format: string, editorName: string, value?: string): void {
	const editor = root.querySelector<HTMLElement>(`[data-editor="${editorName}"]`);

	if (!editor) {
		return;
	}

	restoreEditorSelection(editor);

	if (format === "blockquote") {
		const quoted = !!selectionElement(window.getSelection()?.anchorNode ?? null)?.closest("blockquote");
		document.execCommand("formatBlock", false, quoted ? "p" : "blockquote");
	} else if (format === "formatBlock" || format === "fontSize" || format === "foreColor" || format === "hiliteColor") {
		if (value) document.execCommand(format, false, value);
	} else if (format === "createLink") {
		void promptDialog({ title: t("Add a link"), label: t("Link address"), placeholder: "https://example.com", confirm: t("Add link") }).then((value) => {
			const href = linkAddress(value);

			if (!href || !editor.isConnected) {
				return;
			}

			restoreEditorSelection(editor);

			if (window.getSelection()?.isCollapsed) {
				document.execCommand("insertHTML", false, `<a href="${escapeHtml(href)}">${escapeHtml(href.replace(/^mailto:/u, ""))}</a>&nbsp;`);
			} else {
				document.execCommand("createLink", false, href);
			}

			syncEditor(editor);
		});
		return;
	} else if (format === "removeFormat") {
		document.execCommand("removeFormat");
		document.execCommand("unlink");
	} else {
		document.execCommand(format);
	}

	syncEditor(editor);
}

function renderDraftStatus(): void {
	const status = root.querySelector(".draft-status");

	if (status) {
		status.textContent = state.compose.draftStatus;
	}
}

let draftTimer: ReturnType<typeof setTimeout> | undefined;
let draftPromise: Promise<void> | undefined;
const draftQueue = new Set<ComposeState>();

function markComposeDirty(): void {
	if (!state.compose.open || state.compose.sent) {
		return;
	}

	state.compose.dirty = true;
	clearTimeout(draftTimer);
	draftTimer = setTimeout(() => void saveComposeDraft(), DRAFT_DELAY);
}

function saveComposeDraft(compose: ComposeState = state.compose): Promise<void> {
	if (compose === state.compose) {
		clearTimeout(draftTimer);
	}

	if (draftPromise) {
		draftQueue.add(compose);
		return draftPromise;
	}

	if (!compose.dirty || compose.sent || compose.busy) {
		return Promise.resolve();
	}

	const account = sendingAccounts().find((item) => item.id === compose.accountId);
	const content = composeContent(compose);
	const draftHtml = content.html && !isHtmlDocument(compose.html) ? sanitizeComposeHtml(compose.html) : content.html;
	const valid = (value: string) => composeRecipients(value).filter((address) => /^[^\s@]+@[^\s@]+$/u.test(address));
	const subject = compose.subject
		.replace(/[\r\n]+/gu, " ")
		.trim()
		.slice(0, 998);
	const envelope = {
		...(compose.draftId && { draftId: compose.draftId }),
		...(account && { from: account.address }),
		to: valid(compose.to),
		cc: valid(compose.cc),
		bcc: valid(compose.bcc),
		...(compose.inReplyTo && { inReplyTo: compose.inReplyTo }),
		...(compose.references.length > 0 && { references: compose.references }),
	};
	const readable = {
		...envelope,
		subject,
		text: content.text,
		...(draftHtml && { html: draftHtml }),
		...(compose.attachments.length > 0 && {
			attachments: compose.attachments.map((attachment) => ({ filename: attachment.name, contentType: attachment.type, content: base64(attachment.content) })),
		}),
	};
	const sender = account?.address ?? local.mailbox?.account.email ?? state.auth.email;
	const build = async () =>
		compose.encrypt
			? {
					...envelope,
					subject: "...",
					text: "",
					...(await encryptCompose(
						sender,
						envelope.to,
						envelope.cc,
						envelope.bcc,
						subject,
						{ text: content.text, ...(draftHtml && { html: draftHtml }) },
						compose,
						true,
					)),
				}
			: readable;
	compose.dirty = false;
	compose.draftSaving = true;
	compose.draftStatus = t("Saving draft");
	renderDraftStatus();
	draftPromise = (async () => {
		try {
			const draft = await build();

			const kept = localMode() ? false : await saveServerDraft(compose, draft);

			if (localMode()) {
				compose.draftId = await saveLocalDraft(compose, draft);
			}

			compose.draftStatus = kept
				? nativeApp
					? t("Draft kept on this device until the server is back")
					: t("Draft kept on this browser until the server is back")
				: t("Draft saved at {time}", { time: displayTime(new Date(), { hour: "2-digit", minute: "2-digit" }) });
		} catch (error) {
			compose.dirty = true;
			compose.draftStatus = error instanceof Error ? t("Draft not saved. {message}", { message: error.message }) : t("Draft not saved");
		} finally {
			compose.draftSaving = false;
			draftPromise = undefined;

			if (state.compose === compose) {
				renderDraftStatus();
			}
		}

		const next = draftQueue.values().next();

		if (!next.done) {
			draftQueue.delete(next.value);
			await saveComposeDraft(next.value);
		} else if (state.compose !== compose || !state.compose.open) {
			void refreshQuietly();
		}
	})();
	return draftPromise;
}

async function replaceQueuedDraft(compose: ComposeState, draft?: Record<string, unknown>): Promise<void> {
	const key = composeKeys.get(compose);
	const earlier = queued.filter(
		(change) => change.kind === "draft" && (change.compose === key || (compose.draftId !== "" && change.draft.draftId === compose.draftId)),
	);

	if (draft) {
		await enqueue({ kind: "draft", id: newChangeId(), compose: composeKey(compose), draft });
	}

	for (const change of earlier) {
		await dequeue(change.id);
	}
}

async function saveServerDraft(compose: ComposeState, draft: Parameters<typeof saveDraft>[1]): Promise<boolean> {
	if (!queueing()) {
		try {
			compose.draftId = await saveDraft(state.auth.serverUrl, draft);
			await replaceQueuedDraft(compose);
			return false;
		} catch (error) {
			if (!offlineCopy || !isOffline() || !unreachable(error)) {
				throw error;
			}
		}
	}

	await replaceQueuedDraft(compose, draft as Record<string, unknown>);
	return true;
}

async function discardDraft(): Promise<void> {
	clearTimeout(draftTimer);
	await draftPromise;
	const id = state.compose.draftId;
	await replaceQueuedDraft(state.compose).catch(() => undefined);
	clearCompose();
	render();

	if (!id) {
		return;
	}

	if (localMode()) {
		await removeLocalDraft(id).catch(reportActionError);
		return;
	}

	try {
		await deleteMailboxMessages(state.auth.serverUrl, [id]);
		localChanges += 1;
		state.messages = state.messages.filter((message) => message.id !== id);
		render();
	} catch (error) {
		reportActionError(error);
	}
}

async function openDraft(id: string): Promise<void> {
	detachCompose();
	await draftPromise;

	try {
		let opened = await decryptVaultMail(id);

		if (pgpStates.get(id)?.needsUnlock) {
			opened.release();

			if (!(await unlockOpenPgp())) {
				return;
			}

			opened = await decryptVaultMail(id);
		}

		const { email, release } = opened;

		try {
			if (pgpStates.get(id)?.kind === "locked") {
				throw new Error(t("This draft is encrypted with an OpenPGP key that is not on this device"));
			}

			clearCompose();
			state.compose.encrypt = pgpStates.get(id)?.kind === "decrypted";
			const from = mailboxes(email.from)[0]?.address?.toLowerCase();
			const available = sendingAccounts();
			const list = (value: Address[] | undefined) =>
				mailboxes(value)
					.map((item) => item.address)
					.join(", ");
			state.compose.accountId = available.find((account) => account.address.toLowerCase() === from)?.id ?? available[0]?.id ?? "";
			state.compose.to = list(email.to);
			state.compose.cc = list(email.cc);
			state.compose.bcc = list(email.bcc);
			state.compose.showCopies = Boolean(state.compose.cc || state.compose.bcc);
			state.compose.subject = email.subject ?? "";
			state.compose.html = email.html ? cleanEditorHtml(email.html) : textToHtml(email.text ?? "");
			state.compose.inReplyTo = email.inReplyTo?.match(/<[^\s<>]+>/u)?.[0] ?? "";
			state.compose.references = (email.references ?? "").match(/<[^\s<>]+>/gu)?.slice(-20) ?? [];
			state.compose.attachments = email.attachments
				.filter((item) => item.disposition !== "inline" || !item.contentId)
				.map((item) => ({
					name: attachmentName(item.filename ?? ""),
					type: attachmentType(item.mimeType),
					content: typeof item.content === "string" ? new TextEncoder().encode(item.content) : new Uint8Array(item.content).slice(),
				}));
			state.compose.draftId = id;
			state.compose.open = true;
			void checkComposeKeys();
		} finally {
			release();
		}
	} catch (error) {
		reportActionError(error);
		return;
	}

	render();
}

function closeCompose(): void {
	if (state.compose.busy || state.compose.countdown > 0) {
		return;
	}

	state.compose.open = false;

	if (state.compose.sent) {
		clearCompose();
		return;
	}

	const saved = Boolean(state.compose.draftId) && !state.compose.dirty;
	detachCompose();

	if (saved) {
		setTimeout(() => void refreshQuietly(), 0);
	}
}

function composeRecipients(value: string): string[] {
	return [
		...new Set(
			value
				.split(/[,;\n]+/u)
				.map((recipient) => recipient.trim())
				.filter(Boolean),
		),
	];
}

function composedDraft(
	address: string,
	to: string[],
	cc: string[],
	bcc: string[],
	subject: string,
	content: { text: string; html?: string },
	compose: ComposeState,
) {
	return {
		from: { name: "", address },
		to,
		cc,
		bcc,
		subject,
		text: content.text,
		html: content.html ?? "",
		attachments: compose.attachments,
		...(compose.inReplyTo && { inReplyTo: compose.inReplyTo }),
		...(compose.references.length > 0 && { references: compose.references }),
	};
}

async function encryptCompose(
	address: string,
	to: string[],
	cc: string[],
	bcc: string[],
	subject: string,
	content: { text: string; html?: string },
	compose = state.compose,
	selfOnly = false,
): Promise<{ openpgp: string } | { smime: SmimeBody }> {
	if (!(await ensureKeyring())) {
		throw new Error(t("Your keys could not be loaded"));
	}

	if (keyring.protection === "locked" && !selfOnly) {
		await unlockOpenPgp();
	}

	const draft = composedDraft(address, to, cc, bcc, subject, content, compose);

	if (selfOnly) {
		const certified = keyring.own.length === 0 && keyring.protection !== "locked" && (await smimeReadiness(address, [])).canEncrypt;
		return certified ? { smime: await encryptDraftSmime(draft, { selfOnly }) } : { openpgp: await encryptDraft(draft, { selfOnly }) };
	}

	const plan = await encryptionPlan(address, [...to, ...cc, ...bcc]);

	if (plan.protocol === "smime") {
		return { smime: await encryptDraftSmime(draft) };
	}

	if (plan.protocol === "openpgp" || (keyring.own.length > 0 && keyring.smime.length === 0)) {
		return { openpgp: await encryptDraft(draft) };
	}

	throw new Error(t("{status}. Add what is missing under Settings or turn off encryption", { status: plan.status }));
}

async function signCompose(
	address: string,
	to: string[],
	cc: string[],
	bcc: string[],
	subject: string,
	content: { text: string; html?: string },
): Promise<{ openpgpSigned: PgpSignedBody } | { smime: SmimeBody } | undefined> {
	const choice = state.compose.sign;

	if (choice === "off" || (choice === "default" && !signsByDefault())) {
		return undefined;
	}

	if (!(await ensureKeyring())) {
		throw new Error(t("Your keys could not be loaded"));
	}

	if (keyring.protection === "locked") {
		await unlockOpenPgp();
	}

	if (keyring.protection === "locked") {
		throw new Error(t("Unlock your keys to sign this message or turn off signing"));
	}

	await syncSmime();
	const method = composeSignMethod(address);

	if (!method) {
		return undefined;
	}

	const draft = composedDraft(address, to, cc, bcc, subject, content, state.compose);
	return method === "openpgp" ? { openpgpSigned: await signDraftOpenPgp(draft) } : { smime: await signDraft(draft) };
}

let sendTimer: ReturnType<typeof setInterval> | undefined;

async function dropSentDraft(): Promise<void> {
	if (!state.compose.draftId) {
		return;
	}

	const draftId = state.compose.draftId;
	state.compose.draftId = "";

	if (localMode()) {
		await removeLocalDraft(draftId).catch(() => undefined);
		return;
	}

	await deleteMailboxMessages(state.auth.serverUrl, [draftId]).catch(() => undefined);
}

const REMIND_CHOICES = [1, 2, 3, 7, 14];

const reminderState = fresh({
	loaded: false,
	snoozed: new Map<string, { wakeAt: string; wokeAt: string | null; returnMailbox: string }>(),
	followUps: new Map<string, { remindAt: string; dueAt: string | null }>(),
	hashes: new Map<string, string>(),
	panel: null as { kind: "snooze" | "follow-up"; ids: string[]; at: string } | null,
	busy: false,
});

function resetReminders(): void {
	reminderState.loaded = false;
	reminderState.snoozed = new Map();
	reminderState.followUps = new Map();
	reminderState.hashes = new Map();
	reminderState.panel = null;
	reminderState.busy = false;
}

function remindersAvailable(): boolean {
	return state.auth.stage === "ready" && nativeAccountView() !== null;
}

function bareMessageId(value: string | undefined): string {
	return /^\s*<([^<>\s]{1,990})>\s*$/u.exec(value ?? "")?.[1] ?? "";
}

async function reminderHash(messageId: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${state.auth.account?.id ?? ""}\n${messageId}`));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashMessageIds(values: Array<string | undefined>): Promise<void> {
	for (const value of values) {
		const bare = bareMessageId(value);

		if (bare && !reminderState.hashes.has(bare)) {
			reminderState.hashes.set(bare, await reminderHash(bare));
		}
	}
}

function followUpHash(message: MailMessage): string | undefined {
	const bare = bareMessageId(message.messageId);
	return bare ? reminderState.hashes.get(bare) : undefined;
}

function followUpFor(message: MailMessage): { remindAt: string; dueAt: string | null } | undefined {
	const hash = followUpHash(message);
	return hash ? reminderState.followUps.get(hash) : undefined;
}

function dueFollowUp(message: MailMessage): string | undefined {
	return message.folder === "sent" && message.indexed ? (followUpFor(message)?.dueAt ?? undefined) : undefined;
}

function liftTime(id: string, messageId: string | undefined): number {
	const woke = reminderState.snoozed.get(id)?.wokeAt;
	const bare = bareMessageId(messageId);
	const hash = bare ? reminderState.hashes.get(bare) : undefined;
	const due = hash ? reminderState.followUps.get(hash)?.dueAt : undefined;
	return Math.max(woke ? Date.parse(woke) || 0 : 0, due ? Date.parse(due) || 0 : 0);
}

function sortTimes(id: string, messageId: string | undefined, base: number): { dateTime: number; sortTime: number } {
	return { dateTime: base, sortTime: Math.max(base, liftTime(id, messageId)) };
}

function relift(): void {
	state.messages = state.messages
		.map((message) => {
			const sortTime = Math.max(message.dateTime ?? message.sortTime ?? 0, liftTime(message.id, message.messageId));

			if (sortTime === message.sortTime) {
				return message;
			}

			const updated = { ...message, sortTime };

			if (messageCache.has(message.id)) {
				messageCache.set(message.id, updated);
			}

			return updated;
		})
		.sort((left, right) => (right.sortTime ?? 0) - (left.sortTime ?? 0));
}

async function applyReminders(value: MailReminders): Promise<void> {
	reminderState.snoozed = new Map(value.snoozed.map((item) => [item.id, { wakeAt: item.wakeAt, wokeAt: item.wokeAt, returnMailbox: item.returnMailbox }]));
	reminderState.followUps = new Map(value.followUps.map((item) => [item.hash, { remindAt: item.remindAt, dueAt: item.dueAt }]));
	reminderState.loaded = true;

	if (reminderState.followUps.size > 0) {
		await hashMessageIds(state.messages.filter((message) => message.folder === "sent").map((message) => message.messageId));
	}

	relift();
}

async function matchLoadedFollowUps(): Promise<void> {
	if (reminderState.followUps.size === 0) {
		return;
	}

	await hashMessageIds(state.messages.filter((message) => message.folder === "sent").map((message) => message.messageId));
	relift();
}

function canSnooze(message: MailMessage): boolean {
	const place = message.folder === "inbox" || message.folder === "archive" || message.folder.startsWith("custom:");

	if (localMode()) {
		return local.snooze !== null && place && Boolean(message.messageId);
	}

	return remindersAvailable() && message.indexed === true && place;
}

function snoozeReturnFolder(returnMailbox: string): string {
	return localMode() ? (local.mailbox?.folderId(returnMailbox) ?? "inbox") : folderIdFor(returnMailbox);
}

function canRemind(): boolean {
	return remindersAvailable() && composingFromNativeMailbox() && !state.compose.protect && !state.compose.scheduling;
}

function followUpTarget(message: MailMessage, conversation?: Conversation<MailMessage>): MailMessage | undefined {
	if (!remindersAvailable()) {
		return undefined;
	}

	return [...(conversation ? conversation.members : [message])]
		.reverse()
		.find((member) => member.folder === "sent" && member.indexed === true && bareMessageId(member.messageId) !== "");
}

function reminderWhen(date: Date): string {
	return displayDateTime(date, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function snoozePresets(now = new Date()): Array<{ label: string; at: Date }> {
	const at = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0, 0, 0);
	const later = new Date(now.valueOf() + 3 * 60 * 60_000);
	later.setMinutes(0, 0, 0);
	const untilSaturday = (6 - now.getDay() + 7) % 7;
	const untilMonday = (8 - now.getDay()) % 7 || 7;
	return [
		...(later.toDateString() === now.toDateString() && later.getHours() >= 8 && later.getHours() <= 20 ? [{ label: t("In a few hours"), at: later }] : []),
		{ label: t("Tomorrow morning"), at: at(1, 8) },
		...(untilSaturday > 1 && untilSaturday < 6 ? [{ label: t("This weekend"), at: at(untilSaturday, 9) }] : []),
		...(untilMonday > 1 ? [{ label: t("Monday morning"), at: at(untilMonday, 8) }] : []),
		{ label: t("In a week"), at: at(7, 8) },
	].slice(0, 4);
}

function followUpPresets(now = new Date()): Array<{ label: string; at: Date }> {
	const at = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9, 0, 0, 0);
	return [
		{ label: t("Tomorrow"), at: at(1) },
		{ label: t("In 3 days"), at: at(3) },
		{ label: t("In a week"), at: at(7) },
		{ label: t("In 2 weeks"), at: at(14) },
	];
}

function reminderTag(conversation: Conversation<MailMessage>): string {
	if (!reminderState.loaded) {
		return "";
	}

	const tag = (name: string, text: string) => `<span class="tag reminder-tag">${icon(name, 12)}${escape(text)}</span>`;

	if (conversation.inFolder.some((member) => dueFollowUp(member))) {
		return tag("bell", t("No reply yet"));
	}

	if (state.folder === "snoozed") {
		const entry = conversation.inFolder.map((member) => reminderState.snoozed.get(member.id)).find((item) => item && !item.wokeAt);
		return entry ? tag("clock", reminderWhen(new Date(entry.wakeAt))) : "";
	}

	const pending = state.folder === "sent" ? conversation.inFolder.map(followUpFor).find((item) => item && !item.dueAt) : undefined;

	if (pending) {
		return tag("bell", reminderWhen(new Date(pending.remindAt)));
	}

	return conversation.inFolder.some((member) => member.unread && reminderState.snoozed.get(member.id)?.wokeAt) ? tag("clock", t("Snoozed")) : "";
}

function reminderActions(message: MailMessage, conversation?: Conversation<MailMessage>): string {
	const thread = conversation ? ` data-thread="1"` : "";

	if (canSnooze(message)) {
		return `<button class="reply-extra" data-action="snooze-message" data-message="${message.id}"${thread} aria-label="${conversation ? t("Snooze conversation") : t("Snooze")}" title="${conversation ? t("Snooze conversation") : t("Snooze")}">${icon("clock", 17)}<span>${t("Snooze")}</span></button>`;
	}

	const target = followUpTarget(message, conversation);

	return target && !followUpFor(target)
		? `<button class="reply-extra" data-action="follow-up-message" data-message="${target.id}" aria-label="${t("Remind me if nobody replies")}" title="${t("Remind me if nobody replies")}">${icon("bell", 17)}<span>${t("Remind me")}</span></button>`
		: "";
}

function reminderDialog(): string {
	const panel = reminderState.panel;

	if (!panel) {
		return "";
	}

	const now = new Date();
	const latest = new Date(now.valueOf() + 365 * 24 * 60 * 60_000);
	const busy = reminderState.busy ? "disabled" : "";
	const snooze = panel.kind === "snooze";
	const options = (snooze ? snoozePresets(now) : followUpPresets(now))
		.map(
			(preset) =>
				`<button type="button" class="reminder-option" data-action="reminder-preset" data-at="${escape(preset.at.toISOString())}" ${busy}><strong>${escape(preset.label)}</strong><span>${escape(reminderWhen(preset.at))}</span></button>`,
		)
		.join("");
	return `<div class="compose-overlay reminder-overlay"><section class="compose-card reminder-card" role="dialog" aria-modal="true" aria-labelledby="reminder-title"><div class="compose-header"><div><span class="eyebrow">${snooze ? t("Snooze") : t("Reply reminder")}</span><h2 id="reminder-title">${snooze ? t("Snooze until") : t("Remind me if nobody replies")}</h2></div><button type="button" class="icon-button" data-action="reminder-close" aria-label="${t("Close")}" title="${t("Close")}">${icon("x", 19)}</button></div><div class="reminder-content"><p class="reminder-intro">${escape(snooze ? t("The message waits in Snoozed and comes back unread at the time you pick.") : t("If nobody in the conversation replies by then, the message comes back to the top of your Inbox."))}</p><div class="reminder-options">${options}</div><label class="reminder-custom" for="reminder-at"><span>${t("Another time")}</span><input id="reminder-at" name="reminder-at" type="datetime-local" data-input="reminder-at" value="${escape(panel.at)}" min="${localInputValue(now)}" max="${localInputValue(latest)}"></label></div><div class="security-modal-footer reminder-footer"><button type="button" class="secondary-button" data-action="reminder-close">${t("Cancel")}</button><button type="button" class="primary-button" data-action="reminder-custom" ${busy}>${snooze ? t("Snooze") : t("Set reminder")}</button></div></section></div>`;
}

function reminderNotice(message: MailMessage, conversation?: Conversation<MailMessage>): string {
	if (!reminderState.loaded) {
		return "";
	}

	const thread = conversation ? ` data-thread="1"` : "";
	const notice = (name: string, text: string, actions: string) =>
		`<div class="remote-notice reminder-notice"><span>${icon(name, 15)}${escape(text)}</span><div class="remote-actions">${actions}</div></div>`;
	const snoozed = (conversation ? conversation.inFolder : [message])
		.filter((member) => member.folder === "snoozed")
		.map((member) => reminderState.snoozed.get(member.id))
		.find((item) => item && !item.wokeAt);

	if (snoozed) {
		return notice(
			"clock",
			localMode()
				? t("Snoozed until {time}. It comes back to {folder} unread the next time this app is open after that.", {
						time: scheduleTimeText(new Date(snoozed.wakeAt)),
						folder:
							folderItems().find((item) => item.id === snoozeReturnFolder(snoozed.returnMailbox))?.label ?? (localMode() ? t("Inbox") : snoozed.returnMailbox),
					})
				: t("Snoozed until {time}. It comes back to {folder} unread.", {
						time: scheduleTimeText(new Date(snoozed.wakeAt)),
						folder:
							folderItems().find((item) => item.id === snoozeReturnFolder(snoozed.returnMailbox))?.label ?? (localMode() ? t("Inbox") : snoozed.returnMailbox),
					}),
			`<button data-action="unsnooze-message" data-message="${message.id}"${thread}>${t("Unsnooze")}</button>`,
		);
	}

	if (localMode() && message.folder === "snoozed") {
		return notice(
			"clock",
			t("This message was snoozed on another device or in another app, so this device does not know when it is due."),
			`<button data-action="unsnooze-message" data-message="${message.id}"${thread}>${t("Unsnooze")}</button>`,
		);
	}

	const target = followUpTarget(message, conversation);
	const followUp = target ? followUpFor(target) : undefined;
	const hash = target ? followUpHash(target) : undefined;

	if (!target || !followUp || !hash) {
		return "";
	}

	const done = `<button data-action="follow-up-cancel" data-hash="${escape(hash)}">${followUp.dueAt ? t("Done") : t("Cancel reminder")}</button>`;
	return followUp.dueAt
		? notice(
				"bell",
				target.id === message.id
					? t("Nobody has replied to this message yet.")
					: t("Nobody has replied to your message from {date} yet.", { date: target.date }),
				`<button data-action="follow-up-message" data-message="${target.id}">${t("Remind me again")}</button>${done}`,
			)
		: notice("bell", t("RabbitMail reminds you {time} if nobody replies.", { time: scheduleTimeText(new Date(followUp.remindAt)) }), done);
}

function remindPanel(): string {
	const options = REMIND_CHOICES.map(
		(days) => `<option value="${days}" ${days === state.compose.remindDays ? "selected" : ""}>${protectExpiryLabel(days)}</option>`,
	).join("");
	return `
        <div class="protect-panel remind-panel" role="group" aria-label="${t("Reply reminder")}">
          <p class="protect-intro">${icon("bell", 16)}<span>${t("If nobody replies in time, the message comes back to the top of your Inbox and you get a notification. A reply from anyone in the conversation cancels it.")}</span></p>
          <div class="protect-fields">
            <label for="remind-days"><span>${t("Remind me after")}</span><select id="remind-days" data-input="remind-days">${options}</select></label>
          </div>
        </div>`;
}

async function applyReminderPanel(at: Date): Promise<void> {
	const panel = reminderState.panel;

	if (!panel || reminderState.busy) {
		return;
	}

	reminderState.busy = true;
	render();

	try {
		if (panel.kind === "snooze") {
			await snoozeIds(panel.ids, at);
		} else {
			await remindAbout(panel.ids[0] ?? "", at);
		}

		reminderState.panel = null;
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The reminder could not be saved"), "error");
	} finally {
		reminderState.busy = false;
		render();
	}
}

async function snoozeLocal(ids: string[], at: Date): Promise<void> {
	const snooze = local.snooze;

	if (!snooze) {
		return;
	}

	const snoozed = await snooze.snooze(ids, at);

	if (state.folder !== "snoozed") {
		selectAfterRemoval(snoozed);
	}

	publishLocal();
	scheduleLocalWake();
	syncLocalFolder("snoozed");
	toast(t("Snoozed until {time}", { time: scheduleTimeText(at) }), "success");
}

async function unsnoozeLocal(ids: string[]): Promise<void> {
	const snooze = local.snooze;

	if (!snooze) {
		return;
	}

	try {
		local.filters?.ignore(ids.map((id) => local.mailbox?.entry(id)?.summary.messageId));
		const returning = await snooze.unsnooze(ids);

		if (state.folder === "snoozed") {
			selectAfterRemoval([...returning.keys()]);
		}

		publishLocal();
		scheduleLocalWake();
		render();
		for (const folder of new Set(returning.values())) syncLocalFolder(folder);
	} catch (error) {
		reportActionError(error);
	}
}

function scheduleLocalWake(): void {
	clearTimeout(local.wakeTimer);
	const next = local.snooze?.next();

	if (next === null || next === undefined) {
		return;
	}

	const wait = next - Date.now();
	local.wakeTimer = setTimeout(() => void refreshLocal(false), wait > 0 ? Math.min(wait + 1000, 60 * 60_000) : 5 * 60_000);
}

async function runLocalAutomation(): Promise<void> {
	const { filters: rules, snooze } = local;

	try {
		await rules?.run();
		const woken = (await snooze?.wake()) ?? [];

		if (woken.length > 0) {
			rules?.ignore(woken);
			await rules?.run();
		}

		local.automationError = "";
	} catch (error) {
		const message = localErrorText(error);

		if (message !== local.automationError && state.sync.status !== "error") {
			toast(t("Filters and snoozed mail could not be handled. {message}", { message }), "error");
		}

		local.automationError = message;
	}

	scheduleLocalWake();
}

async function snoozeIds(ids: string[], at: Date): Promise<void> {
	if (localMode()) {
		await snoozeLocal(ids, at);
		return;
	}

	const wanted = new Set(ids);
	const snoozing = state.messages.filter((item) => wanted.has(item.id) && item.indexed).map((item) => item.id);

	if (snoozing.length === 0) {
		return;
	}

	const result = await snoozeMessages(state.auth.serverUrl, snoozing, at);
	refreshKeptSoon();

	if (state.folder !== "snoozed") {
		selectAfterRemoval(snoozing);
	}

	changeMessages(snoozing, (item) => ({ ...item, folder: "snoozed" }));
	await applyReminders(result);
	toast(t("Snoozed until {time}", { time: scheduleTimeText(at) }), "success");
}

async function unsnooze(ids: string[]): Promise<void> {
	if (localMode()) {
		await unsnoozeLocal(ids);
		return;
	}

	const returning = new Map(ids.map((id) => [id, folderIdFor(reminderState.snoozed.get(id)?.returnMailbox ?? "INBOX")]));

	try {
		const result = await unsnoozeMessages(state.auth.serverUrl, ids);
		refreshKeptSoon();

		if (state.folder === "snoozed") {
			selectAfterRemoval(ids);
		}

		changeMessages(ids, (item) => (item.folder === "snoozed" ? { ...item, folder: returning.get(item.id) ?? "inbox" } : item));
		await applyReminders(result);
		render();
	} catch (error) {
		reportActionError(error);
	}
}

async function remindAbout(id: string, at: Date): Promise<void> {
	const message = state.messages.find((item) => item.id === id);
	const bare = bareMessageId(message?.messageId);

	if (!message || !bare) {
		throw new Error(t("This message has no Message-ID, so replies to it cannot be recognized"));
	}

	await hashMessageIds([message.messageId]);
	await applyReminders(await setFollowUp(state.auth.serverUrl, `<${bare}>`, at));
	toast(t("RabbitMail reminds you {time} if nobody replies", { time: scheduleTimeText(at) }), "success");
}

async function cancelReminder(hash: string): Promise<void> {
	try {
		await applyReminders(await cancelFollowUp(state.auth.serverUrl, hash));
		render();
	} catch (error) {
		reportActionError(error);
	}
}

async function rememberReply(messageId: string): Promise<string> {
	const at = new Date(Date.now() + state.compose.remindDays * 24 * 60 * 60_000);

	try {
		await hashMessageIds([messageId]);
		await applyReminders(await setFollowUp(state.auth.serverUrl, messageId, at));
		return t("RabbitMail reminds you {time} if nobody replies", { time: scheduleTimeText(at) });
	} catch {
		return t("The reply reminder could not be set");
	}
}

async function clearAnsweredFollowUps(values: string[]): Promise<void> {
	if (![...reminderState.followUps.values()].some((item) => item.dueAt)) {
		return;
	}

	const ids = values.map((value) => (value.startsWith("<") ? value : `<${value}>`));
	await hashMessageIds(ids);

	for (const value of ids) {
		const hash = reminderState.hashes.get(bareMessageId(value));

		if (hash && reminderState.followUps.get(hash)?.dueAt) {
			await cancelReminder(hash);
		}
	}
}

const scheduledState = fresh({
	items: [] as ScheduledMessage[],
	loaded: false,
	loading: false,
	busy: "",
});

function showScheduledNav(): boolean {
	return !serverless() && (state.mailAccounts.scheduledLimit > 0 || scheduledState.items.length > 0);
}

function canSchedule(): boolean {
	if (serverless() || state.mailAccounts.scheduledLimit <= 0) {
		return false;
	}

	return composingFromNativeMailbox();
}

function localInputValue(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function scheduleTimeText(date: Date): string {
	const today = new Date();
	const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
	const time = displayTime(date, { hour: "2-digit", minute: "2-digit" });

	if (date.toDateString() === today.toDateString()) {
		return t("today at {time}", { time });
	}

	if (date.toDateString() === tomorrow.toDateString()) {
		return t("tomorrow at {time}", { time });
	}

	return t("on {date} at {time}", {
		date: displayDate(date, { weekday: "long", day: "numeric", month: "long", ...(date.getFullYear() !== today.getFullYear() && { year: "numeric" }) }),
		time,
	});
}

function schedulePresets(now = new Date()): Array<{ label: string; at: Date }> {
	const at = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0, 0, 0);
	const untilMonday = (8 - now.getDay()) % 7 || 7;
	const presets = [
		...(now.getHours() < 17 ? [{ label: t("This evening"), at: at(0, 18) }] : []),
		{ label: t("Tomorrow morning"), at: at(1, 8) },
		{ label: t("Tomorrow afternoon"), at: at(1, 13) },
		...(untilMonday > 1 ? [{ label: t("Monday morning"), at: at(untilMonday, 8) }] : []),
	];
	return presets;
}

function composingFromNativeMailbox(): boolean {
	const available = sendingAccounts();
	const account = available.find((item) => item.id === state.compose.accountId) ?? available[0];
	const primary = nativeAccountView();
	return Boolean(primary && account && (account.id === primary.id || account.id.startsWith(`${primary.id}:`)));
}

function canProtect(): boolean {
	return !serverless() && state.mailAccounts.protectedMessages && composingFromNativeMailbox();
}

function protectExpiryLabel(days: number): string {
	if (days % 7 === 0 && days <= 28) return plural(days / 7, "{count} week", "{count} weeks");
	return plural(days, "{count} day", "{count} days");
}

function protectPanel(): string {
	const days = PROTECTED_EXPIRY_CHOICES.map(
		(choice) => `<option value="${choice}" ${choice === state.compose.protectDays ? "selected" : ""}>${protectExpiryLabel(choice)}</option>`,
	).join("");
	return `
        <div class="protect-panel" role="group" aria-label="${t("Password protect")}">
          <p class="protect-intro">${icon("shield", 16)}<span>${t("Recipients get a link to a secure page instead of the message, and open it with this password. Tell them the password another way, for example in person or by phone. Replies written on the page arrive in your Inbox.")}</span></p>
          <div class="protect-fields">
            <label for="protect-password"><span>${t("Password")}</span><input id="protect-password" type="password" data-input="protect-password" value="${escape(state.compose.protectPassword)}" autocomplete="new-password" spellcheck="false"></label>
            <label for="protect-confirm"><span>${t("Repeat password")}</span><input id="protect-confirm" type="password" data-input="protect-confirm" value="${escape(state.compose.protectConfirm)}" autocomplete="new-password" spellcheck="false"></label>
            <label for="protect-hint"><span>${t("Hint, shown before the password (optional)")}</span><input id="protect-hint" data-input="protect-hint" value="${escape(state.compose.protectHint)}" maxlength="200" autocomplete="off" placeholder="${t("The street where we met")}"></label>
            <label for="protect-days"><span>${t("Can be opened for")}</span><select id="protect-days" data-input="protect-days">${days}</select></label>
          </div>
        </div>`;
}

function clearComposeError(): void {
	if (state.compose.error) {
		state.compose.error = "";
		root.querySelector(".compose-error")?.remove();
	}
}

function protectRecipients(): string[] {
	return [
		...new Set(
			[...composeRecipients(state.compose.to), ...composeRecipients(state.compose.cc), ...composeRecipients(state.compose.bcc)].map((address) =>
				address.toLowerCase(),
			),
		),
	];
}

function protectProblem(native: boolean): string {
	if (!native || !canProtect()) {
		return t("Only your RabbitMail mailbox can send password-protected messages");
	}

	if (protectRecipients().length > PROTECTED_MAX_RECIPIENTS) {
		return t("A password-protected message can go to at most {limit} people", { limit: PROTECTED_MAX_RECIPIENTS });
	}

	if ([...state.compose.protectPassword].length < PROTECTED_MIN_PASSWORD) {
		return t("Choose a password with at least {length} characters", { length: PROTECTED_MIN_PASSWORD });
	}

	if (state.compose.protectPassword !== state.compose.protectConfirm) {
		return t("The two passwords do not match");
	}

	const content = composeContent();

	if (
		protectedPayloadBytes({
			subject: state.compose.subject,
			text: content.text,
			...(content.html && { html: content.html }),
			attachments: state.compose.attachments,
		}) > PROTECTED_MAX_PAYLOAD_BYTES
	) {
		return t("A password-protected message can be up to {size} with its attachments", { size: humanSize(PROTECTED_MAX_PAYLOAD_BYTES) });
	}

	return "";
}

async function sendProtectedCompose(from: string | undefined, subject: string, content: { text: string; html?: string }): Promise<void> {
	const payload = encodeProtectedPayload({
		subject,
		text: content.text,
		...(content.html && { html: content.html }),
		sentAt: new Date().toISOString(),
		attachments: state.compose.attachments.map((attachment) => ({ name: attachment.name, type: attachment.type, content: attachment.content })),
	});
	const sealed = await sealProtectedMessage(state.compose.protectPassword, payload);
	payload.fill(0);
	const result = await createProtectedMessage(state.auth.serverUrl, {
		...(from && { from }),
		to: protectRecipients(),
		hint: state.compose.protectHint.trim(),
		expiresInDays: state.compose.protectDays,
		envelope: sealed.envelope,
		access: sealed.access,
		secret: sealed.secret,
	});
	state.compose.protectPassword = "";
	state.compose.protectConfirm = "";
	state.compose.sent = true;
	state.compose.dirty = false;
	await dropSentDraft();
	const until = displayDate(new Date(result.expiresAt), { day: "numeric", month: "long", year: "numeric" });
	const failed = result.failed.length > 0 ? ` ${t("The link could not be sent to {failed}.", { failed: result.failed.join(", ") })}` : "";
	state.compose.result = `${plural(result.sent.length, "{count} person got a link to a secure page that opens with your password until {until}. Remember to tell them the password another way.", "{count} people got a link to a secure page that opens with your password until {until}. Remember to tell them the password another way.", { until })}${failed}`;
	await synchronizeVaultIndex();
}

function schedulePanel(): string {
	const now = new Date();
	const presets = schedulePresets(now)
		.map(
			(preset) =>
				`<button type="button" class="schedule-preset" data-action="schedule-preset" data-at="${escape(preset.at.toISOString())}"><strong>${escape(preset.label)}</strong><small>${escape(displayDateTime(preset.at, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}</small></button>`,
		)
		.join("");
	const latest = new Date(now.valueOf() + 365 * 24 * 60 * 60_000);
	return `
        <div class="schedule-panel" role="group" aria-label="${t("Send later")}">
          <div class="schedule-presets">${presets}</div>
          <div class="schedule-custom">
            <label for="schedule-at"><span>${t("Or pick a date and time")}</span><input id="schedule-at" name="schedule-at" type="datetime-local" data-input="schedule-at" value="${escape(state.compose.scheduleAt)}" min="${localInputValue(now)}" max="${localInputValue(latest)}"></label>
            <button type="button" class="secondary-button" data-action="schedule-custom">${t("Schedule")}</button>
          </div>
        </div>`;
}

async function loadScheduled(): Promise<void> {
	if (serverless() || !state.auth.account || scheduledState.loading) {
		return;
	}

	scheduledState.loading = true;

	try {
		const response = await scheduledMessages(state.auth.serverUrl);
		scheduledState.items = response.scheduled;
		state.mailAccounts.scheduledLimit = response.limit;
		scheduledState.loaded = true;
	} catch (error) {
		if (state.view === "scheduled") {
			reportActionError(error);
		}
	} finally {
		scheduledState.loading = false;

		if (!state.compose.open) {
			render();
		}
	}
}

function scheduledRecipients(item: ScheduledMessage): string {
	const all = [...item.to, ...item.cc, ...item.bcc];
	return all.length > 3 ? t("{slice} and {count} more", { slice: all.slice(0, 3).join(", "), count: all.length - 3 }) : all.join(", ");
}

function scheduledRow(item: ScheduledMessage): string {
	const busy = scheduledState.busy === item.id;
	const sending = item.status === "sending";
	const failed = item.status === "failed";
	const disabled = busy || sending ? "disabled" : "";
	const subject = item.encrypted ? t("Encrypted message") : item.subject || t("No subject");
	const details = [
		`${t("To")} ${scheduledRecipients(item)}`,
		...(item.attachments > 0 ? [plural(item.attachments, "{count} attachment", "{count} attachments")] : []),
		...(item.from ? [t("From {from}", { from: item.from })] : []),
	];
	const when = sending
		? `<span class="scheduled-sending">${t("Sending now")}</span>`
		: `<label class="scheduled-time" for="scheduled-time-${escape(item.id)}"><span>${failed ? t("Not sent") : t("Sends")}</span><input id="scheduled-time-${escape(item.id)}" type="datetime-local" data-change="scheduled-time" data-id="${escape(item.id)}" value="${escape(localInputValue(new Date(item.sendAt)))}" required ${disabled}></label>`;
	return `
      <article class="scheduled-item${failed ? " failed" : ""}">
        <span class="scheduled-icon">${icon(failed ? "alert" : "clock", 18)}</span>
        <div class="scheduled-main">
          <strong>${item.encrypted ? `${icon("lock", 13)} ` : ""}${escape(subject)}</strong>
          <small>${escape(details.join(", "))}</small>
          ${failed && item.error ? `<p class="scheduled-error">${escape(item.error)}</p>` : ""}
        </div>
        ${when}
        <div class="scheduled-actions">
          ${sending ? "" : `<button type="button" class="table-action" data-action="scheduled-send-now" data-id="${escape(item.id)}" ${disabled}>${failed ? t("Try again now") : t("Send now")}</button>`}
          ${sending || item.encrypted ? "" : `<button type="button" class="table-action" data-action="scheduled-edit" data-id="${escape(item.id)}" ${disabled}>${t("Edit")}</button>`}
          ${sending ? "" : `<button type="button" class="table-action danger" data-action="scheduled-cancel" data-id="${escape(item.id)}" ${disabled}>${failed ? t("Delete") : t("Cancel")}</button>`}
        </div>
      </article>`;
}

function scheduledScreen(): string {
	const items = scheduledState.items;
	const limit = state.mailAccounts.scheduledLimit;
	const body =
		!scheduledState.loaded && scheduledState.loading
			? `<div class="domain-loading"><span class="auth-spinner"></span><p>${t("Loading scheduled messages")}</p></div>`
			: items.length === 0
				? `<div class="scheduled-empty">${icon("clock", 28)}<h3>${t("Nothing scheduled")}</h3><p>${t("Write a message and choose Schedule next to Send to deliver it later.")}</p></div>`
				: items.map(scheduledRow).join("");
	return `
    <section class="scheduled-pane">
      <div class="calendar-toolbar">
        <button type="button" class="mobile-menu icon-button" data-action="mobile-navigation" aria-label="${t("Open navigation")}">${icon("menu", 20)}</button>
        <div class="calendar-heading"><span class="eyebrow">${limit > 0 ? t("{count} of {limit} used", { count: items.length, limit }) : t("Scheduled sending is off")}</span><h2>${t("Scheduled")}</h2></div>
        <button type="button" class="primary-button" data-action="compose">${icon("pen", 16)}<span>${t("New message")}</span></button>
      </div>
      <div class="scheduled-list">${body}</div>
    </section>`;
}

async function scheduledAction(id: string, work: () => Promise<string | void>): Promise<void> {
	if (scheduledState.busy) {
		return;
	}

	scheduledState.busy = id;
	render();

	try {
		const message = await work();

		if (message) {
			toast(message, "success");
		}
	} catch (error) {
		reportActionError(error);
		void loadScheduled();
	} finally {
		scheduledState.busy = "";
		render();
	}
}

function replaceScheduled(item: ScheduledMessage): void {
	scheduledState.items = scheduledState.items
		.map((entry) => (entry.id === item.id ? item : entry))
		.sort((left, right) => left.sendAt.localeCompare(right.sendAt));
}

function composeAgain(content: Parameters<typeof sendQueuedMail>[1]): void {
	detachCompose();
	const available = sendingAccounts();
	const primary = nativeAccountView();
	const from = (content.from ?? primary?.address ?? "").toLowerCase();
	const native = (account: MailAccount) => Boolean(primary && (account.id === primary.id || account.id.startsWith(`${primary.id}:`)));
	state.compose.accountId = available.find((account) => native(account) && account.address.toLowerCase() === from)?.id ?? primary?.id ?? available[0]?.id ?? "";
	state.compose.to = content.to.join(", ");
	state.compose.cc = (content.cc ?? []).join(", ");
	state.compose.bcc = (content.bcc ?? []).join(", ");
	state.compose.showCopies = Boolean(state.compose.cc || state.compose.bcc);
	state.compose.subject = content.subject;
	state.compose.html = content.html ? cleanEditorHtml(content.html) : textToHtml(content.text);
	state.compose.inReplyTo = content.inReplyTo ?? "";
	state.compose.references = content.references ?? [];
	state.compose.attachments = (content.attachments ?? []).map((item) => ({
		name: attachmentName(item.filename),
		type: attachmentType(item.contentType),
		content: Uint8Array.from(atob(item.content), (character) => character.charCodeAt(0)),
	}));
	state.compose.open = true;
	markComposeDirty();
}

async function editQueuedSend(id: string): Promise<void> {
	const change = queued.find((item): item is QueuedSend => item.id === id && item.kind === "send" && item.editable);

	if (!change) {
		return;
	}

	await dequeue(id);
	state.storageDetailsOpen = false;
	composeAgain(change.message as unknown as Parameters<typeof sendQueuedMail>[1]);
	state.compose.draftId = change.draftId ?? "";
	render();
}

async function removeQueuedSend(id: string): Promise<void> {
	const change = queued.find((item): item is QueuedSend => item.id === id && item.kind === "send");

	if (
		!change ||
		!(await confirmDialog({
			title: t("Remove this message?"),
			message: change.draftId ? t("It is not sent. The draft saved before stays in Drafts.") : t("It is not sent and cannot be brought back."),
			confirm: t("Remove message"),
			danger: true,
		}))
	) {
		return;
	}

	await dequeue(id);
	render();
}

function queuedSummary(): string {
	const failed = failedSends().length;
	return [waitingText(queued), failed > 0 ? plural(failed, "{count} message could not be sent", "{count} messages could not be sent") : ""]
		.filter(Boolean)
		.join(". ");
}

async function keepQueuedOrConfirm(title: string, confirm: string): Promise<boolean> {
	return (
		localMode() ||
		queued.length === 0 ||
		confirmDialog({
			title,
			message: `${queuedSummary()}. ${nativeApp ? t("It is removed from this device and never reaches the server.") : t("It is removed from this browser and never reaches the server.")}`,
			confirm,
			danger: true,
		})
	);
}

function waitingChangesContent(): string {
	if (localMode() || queued.length === 0) {
		return "";
	}

	const text = waitingText(queued);
	const sends = queued.filter((change): change is QueuedSend => change.kind === "send");
	const rows = sends
		.map(
			(change) =>
				`<li><div><strong>${escape(change.subject || t("No subject"))}</strong><span>${t("To {recipients}", { recipients: escape(change.to.join(", ")) })}</span>${change.failed ? `<span class="waiting-failed">${t("Not sent. {failed}", { failed: escape(change.failed) })}</span>` : ""}</div><div class="waiting-actions">${change.editable ? `<button type="button" class="text-button" data-action="queued-edit" data-id="${escape(change.id)}">${t("Edit")}</button>` : ""}<button type="button" class="text-button" data-action="queued-remove" data-id="${escape(change.id)}">${t("Remove")}</button></div></li>`,
		)
		.join("");
	return `<div class="waiting-changes">${text ? `<p>${escape(text)}.</p>` : ""}${rows ? `<ul>${rows}</ul>` : ""}</div>`;
}

function syncTrouble(): boolean {
	return state.sync.status === "error" || isOffline() || failedSends().length > 0;
}

async function editScheduled(id: string): Promise<void> {
	await scheduledAction(id, async () => {
		const content = await scheduledMessage(state.auth.serverUrl, id);

		if (content.openpgp) {
			throw new Error(t("Encrypted scheduled messages cannot be edited. Cancel it and write it again"));
		}

		await cancelScheduledMessage(state.auth.serverUrl, id);
		scheduledState.items = scheduledState.items.filter((entry) => entry.id !== id);
		composeAgain(content);
		return t("The message is no longer scheduled. It is saved in Drafts while you edit it");
	});
}

function countdownText(seconds: number): string {
	return plural(seconds, "Sending in {count} second", "Sending in {count} seconds");
}

function stopSendCountdown(): void {
	clearInterval(sendTimer);
	sendTimer = undefined;
	state.compose.countdown = 0;
}

function startSendCountdown(seconds: number): void {
	stopSendCountdown();
	state.compose.countdown = seconds;
	state.compose.error = "";
	render();
	root.querySelector<HTMLButtonElement>('[data-action="undo-send"]')?.focus();
	sendTimer = setInterval(() => {
		state.compose.countdown -= 1;

		if (state.compose.countdown <= 0) {
			stopSendCountdown();
			void submitCompose(true);
			return;
		}

		const label = root.querySelector<HTMLElement>("[data-send-countdown]");

		if (label) {
			label.textContent = countdownText(state.compose.countdown);
		}
	}, 1000);
}

async function submitCompose(immediately = false, sendAt?: Date): Promise<void> {
	if (state.compose.busy || state.compose.attaching || state.compose.countdown > 0) {
		return;
	}

	const available = sendingAccounts();
	const account = available.find((item) => item.id === state.compose.accountId) ?? available[0];
	const primary = nativeAccountView();
	const native = Boolean(primary && (account?.id === primary.id || account?.id.startsWith(`${primary.id}:`)));
	const recipients = composeRecipients(state.compose.to);
	const subject = state.compose.subject.trim();

	if (!account) {
		state.compose.error = t("Add a mail account before sending");
		render();
		return;
	}

	if (recipients.length === 0) {
		state.compose.error = t("Add at least one recipient");
		render();
		return;
	}

	if (!subject) {
		state.compose.error = t("Add a subject");
		render();
		return;
	}

	const content = composeContent();

	if (!content.text.trim() && state.compose.attachments.length === 0) {
		state.compose.error = t("Write a message before sending");
		render();
		return;
	}

	if (composeTooLarge()) {
		state.compose.error = composeSizeError();
		render();
		return;
	}

	if (sendAt && !native) {
		state.compose.error = t("Only your RabbitMail mailbox can schedule messages");
		render();
		return;
	}

	if (sendAt && !(sendAt.valueOf() > Date.now() + 30_000)) {
		state.compose.error = t("Pick a time in the future");
		render();
		return;
	}

	if (state.compose.protect) {
		const problem = sendAt ? t("A password-protected message cannot be scheduled") : protectProblem(native);

		if (problem) {
			state.compose.error = problem;
			render();
			return;
		}
	}

	const delay = immediately || sendAt ? 0 : sendDelaySeconds();

	if (delay > 0) {
		startSendCountdown(delay);
		return;
	}

	clearTimeout(draftTimer);
	state.compose.busy = true;
	state.compose.error = "";
	render();

	try {
		await draftPromise;

		if (localMode()) {
			await sendLocalCompose(recipients, subject, content);
			return;
		}

		if (state.compose.protect) {
			await sendProtectedCompose(account.address !== primary?.address ? account.address : undefined, subject, content);
			return;
		}

		const cc = composeRecipients(state.compose.cc);
		const attachments = state.compose.attachments.map((attachment) => ({
			filename: attachment.name,
			contentType: attachment.type,
			content: base64(attachment.content),
		}));
		const bcc = composeRecipients(state.compose.bcc);
		const threading = {
			...(state.compose.inReplyTo && { inReplyTo: state.compose.inReplyTo }),
			...(state.compose.references.length > 0 && { references: state.compose.references }),
		};
		const encrypted = state.compose.encrypt ? await encryptCompose(account.address, recipients, cc, bcc, subject, content) : undefined;
		const signed = encrypted ? undefined : await signCompose(account.address, recipients, cc, bcc, subject, content);
		const outgoing = {
			...(native && account.address !== primary?.address && { from: account.address }),
			to: recipients,
			...(cc.length > 0 && { cc }),
			...(bcc.length > 0 && { bcc }),
			...threading,
			...(encrypted
				? { subject: "openpgp" in encrypted ? "..." : subject, text: "", ...encrypted }
				: signed
					? { subject, text: "", ...signed }
					: { subject, text: content.text || " ", ...(content.html && { html: content.html }), ...(attachments.length > 0 && { attachments }) }),
		};
		if (sendAt) {
			const item = await scheduleNativeMail(state.auth.serverUrl, outgoing, sendAt);
			scheduledState.items = [...scheduledState.items.filter((entry) => entry.id !== item.id), item].sort((left, right) =>
				left.sendAt.localeCompare(right.sendAt),
			);
			state.compose.sent = true;
			state.compose.dirty = false;
			state.compose.scheduling = false;
			state.compose.scheduledFor = item.sendAt;
			await dropSentDraft();
			state.compose.result = t("It will be sent {time}. You can change or cancel it under Scheduled", {
				time: scheduleTimeText(new Date(item.sendAt)),
			});
			return;
		}

		const key = crypto.randomUUID();
		let result: Awaited<ReturnType<typeof sendNativeMail>> | undefined;

		if (!(native && queueing())) {
			try {
				result = native ? await sendNativeMail(state.auth.serverUrl, outgoing, key) : await sendMail(state.auth.serverUrl, account.id, outgoing);
			} catch (error) {
				if (!native || !offlineCopy || !isOffline() || !unreachable(error)) {
					throw error;
				}
			}
		}

		if (!result) {
			await enqueue({
				kind: "send",
				id: newChangeId(),
				key,
				message: outgoing as Record<string, unknown>,
				to: recipients,
				subject,
				editable: !encrypted && !signed,
				...(state.compose.draftId && { draftId: state.compose.draftId }),
				...(state.compose.remind && canRemind() && { remindDays: state.compose.remindDays }),
			});
			await replaceQueuedDraft(state.compose).catch(() => undefined);
			state.compose.sent = true;
			state.compose.waiting = true;
			state.compose.dirty = false;
			state.compose.draftId = "";
			state.compose.result = nativeApp
				? t("RabbitMail Server cannot be reached. The message is kept on this device and is sent when the server is back")
				: t("RabbitMail Server cannot be reached. The message is kept on this browser and is sent when the server is back");
			return;
		}

		if (result.accepted.length === 0) {
			throw new Error(t("The SMTP server rejected every recipient"));
		}

		state.compose.sent = true;
		state.compose.dirty = false;
		await dropSentDraft();
		refreshKeptSoon();

		const deliveryResult = result.queued
			? plural(
					result.accepted.length,
					"RabbitMail queued delivery to {count} recipient. A bounce message arrives in your inbox if delivery fails",
					"RabbitMail queued delivery to {count} recipients. A bounce message arrives in your inbox if delivery fails",
				)
			: result.rejected.length === 0
				? plural(result.accepted.length, "The SMTP server accepted delivery for {count} recipient", "The SMTP server accepted delivery for {count} recipients")
				: t("The SMTP server accepted {accepted} and rejected {rejected} recipients", { accepted: result.accepted.length, rejected: result.rejected.length });
		state.compose.result = result.archived
			? t("{deliveryResult}. An encrypted copy was saved in Sent", { deliveryResult })
			: t("{deliveryResult}. The encrypted Sent copy could not be saved, so do not resend automatically", { deliveryResult });

		if (native && state.compose.remind && canRemind()) {
			state.compose.result += `. ${await rememberReply(result.messageId)}`;
		}

		if (native) {
			await clearAnsweredFollowUps([state.compose.inReplyTo, ...state.compose.references]);
		}

		if (result.archived) {
			await synchronizeVaultIndex();
		}
	} catch (error) {
		state.compose.error = error instanceof Error ? error.message : t("The message could not be sent");
	} finally {
		state.compose.busy = false;
		render();
	}
}

async function submitLogin(): Promise<void> {
	state.auth.serverUrl = normalizeServerUrl(state.auth.serverUrl);
	state.auth.busy = true;
	state.auth.error = "";
	state.auth.notice = "";
	render();

	try {
		localStorage.setItem("rabbitmail.serverUrl", state.auth.serverUrl);
		const account = await login(
			state.auth.serverUrl,
			state.auth.email,
			state.auth.authenticationPassword,
			state.auth.twoFactorRequired ? state.auth.twoFactorCode : "",
		);
		rememberActiveMailbox(account);
		state.auth.account = account;
		state.auth.stage = "unlock";
		state.auth.authenticationPassword = "";
		state.auth.twoFactorRequired = false;
		state.auth.twoFactorCode = "";

		if (account.mode === "standard") {
			state.auth.masterPassword = "";
			await openStandardVault(account);
			return;
		}

		if (!state.auth.masterPassword) {
			return;
		}

		unlockedVault = await unlockVault(account.vaultRegistration, state.auth.masterPassword);
		state.auth.masterPassword = "";
		state.messages = [];
		state.sync.storage = null;
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	} catch (error) {
		const firstPrompt = error instanceof ApiError && error.twoFactorRequired && !state.auth.twoFactorRequired;
		state.auth.twoFactorRequired = state.auth.twoFactorRequired || (error instanceof ApiError && error.twoFactorRequired);
		state.auth.twoFactorCode = "";
		state.auth.error = firstPrompt ? "" : error instanceof Error ? error.message : t("Sign in failed");
	} finally {
		state.auth.busy = false;
		render();
	}
}

async function openStandardVault(account: ServerAccount, keptKey?: string): Promise<void> {
	const vaultKey = keptKey ?? (await fetchVaultKey(state.auth.serverUrl));
	unlockedVault = await currentSessionOnly(unlockVaultWithKey(account.vaultRegistration, vaultKey));
	standardVaultKey = vaultKey;
	state.messages = [];
	state.sync.storage = null;
	emptyTrashBusy = false;
	state.selectedId = "";
	state.auth.stage = "ready";
	void synchronizeVaultIndex();
}

async function submitStandardRegistration(): Promise<void> {
	state.auth.serverUrl = normalizeServerUrl(state.auth.serverUrl);
	state.auth.busy = true;
	state.auth.error = "";
	render();

	try {
		const created = await createStandardVault();
		localStorage.setItem("rabbitmail.serverUrl", state.auth.serverUrl);
		const account = await register(
			state.auth.serverUrl,
			state.auth.email,
			state.auth.authenticationPassword,
			created.registration,
			state.auth.invitationCode,
			created.vaultKey,
		);
		rememberActiveMailbox(account);
		unlockedVault = await unlockVaultWithKey(account.vaultRegistration, created.vaultKey);
		state.auth.account = account;
		state.auth.authenticationPassword = "";
		state.auth.masterPassword = "";
		state.auth.confirmMasterPassword = "";
		state.auth.invitationCode = "";
		state.messages = [];
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	} catch (error) {
		state.auth.error = error instanceof Error ? error.message : t("Account creation failed");
	} finally {
		state.auth.busy = false;
		render();
	}
}

async function submitRegistration(): Promise<void> {
	if (state.auth.mode === "standard") {
		await submitStandardRegistration();
		return;
	}

	if (state.auth.masterPassword !== state.auth.confirmMasterPassword) {
		state.auth.error = t("The master passwords do not match");
		render();
		return;
	}

	state.auth.serverUrl = normalizeServerUrl(state.auth.serverUrl);
	state.auth.busy = true;
	state.auth.error = "";
	render();

	try {
		const created = await createVault(state.auth.masterPassword);
		localStorage.setItem("rabbitmail.serverUrl", state.auth.serverUrl);
		const account = await register(state.auth.serverUrl, state.auth.email, state.auth.authenticationPassword, created.registration, state.auth.invitationCode);
		rememberActiveMailbox(account);
		unlockedVault = await unlockVault(account.vaultRegistration, state.auth.masterPassword);
		state.auth.account = account;
		state.auth.recoveryCode = created.recoveryCode;
		state.auth.authenticationPassword = "";
		state.auth.masterPassword = "";
		state.auth.confirmMasterPassword = "";
		state.auth.invitationCode = "";
		state.auth.stage = "recovery";
		state.sync.status = "ready";
		state.sync.objectCount = 0;
	} catch (error) {
		state.auth.error = error instanceof Error ? error.message : t("Account creation failed");
	} finally {
		state.auth.busy = false;
		render();
	}
}

async function submitUnlock(): Promise<void> {
	if (!state.auth.account) {
		state.auth.stage = "login";
		render();
		return;
	}

	state.auth.busy = true;
	state.auth.error = "";
	render();

	try {
		unlockedVault = await unlockVault(state.auth.account.vaultRegistration, state.auth.masterPassword);
		state.auth.masterPassword = "";
		state.messages = [];
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	} catch {
		state.auth.error = t("The master password could not unlock this vault");
	} finally {
		state.auth.busy = false;
		render();
	}
}

function resetDomainManagement(): void {
	resetSecurity();
	security.message = "";
	security.error = "";
	mailApps.items = [];
	mailApps.created = null;
	mailApps.label = "";
	mailApps.error = "";
	sendApi.items = [];
	sendApi.created = null;
	sendApi.label = "";
	sendApi.webhooks = [];
	sendApi.webhookUrl = "";
	sendApi.createdWebhook = null;
	sendApi.suppressionsShown = false;
	sendApi.suppressions = [];
	sendApi.suppressionTotal = 0;
	sendApi.suppressionSearch = "";
	sendApi.suppressionSearched = "";
	sendApi.suppressionPage = 0;
	sendApi.suppressionEmail = "";
	sendApi.reputation = null;
	sendApi.error = "";
	state.domainManagement.open = false;
	state.domainManagement.loading = false;
	state.domainManagement.busy = false;
	state.domainManagement.domains = [];
	state.domainManagement.selectedDomainId = "";
	state.domainManagement.mailboxes = [];
	state.domainManagement.invitations = [];
	state.domainManagement.usage = {
		accountCount: 0,
		activeInvitations: 0,
		storageUsedBytes: 0,
		sentThisMonth: 0,
	};
	delete state.domainManagement.dns;
	state.domainManagement.entitlements = {
		scope: "account",
		domainId: null,
		activeStorageBytes: 0,
		storageGrants: [],
		sendCreditsTotal: 0,
		sendCreditsUsed: 0,
		sendCreditsRemaining: 0,
	};
	state.domainManagement.invitationEmail = "";
	state.domainManagement.invitationDays = "7";
	state.domainManagement.invitationStorageMiB = "";
	state.domainManagement.invitationMonthlySends = "";
	state.domainManagement.licenseKey = "";
	state.domainManagement.managerInvitationCode = "";
	delete state.domainManagement.createdInvitation;
	state.domainManagement.message = "";
	state.domainManagement.error = "";
}

async function loadSelectedDomain(): Promise<void> {
	const management = state.domainManagement;

	if (!management.selectedDomainId || serverless()) {
		management.mailboxes = [];
		management.invitations = [];
		management.usage = {
			accountCount: 0,
			activeInvitations: 0,
			storageUsedBytes: 0,
			sentThisMonth: 0,
		};
		delete management.dns;
		return;
	}

	const domainId = management.selectedDomainId;

	if (domainShared.domainId !== domainId) {
		Object.assign(domainShared, { domainId, items: [], error: "" });
	}

	void loadDomainShared(domainId);
	const [mailboxes, invitations, usage, dns] = await Promise.all([
		listDomainMailboxes(state.auth.serverUrl, domainId),
		listDomainInvitations(state.auth.serverUrl, domainId),
		getDomainUsage(state.auth.serverUrl, domainId),
		getDomainDns(state.auth.serverUrl, domainId),
	]);

	if (management.selectedDomainId === domainId) {
		management.mailboxes = mailboxes;
		management.invitations = invitations;
		management.usage = usage;
		management.dns = dns;
	}
}

async function loadDomainManagement(): Promise<void> {
	const management = state.domainManagement;
	management.loading = true;
	management.error = "";
	render();

	try {
		const [domains, entitlements] = await Promise.all([listManagedDomains(state.auth.serverUrl), getLicenseEntitlements(state.auth.serverUrl)]);
		management.domains = domains;
		management.entitlements = entitlements;

		if (!management.domains.some((domain) => domain.id === management.selectedDomainId)) {
			management.selectedDomainId = management.domains[0]?.id ?? "";
		}

		await loadSelectedDomain();
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("Domain settings could not be loaded");
	} finally {
		management.loading = false;
		render();
	}
}

function openDomainManagement(): void {
	state.domainManagement.open = true;
	accountProfile.draft = state.auth.account?.displayName ?? "";
	accountProfile.message = "";
	accountProfile.error = "";
	state.domainManagement.message = "";
	state.domainManagement.error = "";
	render();

	if (!serverless() && !sharedAccess() && !isOffline()) {
		void loadDomainManagement();
	}
}

async function selectManagedDomain(domainId: string): Promise<void> {
	const management = state.domainManagement;
	management.selectedDomainId = domainId;
	management.loading = true;
	management.message = "";
	management.error = "";
	delete management.createdInvitation;
	delete management.dns;
	render();

	try {
		await loadSelectedDomain();
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("Domain details could not be loaded");
	} finally {
		management.loading = false;
		render();
	}
}

async function submitDomainLicense(): Promise<void> {
	const management = state.domainManagement;
	management.busy = true;
	management.message = "";
	management.error = "";
	render();

	try {
		management.entitlements = await redeemLicense(state.auth.serverUrl, management.licenseKey);
		management.licenseKey = "";
		management.message = t("License redeemed");
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("The license could not be redeemed");
	} finally {
		management.busy = false;
		render();
	}
}

async function submitDomainManagerInvitation(): Promise<void> {
	const management = state.domainManagement;
	management.busy = true;
	management.message = "";
	management.error = "";
	render();

	try {
		const domain = await redeemDomainManagerInvitation(state.auth.serverUrl, management.managerInvitationCode);
		management.managerInvitationCode = "";
		management.selectedDomainId = domain.id;
		management.message = t("{name} is now available in your portal", { name: domain.name });
		await loadDomainManagement();
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("The domain manager invitation could not be accepted");
	} finally {
		management.busy = false;
		render();
	}
}

async function verifySelectedDomain(): Promise<void> {
	const management = state.domainManagement;

	if (!management.selectedDomainId) {
		return;
	}

	management.busy = true;
	management.message = "";
	management.error = "";
	render();

	try {
		const result = await verifyManagedDomain(state.auth.serverUrl, management.selectedDomainId);
		management.domains = management.domains.map((domain) => (domain.id === result.domain.id ? result.domain : domain));
		management.dns = result.dns;
		management.message = t("{name} ownership was verified", { name: result.domain.name });
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("Domain ownership could not be verified");
	} finally {
		management.busy = false;
		render();
	}
}

async function submitDomainInvitation(): Promise<void> {
	const management = state.domainManagement;

	if (!management.selectedDomainId) {
		return;
	}

	management.busy = true;
	management.message = "";
	management.error = "";
	delete management.createdInvitation;
	render();

	try {
		const invitation = await createDomainInvitation(
			state.auth.serverUrl,
			management.selectedDomainId,
			management.invitationEmail,
			Number(management.invitationDays),
			management.invitationStorageMiB === "" ? null : Number(management.invitationStorageMiB) * 1024 * 1024,
			management.invitationMonthlySends === "" ? null : Number(management.invitationMonthlySends),
		);
		management.createdInvitation = invitation;
		management.invitationEmail = "";
		management.invitationStorageMiB = "";
		management.invitationMonthlySends = "";
		const [invitations, usage] = await Promise.all([
			listDomainInvitations(state.auth.serverUrl, management.selectedDomainId),
			getDomainUsage(state.auth.serverUrl, management.selectedDomainId),
		]);
		management.invitations = invitations;
		management.usage = usage;
		management.message = t("Invitation created for {email}", { email: invitation.email });
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("The mailbox invitation could not be created");
	} finally {
		management.busy = false;
		render();
	}
}

async function submitMailboxLimits(form: HTMLFormElement): Promise<void> {
	const accountId = form.dataset.mailbox;

	if (!accountId || !state.domainManagement.selectedDomainId) {
		return;
	}

	const values = new FormData(form);
	const storageValue = String(values.get("storageLimitMiB") ?? "").trim();
	const sendsValue = String(values.get("monthlySendLimit") ?? "").trim();
	const storageLimitBytes = storageValue === "" ? null : Number(storageValue) * 1024 * 1024;
	const monthlySendLimit = sendsValue === "" ? null : Number(sendsValue);
	const management = state.domainManagement;

	if (
		(storageLimitBytes !== null && (!Number.isSafeInteger(storageLimitBytes) || storageLimitBytes < 1)) ||
		(monthlySendLimit !== null && (!Number.isSafeInteger(monthlySendLimit) || monthlySendLimit < 0))
	) {
		management.error = t("Mailbox limits must be whole non-negative numbers");
		render();
		return;
	}

	management.busy = true;
	management.message = "";
	management.error = "";
	render();

	try {
		const mailbox = await setDomainMailboxLimits(state.auth.serverUrl, management.selectedDomainId, accountId, storageLimitBytes, monthlySendLimit);
		management.mailboxes = management.mailboxes.map((item) => (item.id === mailbox.id ? mailbox : item));
		management.message = t("Limits saved for {email}", { email: mailbox.email });
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("Mailbox limits could not be saved");
	} finally {
		management.busy = false;
		render();
	}
}

async function toggleDomainMailbox(accountId: string, enabled: boolean): Promise<void> {
	const management = state.domainManagement;
	management.busy = true;
	management.message = "";
	management.error = "";
	render();

	try {
		const mailbox = await setDomainMailboxEnabled(state.auth.serverUrl, management.selectedDomainId, accountId, enabled);
		management.mailboxes = management.mailboxes.map((item) => (item.id === mailbox.id ? mailbox : item));
		management.message = enabled ? t("{email} was enabled", { email: mailbox.email }) : t("{email} was suspended", { email: mailbox.email });
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("The mailbox status could not be changed");
	} finally {
		management.busy = false;
		render();
	}
}

async function revokeMailboxInvitation(invitationId: string): Promise<void> {
	const management = state.domainManagement;
	management.busy = true;
	management.message = "";
	management.error = "";
	render();

	try {
		await revokeDomainInvitation(state.auth.serverUrl, management.selectedDomainId, invitationId);
		const [invitations, usage] = await Promise.all([
			listDomainInvitations(state.auth.serverUrl, management.selectedDomainId),
			getDomainUsage(state.auth.serverUrl, management.selectedDomainId),
		]);
		management.invitations = invitations;
		management.usage = usage;
		management.message = t("Invitation revoked");
	} catch (error) {
		management.error = error instanceof Error ? error.message : t("The invitation could not be revoked");
	} finally {
		management.busy = false;
		render();
	}
}

function resetMailboxSession(): void {
	beginMailboxSession();
	stopLiveUpdates();
	clearTimeout(keyCheckTimer);
	clearTimeout(draftTimer);
	clearInterval(sendTimer);

	if (mailImport.timer) {
		clearTimeout(mailImport.timer);
	}

	mailExport.controller?.abort();
	local.mailbox?.close();
	local.mailbox = null;
	local.dav?.close();
	local.dav = null;
	local.filters = null;
	local.snooze = null;
	clearTimeout(local.wakeTimer);
	local.automationError = "";
	local.extra = new Set();
	local.countsAt = 0;
	useBackends(null, null);
	useLocalLabels(null);
	unlockedVault = undefined;
	standardVaultKey = undefined;
	closeOfflineCopy();
	setOffline(false);
	resetKeyring();
	summaryCache?.close();
	summaryCache = undefined;
	disconnectSenderIcons();
	closeDetails();
	clearCompose();
	resetMailAccountDraft();
	resetDomainManagement();
	resetReminders();
	forgetPages();
	resetCalendar();
	resetAddressBook();
	resetPrivateAliases();
	resetProtectedLinks();

	for (const collection of [
		messageCache,
		vaultMetadata,
		mailboxEntries,
		pagedRecords,
		connectedEntries,
		folderPages,
		folderTotals,
		fullMessages,
		calendarInviteStatus,
		calendarInviteInfo,
		loadingMessages,
		messageErrors,
		frameHeights,
		searchRecords,
		pendingFrames,
		frameDocuments,
		quotedShown,
		quoteCache,
		pgpStates,
		unsubscribing,
		editorSelections,
		draftQueue,
	]) {
		collection.clear();
	}

	otherAccountRecords = [];
	starredTotals = null;
	pageLoading = "";
	refreshingMail = false;
	refreshing = false;
	rangeOpen = false;
	localChanges = 0;
	rangeRecords = [];
	extraIds = local.extra;
	conversationMemo = null;
	emptyTrashBusy = false;
	filtersRevision += 1;
	connectedServerVersion = null;
	openingEncrypted = false;
	contactIndex = null;
	keyCheckRun += 1;
	draftPromise = undefined;
	localRefresh = undefined;
	localRefreshAgain = false;
	Object.assign(connect, blankConnect());
	restoreFresh();
}

let switchingTo: string | null = null;
let mailboxEntering = false;
let switchHold: ReturnType<typeof setTimeout> | undefined;

function switchBlocked(): string {
	if (state.compose.open || state.compose.countdown > 0) {
		return t("Send or close the message you are writing before opening another mailbox.");
	}

	if (keyRotation.running) {
		return t("Wait until the new encryption key is applied to every message.");
	}

	if (mailExport.running) {
		return t("Wait for the export to finish or stop it before opening another mailbox.");
	}

	return "";
}

function holdSwitchingScreen(slot: string): void {
	const screen = root.firstElementChild as HTMLElement | null;

	if (!screen) {
		return;
	}

	screen.classList.add("switching");
	screen.inert = true;
	screen.setAttribute("aria-busy", "true");

	for (const button of root.querySelectorAll<HTMLElement>('.profile-button[data-action="open-mailbox"]')) {
		const target = button.dataset.slot === slot;
		button.classList.toggle("profile-active", target);
		button.classList.toggle("profile-opening", target);
	}
}

function switchSettled(): boolean {
	const stage = state.auth.stage;

	if (stage === "checking") {
		return false;
	}

	if (stage === "ready" || stage === "local") {
		return (state.sync.status !== "syncing" && state.sync.status !== "idle") || (pageLoading !== state.folder && listConversations().length > 0);
	}

	return true;
}

async function switchMailbox(slot: string | null): Promise<void> {
	if (switchingTo !== null && switchingTo === slot) {
		return;
	}

	switchingTo = slot ?? "";
	holdSwitchingScreen(switchingTo);
	clearTimeout(switchHold);
	switchHold = setTimeout(() => {
		if (switchingTo !== null) {
			switchingTo = null;
			render();
		}
	}, 4000);
	leaveForUnified(slot);
	resetMailboxSession();

	if (slot !== null) {
		selectMailbox(slot);
	}

	await restoreSession();
}

async function confirmSignOut(): Promise<void> {
	if (!(await keepQueuedOrConfirm(t("Sign out and lose what waits for the server?"), t("Sign out")))) {
		return;
	}

	const account = localMode() ? undefined : state.auth.account?.id;
	const remove =
		account !== undefined &&
		(await deviceKeysExist(account)) &&
		(await confirmDialog({
			title: t("Remove your private keys from this device?"),
			message: t(
				"Your OpenPGP private keys are kept only on this device. They stay here for the next time you sign in unless you remove them now. Remove them if this is not your own device, and make sure you have a backup first.",
			),
			confirm: t("Remove keys"),
			cancel: t("Keep keys"),
			danger: true,
		}));

	await signOut();

	if (remove && account) {
		await destroyDeviceKeys(account).catch(() => undefined);
	}
}

async function signOut(accountDeleted = false): Promise<void> {
	if (demoMode) {
		leaveDemo();
		return;
	}

	if (localMode()) {
		await leaveLocal();
		return;
	}

	const leavingMailbox = !addingMailbox();

	stopLiveUpdates();

	await disablePush(state.auth.serverUrl, sessionSlot());
	pushState.busy = false;

	if (!accountDeleted) {
		try {
			await logout(state.auth.serverUrl);
		} catch {
			state.auth.error = t("The server could not be reached. The local vault was still locked.");
		}
	}

	const signedOutAccount = state.auth.account?.id;
	const signedOutSlot = sessionSlot();
	keptVaults.delete(signedOutSlot);
	const { serverUrl, email, error } = state.auth;
	resetMailboxSession();
	Object.assign(state.auth, { serverUrl, email, error });

	if (signedOutAccount) {
		void SummaryCache.destroy(signedOutAccount);
		void destroyOfflineCopy(serverUrl, signedOutSlot, signedOutAccount);
		dropUnusedShell(signedOutAccount);
	}

	if (leavingMailbox) {
		const remaining = forgetMailbox(sessionSlot());

		if (remaining[0]) {
			void switchMailbox(remaining[0].slot);
			return;
		}

		selectMailbox("");
		setSessionSlot("");
	}

	state.auth.stage = "login";
	render();
}

function localNotice(): void {
	const mailbox = local.mailbox;

	if (mailbox) {
		noticeUnread(sessionSlot(), mailbox.account.email, mailbox.count("inbox", true));
	}
}

function publishLocal(): void {
	const mailbox = local.mailbox;

	if (!mailbox) {
		return;
	}

	const accountId = `local:${mailbox.account.id}`;
	reminderState.snoozed = local.snooze?.view() ?? new Map();
	reminderState.loaded = local.snooze !== null;
	state.customFolders = mailbox.map.custom.map((folder) => folder.label);
	state.messages = mailbox
		.entries()
		.map((entry) => ({ ...messageFromSummary(entry.id, accountId, entry.summary), folder: entry.folder }))
		.sort((left, right) => (right.sortTime ?? 0) - (left.sortTime ?? 0));
	countLocalLabels(state.messages);
	const listed = new Set(state.messages.map((message) => message.id));
	local.extra = new Set([...local.extra].filter((id) => listed.has(id) && !mailbox.inWindow(id)));
	extraIds = local.extra;

	if (!crossFolderView(state.folder) && !folderItems().some((item) => item.id === state.folder)) {
		state.folder = "inbox";
	}

	if (state.selectedId && !listed.has(state.selectedId)) {
		state.selectedId = "";
	}

	selectPending();
}

let localRefresh: Promise<void> | undefined;
let localRefreshAgain = false;

function refreshLocal(full: boolean): Promise<void> {
	const mailbox = local.mailbox;

	if (!mailbox) {
		return Promise.resolve();
	}

	if (localRefresh) {
		localRefreshAgain = true;
		return localRefresh;
	}

	localRefresh = (async () => {
		const before = mailboxSignature();

		if (full) {
			refreshingMail = true;
			render();
		}

		try {
			if (full || mailbox.map.roles.size === 0) {
				await currentSessionOnly(mailbox.refreshFolders());
			}

			for (const folder of new Set(["inbox", crossFolderView(state.folder) ? "inbox" : state.folder])) {
				await currentSessionOnly(mailbox.sync(folder));
			}

			await currentSessionOnly(runLocalAutomation());

			if (full || Date.now() - local.countsAt > 5 * 60_000) {
				await currentSessionOnly(mailbox.refreshCounts());
				local.countsAt = Date.now();
			}

			state.sync.status = "ready";
			state.sync.error = "";
		} catch (error) {
			state.sync.status = "error";
			state.sync.error = localErrorText(error);

			if (full) {
				toast(state.sync.error, "error");
			}
		} finally {
			refreshingMail = false;
		}

		publishLocal();
		localNotice();

		if (full) {
			void refreshOtherMailboxes();
		}

		if (full || (mailboxSignature() !== before && quietRefreshAllowed())) {
			render();
		}
	})().finally(() => {
		localRefresh = undefined;

		if (localRefreshAgain) {
			localRefreshAgain = false;
			void refreshLocal(false);
		}
	});
	return localRefresh;
}

function syncLocalFolder(folder: string): void {
	void local.mailbox
		?.sync(folder)
		.then((changed) => {
			if (changed) {
				publishLocal();

				if (quietRefreshAllowed()) {
					render();
				}
			}
		})
		.catch(() => undefined);
}

async function openLocalFolder(folder: string, older = false): Promise<void> {
	const mailbox = local.mailbox;

	if (!mailbox) {
		return;
	}

	const quiet = mailbox.synced(folder) && !older;

	if (!quiet) {
		pageLoading = folder;
		render();
	}

	try {
		await mailbox.sync(folder, older);
		state.sync.status = "ready";
		state.sync.error = "";

		if (older) {
			state.listLimit += 200;
		}
	} catch (error) {
		state.sync.status = "error";
		state.sync.error = localErrorText(error);
		toast(state.sync.error, "error");
	} finally {
		pageLoading = "";
	}

	publishLocal();
	render();
}

function localWatchEvent(event: WatchEvent): void {
	if (event.kind === "changed") {
		void refreshLocal(false);

		if (state.view === "contacts" && local.mailbox?.contacts?.offered && !local.dav?.config?.contactHome) {
			void refreshAddressBook(state.auth.serverUrl, () => state.view === "contacts" && render());
		}

		if (local.mailbox?.calendars?.offered && !local.dav?.config?.calendarHome) {
			local.mailbox.calendars.changed();
			if (state.view === "calendar") void refreshCalendarQuietly(state.auth.serverUrl, render);
		}

		return;
	}

	const status = event.kind === "offline" ? "error" : state.sync.status === "error" ? "ready" : state.sync.status;
	const error = event.kind === "offline" ? event.message : status === "ready" ? "" : state.sync.error;

	if (status !== state.sync.status || error !== state.sync.error) {
		state.sync.status = status;
		state.sync.error = error;

		if (quietRefreshAllowed()) {
			render();
		}
	}
}

async function openLocal(saved: SavedMailbox): Promise<void> {
	state.auth.email = saved.email;
	let mailbox: LocalMailbox;

	try {
		mailbox = await currentSessionOnly(LocalMailbox.open(saved.slot));
	} catch (error) {
		Object.assign(connect, blankConnect(), {
			slot: saved.slot,
			editing: true,
			email: saved.email,
			error: `${t("This account could not be opened on this device.")} ${localErrorText(error)}`,
		});
		state.auth.stage = "connect";
		render();
		return;
	}

	local.mailbox = mailbox;
	useLocalLabels(`local:${mailbox.account.id}`);
	[local.filters, local.snooze] = await currentSessionOnly(Promise.all([LocalFilters.open(mailbox), LocalSnooze.open(mailbox)]));
	local.dav = await currentSessionOnly(LocalDav.open(mailbox.account, localDavChanged).catch(() => null));

	if (mailbox.calendars) {
		const calendars = mailbox.calendars;
		calendars.connector = async (input) => {
			if (!local.dav) throw new Error(t("Calendars could not be connected on this device"));
			const source = await local.dav.connectCalendar(input);
			useLocalBackends();
			return source;
		};
		await currentSessionOnly(calendars.restore());
		void calendars.probe().then((offered) => {
			if (local.mailbox !== mailbox) return;
			useLocalBackends();
			if (offered && state.view === "calendar") void loadCalendar(state.auth.serverUrl, render);
		});
	}

	useLocalBackends();
	setConnectionUser(() => mailbox.account.imap.username || mailbox.account.email);
	state.auth.stage = "local";
	state.profileId = "all";
	state.folder = "inbox";
	state.messages = [];
	state.selectedId = "";
	state.sync.status = "syncing";
	void loadSignature();
	void loadFilters();
	publishLocal();
	render();
	mailbox.watch(localWatchEvent);

	if (local.dav?.configured || mailbox.contacts) {
		void loadAddressBook(state.auth.serverUrl, () => state.view === "contacts" && render(), true);
	}

	if (nativeAndroid && localBackgroundEnabled()) {
		void setLocalBackground(true).catch(() => undefined);
	}

	await refreshLocal(true);
}

function useLocalBackends(): void {
	const overJmap = local.mailbox?.calendars?.offered ? local.mailbox.calendars : null;
	useBackends(
		local.dav?.config?.calendarHome ? local.dav : (overJmap ?? local.dav),
		local.dav?.config?.contactHome ? local.dav : (local.mailbox?.contacts ?? local.dav),
	);
}

function localDavChanged(): void {
	if (state.view === "calendar") void loadCalendar(state.auth.serverUrl, render);
	if (state.view === "contacts" || local.dav?.config?.contactHome)
		void loadAddressBook(state.auth.serverUrl, () => state.view === "contacts" && render(), true);
	if (state.domainManagement.open) render();
}

async function connectLocalDav(): Promise<void> {
	const dav = local.dav;
	if (!dav) return;
	const address = localDav.address.trim();
	const username = (localDav.username || dav.account.imap.username || dav.account.email).trim();
	const password = localDav.password;
	localDav.busy = true;
	localDav.error = "";
	render();
	let pinnedCertificate: string | undefined;

	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await dav.connect({ address, username, password, ...(pinnedCertificate && { pinnedCertificate }) });
			Object.assign(localDav, { form: false, address: "", username: "", password: "" });
			useLocalBackends();
			toast(t("Calendars and contacts are connected."), "success");
			void loadAddressBook(state.auth.serverUrl, () => state.view === "contacts" && render(), true);
			break;
		} catch (error) {
			const fingerprint = untrustedDav(error);
			if (
				fingerprint &&
				!pinnedCertificate &&
				(await confirmDialog(trustQuestion(URL.canParse(address) ? new URL(address).host : dav.account.imap.host, fingerprint)))
			) {
				pinnedCertificate = fingerprint;
				continue;
			}
			localDav.error = davErrorText(error);
			break;
		}
	}

	localDav.busy = false;
	render();
}

async function disconnectLocalDav(): Promise<void> {
	if (
		!local.dav ||
		!(await confirmDialog({
			title: t("Stop showing calendars and contacts on this device?"),
			message: t("They stay on your server."),
			confirm: t("Disconnect"),
		}))
	)
		return;
	await local.dav.disconnect().catch((error: unknown) => toast(davErrorText(error), "error"));
	useLocalBackends();
	resetCalendar();
	resetAddressBook();
	if (local.mailbox?.contacts) void loadAddressBook(state.auth.serverUrl, () => state.view === "contacts" && render(), true);
	render();
}

function localDavSection(): string {
	const dav = local.dav;
	if (!dav) return "";
	const config = dav.config;
	const account = dav.account;
	const form = localDav.form || !config;
	const row = (label: string, value: string) => `<tr><td><strong>${escape(label)}</strong></td><td>${escape(value)}</td></tr>`;
	const passwordHint = account.auth === "password" ? t("Same as your mail") : t("Required for this account");
	const overJmap = [
		local.mailbox?.contacts?.offered === true && !config?.contactHome ? "contacts" : "",
		local.mailbox?.calendars?.offered === true && !config?.calendarHome ? "calendars" : "",
	].filter(Boolean);
	const jmapNote = overJmap.length > 0;
	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("CalDAV and CardDAV")}</span><h3>${t("Calendars and contacts")}</h3></div>${config ? `<button type="button" class="secondary-button" data-action="local-dav-disconnect">${t("Disconnect")}</button>` : ""}</div>
      <p class="domain-help">${config ? t("Calendars and contacts sync straight between this device and your server. The copy kept here is encrypted.") : account.auth === "oauth" ? t("Google and Microsoft accounts do not offer CalDAV with this sign-in. Enter another server below if you use one.") : t("RabbitMail looks for the calendar and contacts addresses of your mail provider. Leave the address empty to try, or copy it from your provider's settings.")}${jmapNote ? ` ${overJmap.length > 1 ? t("Your contacts and calendars already come from the mail server over JMAP.") : overJmap[0] === "contacts" ? t("Your contacts already come from the mail server over JMAP.") : t("Your calendars already come from the mail server over JMAP.")}` : ""}</p>
      ${
				config
					? `<div class="domain-table-wrap"><table class="domain-table"><tbody>
        ${row(t("Server"), config.hosts.join(", "))}
        ${row(t("Signed in as"), config.username)}
        ${row(t("Calendars"), config.calendarHome ? t("Connected") : overJmap.includes("calendars") ? t("From the mail server over JMAP") : t("Not offered by this server"))}
        ${row(t("Contacts"), config.contactHome ? t("Connected") : overJmap.includes("contacts") ? t("From the mail server over JMAP") : t("Not offered by this server"))}
      </tbody></table></div>`
					: ""
			}
      ${
				form
					? `<form class="local-dav-form" data-form="local-dav">
        <label class="mail-account-field" for="local-dav-address"><span>${t("Server address, optional")}</span><input id="local-dav-address" data-input="local-dav-address" type="url" inputmode="url" autocomplete="off" value="${escape(localDav.address)}" placeholder="https://dav.example.com/"></label>
        <label class="mail-account-field" for="local-dav-username"><span>${t("User name")}</span><input id="local-dav-username" data-input="local-dav-username" autocomplete="off" value="${escape(localDav.username || account.imap.username || account.email)}"></label>
        <label class="mail-account-field" for="local-dav-password"><span>${t("Password, optional")}</span><input id="local-dav-password" data-input="local-dav-password" type="password" autocomplete="new-password" value="${escape(localDav.password)}" placeholder="${escape(passwordHint)}"></label>
        ${localDav.error ? `<p class="auth-error" role="alert">${escape(localDav.error)}</p>` : ""}
        <button type="submit" class="primary-button" ${localDav.busy ? "disabled" : ""}>${localDav.busy ? t("Connecting") : t("Connect")}</button>
      </form>`
					: ""
			}
    </section>`;
}

async function openLocalMail(id: string): Promise<{ email: Email; metadata: StoredMailMessageMetadata; release: () => void }> {
	const mailbox = local.mailbox;
	const entry = mailbox?.entry(id);

	if (!mailbox || !entry) {
		throw new Error(t("The message is no longer in this folder"));
	}

	const raw = await mailbox.raw(id);

	try {
		const outer = await parseMail(raw, POSTAL_OPTIONS);
		const email = await openPgpMessage(id, raw, outer);
		const metadata: StoredMailMessageMetadata = {
			version: 1,
			source: "imap",
			mailbox: entry.summary.mailbox,
			uidValidity: "0",
			uid: entry.uid,
			flags: entry.summary.flags,
			internalDate: entry.summary.internalDate,
			rawSize: raw.length,
		};
		return {
			email,
			metadata,
			release: () => {
				eraseAttachments(email.attachments);

				if (email !== outer) {
					eraseAttachments(outer.attachments);
				}

				raw.fill(0);
			},
		};
	} catch (error) {
		raw.fill(0);
		throw error;
	}
}

async function emptyLocalTrash(): Promise<void> {
	const mailbox = local.mailbox;

	if (emptyTrashBusy || !mailbox) return;
	if (
		!(await confirmDialog({
			title: t("Empty Trash?"),
			message: t("Every message in the Trash of {email} is deleted for good. This cannot be undone.", { email: mailbox.account.email }),
			confirm: t("Empty Trash"),
			danger: true,
		}))
	)
		return;
	emptyTrashBusy = true;
	render();

	try {
		await mailbox.empty("trash");
		publishLocal();
		toast(t("Trash is empty."));
	} catch (error) {
		reportActionError(error);
	} finally {
		emptyTrashBusy = false;
		render();
	}
}

async function sendLocalCompose(recipients: string[], subject: string, content: { text: string; html?: string }): Promise<void> {
	const mailbox = local.mailbox;

	if (!mailbox) {
		throw new Error(t("The mailbox is not open"));
	}

	const account = mailbox.account;
	const draft = {
		from: { name: account.displayName, address: account.email },
		to: recipients,
		cc: composeRecipients(state.compose.cc),
		bcc: composeRecipients(state.compose.bcc),
		subject,
		text: content.text || " ",
		...(content.html && { html: content.html }),
		attachments: state.compose.attachments,
		...(state.compose.inReplyTo && { inReplyTo: state.compose.inReplyTo }),
		...(state.compose.references.length > 0 && { references: state.compose.references }),
		date: new Date(),
		messageId: newMessageId(account.email),
	};
	const invalid = [...recipients, ...draft.cc, ...draft.bcc].some((value) => !parseAddress(value));

	if (recipients.length === 0 || invalid) {
		throw new Error(t("Check the recipients. One of the addresses is not valid"));
	}

	const plain = (values: string[]) => values.map((value) => parseAddress(value)!.address);
	const encrypted = state.compose.encrypt
		? await encryptCompose(account.email, plain(recipients), plain(draft.cc), plain(draft.bcc), subject, content)
		: undefined;
	const signed = encrypted ? undefined : await signCompose(account.email, plain(recipients), plain(draft.cc), plain(draft.bcc), subject, content);
	const autocrypt = ((await ensureKeyring()) && ownAutocrypt(account.email)) || undefined;
	const sealed = { ...draft, ...encrypted, ...signed, ...(autocrypt && { autocrypt }) };
	const outgoing = composeMime(sealed);

	if (outgoing.envelope.length === 0 || invalid) {
		throw new Error(t("Check the recipients. One of the addresses is not valid"));
	}

	const result = await mailbox.send(account.email, outgoing.envelope, outgoing.raw);
	state.compose.sent = true;
	state.compose.dirty = false;
	const hasSent = mailbox.pathOf("sent") !== undefined;
	let saved = mailbox.sentIsAutomatic();

	if (!saved && hasSent) {
		saved = await mailbox
			.append("sent", composeMime({ ...sealed, keepBcc: true }).raw, ["\\Seen"])
			.then(() => true)
			.catch(() => false);
	}

	const answered = state.messages.find((message) => state.compose.inReplyTo && message.messageId === state.compose.inReplyTo);

	if (answered) {
		void local.mailbox?.setFlag([answered.id], "\\Answered", true).catch(() => undefined);
	}

	await dropSentDraft();
	const delivery =
		result.rejected.length === 0
			? plural(result.accepted.length, "{host} accepted the message for {count} recipient", "{host} accepted the message for {count} recipients", {
					host: account.smtp.host,
				})
			: t("{host} accepted {accepted} and refused {rejected} recipients: {rejected2}", {
					host: account.smtp.host,
					accepted: result.accepted.length,
					rejected: result.rejected.length,
					rejected2: result.rejected.join(", "),
				});
	state.compose.result = saved
		? t("{delivery}. A copy is in Sent", { delivery })
		: hasSent
			? t("{delivery}. The copy for Sent could not be saved", { delivery })
			: t("{delivery}. This mail server has no Sent folder, so no copy was kept", { delivery });
	syncLocalFolder("sent");
}

async function saveLocalDraft(
	compose: ComposeState,
	draft: { to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; html?: string; openpgp?: string; smime?: SmimeBody },
): Promise<string> {
	const mailbox = local.mailbox;

	if (!mailbox) {
		throw new Error(t("The mailbox is not open"));
	}

	if (!mailbox.pathOf("drafts")) {
		throw new Error(t("This mail server has no Drafts folder"));
	}

	const account = mailbox.account;
	const previous = compose.draftId;
	const listed = previous.startsWith("imap-") ? mailbox.entry(previous) : undefined;
	const messageId = listed?.summary.messageId ?? (previous.startsWith("<") ? previous : newMessageId(account.email));
	const old = listed ? [previous] : previous.startsWith("<") ? await mailbox.findByMessageId("drafts", previous) : [];
	const composed = composeMime({
		from: { name: account.displayName, address: account.email },
		to: draft.to,
		cc: draft.cc,
		bcc: draft.bcc,
		subject: draft.subject,
		text: draft.text,
		...(draft.html && { html: draft.html }),
		...(draft.smime ? { smime: draft.smime } : draft.openpgp ? { openpgp: draft.openpgp } : { attachments: compose.attachments }),
		...(compose.inReplyTo && { inReplyTo: compose.inReplyTo }),
		...(compose.references.length > 0 && { references: compose.references }),
		keepBcc: true,
		messageId,
	});
	await mailbox.append("drafts", composed.raw, ["\\Draft", "\\Seen"]);

	if (old.length > 0) {
		await mailbox.remove(old).catch(() => undefined);
	}

	syncLocalFolder("drafts");
	return messageId;
}

async function removeLocalDraft(draftId: string): Promise<void> {
	const mailbox = local.mailbox;

	if (!mailbox || !draftId || !mailbox.pathOf("drafts")) {
		return;
	}

	const ids = draftId.startsWith("imap-") ? [draftId] : await mailbox.findByMessageId("drafts", draftId);

	if (ids.length > 0) {
		await mailbox.remove(ids);
		publishLocal();
		render();
	}
}

async function leaveLocal(): Promise<void> {
	const slot = sessionSlot();
	const email = local.mailbox?.account.email ?? state.auth.email;
	const keys = (await ensureKeyring()) && (keyring.own.length > 0 || keyring.protection === "locked");

	if (
		!(await confirmDialog({
			title: t("Remove {email} from this device?", { email }),
			message: keys
				? t(
						"Its saved password, the mail cached here and your OpenPGP private keys are deleted. The keys exist only on this device, so back them up under Settings first if you still need them. Mail on the server stays.",
					)
				: t("Its saved password and the mail cached here are deleted. Mail on the server stays."),
			confirm: t("Remove"),
			danger: true,
		}))
	) {
		return;
	}

	const removed = local.mailbox?.account.id ?? slot;
	resetKeyring();
	await closeLocalKeyStore(removed);

	local.mailbox?.close();
	local.mailbox = null;
	local.dav?.close();
	local.dav = null;
	local.filters = null;
	local.snooze = null;
	clearTimeout(local.wakeTimer);
	useBackends(null, null);
	await removeLocalAccount(slot).catch(() => undefined);
	await forgetLocalCache(slot);
	const signatureKey = localSignatureKey(removed);
	if (signatureKey) localStorage.removeItem(signatureKey);
	const remaining = forgetMailbox(slot);

	if (nativeAndroid && !remaining.some((mailbox) => mailbox.kind === "imap")) {
		await setLocalBackground(false).catch(() => undefined);
		localStorage.removeItem("rabbitmail.localBackground");
	}

	void switchMailbox(remaining[0]?.slot ?? "");
}

function localAccountSection(): string {
	const account = local.mailbox?.account;

	if (!account) {
		return "";
	}

	const security = (value: LocalSecurity) => (value === "tls" ? "TLS" : "STARTTLS");
	const signIn = account.auth === "oauth" ? (account.oauthProvider === "google" ? t("Google sign-in") : t("Microsoft sign-in")) : t("Password or app password");
	const row = (label: string, value: string, detail = "") =>
		`<tr><td><strong>${escape(label)}</strong></td><td>${escape(value)}${detail ? `<small>${escape(detail)}</small>` : ""}</td></tr>`;
	const capabilities = local.mailbox?.capabilities;
	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Mail server")}</span><h3>${escape(account.email)}</h3></div><button type="button" class="secondary-button" data-action="local-edit">${t("Change server settings")}</button></div>
      <p class="domain-help">${t("This device connects straight to your mail provider. RabbitMail Server is not involved. The password stays in this device's secure storage and mail cached here is encrypted.")}</p>
      <div class="domain-table-wrap"><table class="domain-table"><tbody>
        ${row(t("Name on sent mail"), account.displayName || t("Not set"))}
        ${
					account.jmap
						? row(
								t("Mail over JMAP"),
								account.jmap.url,
								`${account.jmap.token ? t("HTTPS, signed in with an API token") : t("HTTPS, signed in as {username}", { username: account.jmap.username })}${account.jmap.pinnedCertificate ? `, ${t("trusted certificate")}` : ""}`,
							)
						: `${row(t("Incoming mail"), `${account.imap.host}:${account.imap.port}`, `${t("{security}, signed in as {username}", { security: security(account.imap.security), username: account.imap.username })}${account.imap.pinnedCertificate ? `, ${t("trusted certificate")}` : ""}`)}
        ${row(t("Outgoing mail"), `${account.smtp.host}:${account.smtp.port}`, `${t("{security}, signed in as {username}", { security: security(account.smtp.security), username: account.smtp.username })}${account.smtp.pinnedCertificate ? `, ${t("trusted certificate")}` : ""}`)}`
				}
        ${account.jmap ? "" : row(t("Sign-in"), signIn)}
        ${capabilities ? row(t("New mail"), capabilities.idle ? t("Arrives instantly") : t("Checked every two minutes")) : ""}
      </tbody></table></div>
    </section>`;
}

const localDav = fresh({ form: false, busy: false, error: "", address: "", username: "", password: "" });

function localNotificationsSection(): string {
	const help = nativeAndroid
		? t(
				"While RabbitMail is open, new mail shows up the moment it arrives. When it is closed, Android lets RabbitMail check your mail servers about every 15 minutes, so a notification can arrive a little late. The check goes straight from this phone to your mail servers.",
			)
		: t("While RabbitMail is open, new mail shows up the moment it arrives.");

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Notifications")}</span><h3>${t("New mail")}</h3></div></div>
      <p class="domain-help">${escape(help)}</p>
      ${
				nativeAndroid
					? `<div class="sender-icon-options">${notificationCheck("notifications-local", t("Check for new mail in the background"), t("Covers every mail server account on this phone. Mail you have already read does not notify."), localBackgroundEnabled())}</div>`
					: ""
			}
    </section>`;
}

function guessedProvider(email: string): OAuthProvider | "" {
	const domain = email.trim().toLowerCase().split("@")[1] ?? "";
	if (["gmail.com", "googlemail.com"].includes(domain)) return "google";
	if (/^(?:outlook|hotmail|live|msn)\.[a-z.]+$/u.test(domain)) return "microsoft";
	return "";
}

function showConnect(): void {
	Object.assign(connect, blankConnect());
	connect.slot = addingMailbox()?.slot ?? newMailboxSlot();
	connect.email = state.auth.email;
	state.auth.stage = "connect";
	state.auth.error = "";
	void localOAuthProviders().then((providers) => {
		connect.providers = providers;

		if (state.auth.stage === "connect") {
			render();
		}
	});
}

function editLocalAccount(): void {
	const account = local.mailbox?.account;

	if (!account) {
		return;
	}

	Object.assign(connect, blankConnect(), {
		slot: account.id,
		editing: true,
		email: account.email,
		displayName: account.displayName,
		advanced: true,
		imapHost: account.imap.host,
		imapPort: String(account.imap.port),
		imapSecurity: account.imap.security,
		imapUsername: account.imap.username,
		smtpHost: account.smtp.host,
		smtpPort: String(account.smtp.port),
		smtpSecurity: account.smtp.security,
		smtpUsername: account.smtp.username,
		...(account.jmap && { protocol: "jmap" as const, jmapUrl: account.jmap.url, jmapUsername: account.jmap.username }),
		pinned: account.jmap
			? { ...(account.jmap.pinnedCertificate && { jmap: account.jmap.pinnedCertificate }) }
			: {
					...(account.imap.pinnedCertificate && { imap: account.imap.pinnedCertificate }),
					...(account.smtp.pinnedCertificate && { smtp: account.smtp.pinnedCertificate }),
				},
		auth: account.auth,
		oauth: account.oauthProvider ?? "",
		detectedFor: account.email.toLowerCase(),
	});
	state.domainManagement.open = false;
	state.auth.stage = "connect";
	void localOAuthProviders().then((providers) => {
		connect.providers = providers;

		if (state.auth.stage === "connect") {
			render();
		}
	});
}

function cancelConnect(): void {
	connect.password = "";
	connect.smtpPassword = "";

	if (connect.editing && local.mailbox) {
		state.auth.stage = "local";
	} else if (addingMailbox()) {
		cancelAddingMailbox();
		return;
	} else {
		state.auth.stage = "login";
	}
}

function updateConnect(name: string, value: string): boolean {
	if (name === "connect-protocol") {
		connect.protocol = value === "jmap" ? "jmap" : "imap";
		connect.auth = connect.protocol === "jmap" ? "password" : connect.auth;
		connect.error = "";
		connect.trust = null;
		return true;
	}

	const fields: Record<string, keyof ConnectForm> = {
		"connect-email": "email",
		"connect-name": "displayName",
		"connect-password": "password",
		"connect-smtp-password": "smtpPassword",
		"connect-imap-host": "imapHost",
		"connect-imap-port": "imapPort",
		"connect-imap-security": "imapSecurity",
		"connect-imap-username": "imapUsername",
		"connect-smtp-host": "smtpHost",
		"connect-smtp-port": "smtpPort",
		"connect-smtp-security": "smtpSecurity",
		"connect-smtp-username": "smtpUsername",
		"connect-jmap-url": "jmapUrl",
		"connect-jmap-username": "jmapUsername",
	};
	const field = fields[name];

	if (!field) {
		return false;
	}

	if (field === "imapSecurity" || field === "smtpSecurity") {
		connect[field] = value === "starttls" ? "starttls" : "tls";
	} else {
		(connect as unknown as Record<string, string>)[field] = value;
	}

	if (field === "imapHost") delete connect.pinned.imap;
	if (field === "smtpHost") delete connect.pinned.smtp;
	if (field === "jmapUrl") delete connect.pinned.jmap;
	return false;
}

function applySuggestion(found: LocalSuggestion): void {
	connect.imapHost = found.imap.host;
	connect.imapPort = String(found.imap.port);
	connect.imapSecurity = found.imap.security;
	connect.imapUsername = found.imap.username;
	connect.smtpHost = found.smtp.host;
	connect.smtpPort = String(found.smtp.port);
	connect.smtpSecurity = found.smtp.security;
	connect.smtpUsername = found.smtp.username;
	connect.oauth = found.oauth ?? "";
	connect.note =
		found.note ?? (found.source === "guess" ? t("These servers were guessed from your address. Check them under Servers if signing in fails.") : "");
	connect.pinned = {};
}

function jmapAddress(): string {
	const typed = connect.jmapUrl.trim();
	const domain = connect.email.trim().split("@")[1] ?? "";
	return typed || (domain ? `https://${domain}` : "");
}

function connectAccount(): LocalAccount {
	if (connect.protocol === "jmap") {
		const address = jmapAddress();
		const full = address.includes("://") ? address : `https://${address}`;
		const host = URL.canParse(full) ? new URL(full) : null;
		const username = connect.jmapUsername.trim() || connect.email.trim();
		const placeholder = { host: host?.hostname ?? "", port: Number(host?.port) || 443, security: "tls" as const, username };
		return {
			id: connect.slot,
			email: connect.email.trim(),
			displayName: connect.displayName.trim(),
			imap: placeholder,
			smtp: placeholder,
			auth: "password",
			jmap: { url: address, username, ...(connect.pinned.jmap && { pinnedCertificate: connect.pinned.jmap }) },
		};
	}

	const server = (prefix: "imap" | "smtp") => ({
		host: connect[`${prefix}Host`].trim(),
		port: Number(connect[`${prefix}Port`]),
		security: connect[`${prefix}Security`],
		username: connect[`${prefix}Username`].trim() || connect.email.trim(),
		...(connect.pinned[prefix] && { pinnedCertificate: connect.pinned[prefix] }),
	});
	return {
		id: connect.slot,
		email: connect.email.trim(),
		displayName: connect.displayName.trim(),
		imap: server("imap"),
		smtp: server("smtp"),
		auth: connect.auth,
		...(connect.auth === "oauth" && connect.oauth && { oauthProvider: connect.oauth }),
	};
}

async function detectServers(): Promise<void> {
	const email = connect.email.trim().toLowerCase();

	if (connect.protocol === "jmap") {
		if (!jmapAddress()) {
			throw new Error(t("Enter the address of the JMAP server"));
		}

		return;
	}

	if ((connect.advanced && connect.imapHost) || connect.detectedFor === email) {
		return;
	}

	connect.status = t("Finding your mail servers");
	render();
	const found = await discoverLocal(email);
	connect.detectedFor = email;

	if (!found) {
		connect.advanced = true;
		throw new Error(t("The mail servers for this address could not be found. Enter them under Servers"));
	}

	applySuggestion(found);
}

function finishConnect(account: LocalAccount): void {
	connect.password = "";
	connect.smtpPassword = "";
	rememberMailbox({ slot: account.id, serverUrl: "", email: account.email, accountId: account.id, kind: "imap" });
	void switchMailbox(account.id);
}

async function submitConnect(): Promise<void> {
	if (connect.busy) {
		return;
	}

	connect.busy = true;
	connect.error = "";
	connect.trust = null;
	render();

	try {
		await detectServers();

		if (connect.auth === "password" && connect.oauth === "microsoft" && !connect.editing) {
			connect.advanced = true;
			throw new Error(
				connect.providers.includes("microsoft")
					? t("Outlook.com accepts only Microsoft sign-in. Use Sign in with Microsoft")
					: t("Outlook.com accepts only Microsoft sign-in, which this build of RabbitMail does not include"),
			);
		}

		if (connect.auth === "password" && !connect.password && !connect.editing) {
			throw new Error(t("Enter the password"));
		}

		connect.status = t("Checking the connection");
		render();
		const saved = await saveLocalAccount(connectAccount(), connect.auth === "password" ? connect.password : undefined, connect.smtpPassword || undefined);
		finishConnect(saved.account);
	} catch (error) {
		const trust = untrustedCertificate(error);

		if (trust) {
			connect.trust = trust;
		} else {
			connect.error = localErrorText(error);
		}
	} finally {
		connect.busy = false;
		connect.status = "";
		render();
	}
}

async function connectOAuth(): Promise<void> {
	if (connect.busy) {
		return;
	}

	connect.busy = true;
	connect.error = "";
	connect.trust = null;
	render();

	try {
		await detectServers();
		const provider = connect.oauth || guessedProvider(connect.email);

		if (!provider || !connect.providers.includes(provider)) {
			throw new Error(t("This provider has no sign-in button in this build. Use a password or app password"));
		}

		connect.status = t("Finish signing in in your browser");
		render();
		await localOAuthSignIn(connect.slot, provider, connect.email.trim());
		connect.auth = "oauth";
		connect.oauth = provider;
		connect.status = t("Checking the connection");
		render();
		const saved = await saveLocalAccount(connectAccount());
		finishConnect(saved.account);
	} catch (error) {
		const trust = untrustedCertificate(error);

		if (trust) {
			connect.trust = trust;
		} else {
			connect.error = localErrorText(error);
		}
	} finally {
		connect.busy = false;
		connect.status = "";
		render();
	}
}

function connectField(label: string, name: string, value: string, type = "text", autocomplete = "off", required = true): string {
	return `
    <label class="auth-field" for="${name}">
      <span>${label}</span>
      <input id="${name}" name="${name}" data-input="${name}" type="${type}" value="${escape(value)}" autocomplete="${autocomplete}" spellcheck="false" autocapitalize="off" ${required ? "required" : ""}>
    </label>`;
}

function connectSecurity(label: string, name: string, value: LocalSecurity): string {
	return `
    <label class="auth-field" for="${name}">
      <span>${label}</span>
      <select id="${name}" name="${name}" data-input="${name}">
        <option value="tls" ${value === "tls" ? "selected" : ""}>TLS</option>
        <option value="starttls" ${value === "starttls" ? "selected" : ""}>${t("STARTTLS")}</option>
      </select>
    </label>`;
}

function connectScreen(): string {
	const provider = connect.oauth || guessedProvider(connect.email);
	const oauthReady = provider !== "" && connect.providers.includes(provider);
	const providerName = provider === "google" ? "Google" : "Microsoft";
	const usingOAuth = connect.auth === "oauth";
	const keep = connect.editing ? t("Leave empty to keep the saved one") : "";
	const jmap = connect.protocol === "jmap";
	const protocol = `
        <label class="auth-field" for="connect-protocol">
          <span>${t("Connect with")}</span>
          <select id="connect-protocol" name="connect-protocol" data-input="connect-protocol">
            <option value="imap" ${jmap ? "" : "selected"}>${t("IMAP and SMTP")}</option>
            <option value="jmap" ${jmap ? "selected" : ""}>JMAP</option>
          </select>
        </label>`;
	const servers = !connect.advanced
		? ""
		: jmap
			? `
        ${protocol}
        ${connectField(t("JMAP server"), "connect-jmap-url", connect.jmapUrl, "text", "url", false)}
        <small class="connect-hint">${t("Leave empty to use the domain of your email address. RabbitMail looks for the JMAP service at this address over HTTPS.")}</small>
        ${connectField(t("User name"), "connect-jmap-username", connect.jmapUsername, "text", "username", false)}`
			: `
        ${protocol}
        <div class="auth-divider"><span>${t("Incoming mail (IMAP)")}</span></div>
        <div class="connect-grid">
          ${connectField(t("Server"), "connect-imap-host", connect.imapHost)}
          ${connectField(t("Port"), "connect-imap-port", connect.imapPort, "number")}
          ${connectSecurity(t("Security"), "connect-imap-security", connect.imapSecurity)}
          ${connectField(t("User name"), "connect-imap-username", connect.imapUsername, "text", "username", false)}
        </div>
        <div class="auth-divider"><span>${t("Outgoing mail (SMTP)")}</span></div>
        <div class="connect-grid">
          ${connectField(t("Server"), "connect-smtp-host", connect.smtpHost)}
          ${connectField(t("Port"), "connect-smtp-port", connect.smtpPort, "number")}
          ${connectSecurity(t("Security"), "connect-smtp-security", connect.smtpSecurity)}
          ${connectField(t("User name"), "connect-smtp-username", connect.smtpUsername, "text", "username", false)}
        </div>
        ${usingOAuth ? "" : connectField(t("SMTP password, only if it differs"), "connect-smtp-password", connect.smtpPassword, "password", "current-password", false)}`;
	const trust = connect.trust
		? `
        <div class="connect-trust" role="alert">
          <strong>${connect.trust.part === "jmap" ? t("The JMAP server uses a certificate this device does not trust") : connect.trust.part === "imap" ? t("The incoming mail server uses a certificate this device does not trust") : t("The outgoing mail server uses a certificate this device does not trust")}</strong>
          <p>${t("That is normal for Proton Mail Bridge and servers with a self-signed certificate. Trust it only if this is your own server or app. Its SHA-256 fingerprint is")}</p>
          <code>${escape(groupedFingerprint(connect.trust.fingerprint).toUpperCase())}</code>
          <div><button type="button" class="auth-secondary" data-action="connect-distrust">${t("Cancel")}</button><button type="button" class="auth-primary" data-action="connect-trust">${t("Trust this certificate")}</button></div>
        </div>`
		: "";

	return `
      <div class="auth-heading"><span class="eyebrow">${connect.editing ? t("Server settings") : t("Any mail server")}</span><h1>${connect.editing ? t("Change how RabbitMail connects") : jmap ? t("Sign in with JMAP") : t("Sign in with IMAP and SMTP")}</h1><p>${t("RabbitMail connects from this device straight to Gmail, Outlook, Fastmail, Mailu, Stalwart or any other mail server. Your password stays in this device's secure storage.")}</p></div>
      <form class="auth-form" data-form="connect">
        ${connectField(t("Email address"), "connect-email", connect.email, "email", "email")}
        ${usingOAuth ? `<p class="auth-notice">${t("Signed in with {providerName}.", { providerName: escape(providerName) })}</p>` : connectField(jmap ? t("Password, app password or API token") : t("Password or app password"), "connect-password", connect.password, "password", "current-password", !connect.editing && !connect.advanced)}
        ${keep && !usingOAuth ? `<small class="connect-hint">${escape(keep)}</small>` : ""}
        ${connectField(t("Your name on sent mail"), "connect-name", connect.displayName, "text", "name", false)}
        ${connect.note ? `<p class="auth-notice" role="status">${escape(connect.note)}</p>` : ""}
        ${servers}
        ${trust}
        ${connect.error ? `<p class="auth-error">${escape(connect.error)}</p>` : ""}
        <button class="auth-primary" type="submit" ${connect.busy ? "disabled" : ""}>${connect.busy ? escape(connect.status || t("Checking the connection")) : connect.editing ? t("Check and save") : t("Sign in")}</button>
        ${oauthReady && !usingOAuth && !jmap ? `<button class="auth-secondary" type="button" data-action="connect-oauth" ${connect.busy ? "disabled" : ""}>${icon("key", 17)}${t("Sign in with {providerName}", { providerName })}</button>` : ""}
      </form>
      <div class="auth-options"><button data-action="connect-advanced">${connect.advanced ? t("Hide servers") : t("Servers")}</button><button data-action="connect-cancel">${connect.editing && local.mailbox ? t("Cancel") : t("Back")}</button></div>`;
}

function chooseFolder(folder: Folder): void {
	const availableProfiles = activeProfiles();
	const profile = availableProfiles.find((item) => item.id === state.profileId) ?? availableProfiles[0]!;
	const ids = shownAccountIds(profile.accountIds);
	state.folder = folder;
	state.view = "mail";
	state.listLimit = LIST_PAGE;
	state.selectedId = state.messages.find((message) => ids.includes(message.accountId) && inView(message))?.id ?? "";
	state.mobileView = "messages";
	void openFolder(folder);
}

function updateMailAccountDraft(name: string, value: string): void {
	const draft = state.mailAccountDraft;

	if (name === "mail-label") draft.label = value;
	else if (name === "mail-email") draft.email = value;
	else if (name === "mail-display-name") draft.displayName = value;
	else if (name === "imap-host") draft.imapHost = value;
	else if (name === "imap-port") draft.imapPort = value;
	else if (name === "imap-security") draft.imapSecurity = value as MailTransportSecurity;
	else if (name === "imap-username") draft.imapUsername = value;
	else if (name === "imap-password") draft.imapPassword = value;
	else if (name === "smtp-host") draft.smtpHost = value;
	else if (name === "smtp-port") draft.smtpPort = value;
	else if (name === "smtp-security") draft.smtpSecurity = value as MailTransportSecurity;
	else if (name === "smtp-username") draft.smtpUsername = value;
	else if (name === "smtp-password") draft.smtpPassword = value;
}

routeExternalLinks(document);
void startDesktopUpdates(render);

enableRailReorder(root, {
	move(slot, index) {
		if (!moveMailbox(slot, index)) {
			return false;
		}

		render();
		return true;
	},
});

root.addEventListener("click", (event) => {
	const target = event.target as HTMLElement;
	const actionable = target.closest<HTMLElement>("[data-action]");

	if (!actionable) {
		if (target.closest(".label-menu")) {
			return;
		}

		if (state.readerMenuOpen || labelState.menuFor) {
			state.readerMenuOpen = false;
			labelState.menuFor = "";
			render();
		}

		return;
	}

	const action = actionable.dataset.action;
	if (action === "check-desktop-updates") {
		void checkDesktopUpdates(true);
		return;
	}
	const messageId = actionable.dataset.message ?? "";
	const menuWasOpen = state.readerMenuOpen;
	const labelMenuWas = labelState.menuFor;
	state.readerMenuOpen = false;
	labelState.menuFor = "";
	if (action === "export-stop") {
		mailExport.controller?.abort();
		return;
	}
	if (action === "open-contacts") {
		state.view = "contacts";
		state.mobileView = "messages";
		void loadAddressBook(state.auth.serverUrl, render);
		render();
		return;
	}
	if (action === "add-contact") {
		const listed = state.messages.find((item) => item.id === messageId);
		state.view = "contacts";
		state.mobileView = "messages";
		openContactDraft(listed && listed.sender !== listed.senderAddress ? listed.sender : "", listed?.senderAddress ?? "");
		void loadAddressBook(state.auth.serverUrl, render);
		render();
		return;
	}
	if (action === "open-calendar") {
		state.view = "calendar";
		state.mobileView = "messages";
		showCalendarDay(actionable.dataset.day);
		void loadCalendar(state.auth.serverUrl, render);
		render();
		return;
	}
	if (action === "calendar-add-invite") {
		const listed = state.messages.find((item) => item.id === messageId);
		const invite = listed && fullMessage(listed)?.calendarInvite;
		if (invite && (!serverless() || localMode())) {
			calendarInviteStatus.set(messageId, { text: t("Adding event"), state: "busy" });
			render();
			void addInvitation(state.auth.serverUrl, invite.ical, render)
				.then((message) => {
					calendarInviteStatus.set(messageId, { text: message, state: "added" });
					render();
				})
				.catch((error: unknown) => {
					calendarInviteStatus.set(messageId, { text: error instanceof Error ? error.message : t("Event could not be added"), state: "failed" });
					render();
				});
		}
		return;
	}
	if (
		action === "calendar-invite-answer" ||
		action === "calendar-invite-record" ||
		action === "calendar-invite-remove" ||
		action === "calendar-invite-update"
	) {
		const listed = state.messages.find((item) => item.id === messageId);
		const invite = listed && fullMessage(listed)?.calendarInvite;
		const answer = actionable.dataset.answer;

		if (!invite || calendarInviteStatus.get(messageId)?.state === "busy") {
			return;
		}

		const task =
			action === "calendar-invite-record"
				? recordInvitationReply(state.auth.serverUrl, invite.ical)
				: action === "calendar-invite-remove"
					? removeCancelledEvent(state.auth.serverUrl, invite.ical)
					: action === "calendar-invite-update"
						? updateInvitedEvent(state.auth.serverUrl, invite.ical)
						: answer === "accepted" || answer === "tentative" || answer === "declined"
							? answerInvitation(state.auth.serverUrl, invite.ical, answer)
							: null;

		if (!task) {
			return;
		}

		const before = calendarInviteStatus.get(messageId);
		const shown = calendarInviteInfo.get(messageId);
		calendarInviteStatus.set(messageId, { text: "", state: "busy", ...(before?.answer && { answer: before.answer }) });
		render();
		void task
			.then((text) => {
				calendarInviteStatus.clear();
				calendarInviteInfo.clear();
				calendarInviteInfo.set(messageId, shown ?? null);
				calendarInviteStatus.set(messageId, { text, state: "added", ...(answer && { answer }) });
			})
			.catch((error: unknown) => {
				calendarInviteStatus.set(messageId, {
					text: error instanceof Error ? error.message : t("The calendar could not be changed"),
					state: "failed",
					...(before?.answer && { answer: before.answer }),
				});
			})
			.finally(() => {
				void loadCalendar(state.auth.serverUrl, render);
				render();
			});
		return;
	}
	if (action && handleCalendarAction(action, actionable, state.auth.serverUrl, render)) return;
	if (action && handleAddressBookAction(action, actionable, state.auth.serverUrl, render)) return;
	if (action?.startsWith("protected-") && handleProtectedAction(action, actionable, state.auth.serverUrl, render)) return;
	if (action?.startsWith("alias-")) {
		const context = aliasContext();

		if (context && handleAliasAction(action, actionable, context, render)) return;
	}

	if (action === "folder" && actionable.dataset.folder) {
		if (actionable.dataset.folder === "inbox") {
			setUnified(false);
		}

		chooseFolder(actionable.dataset.folder as Folder);
	} else if (action === "all-inboxes") {
		showAllInboxes();
	} else if (action === "unified-message" && actionable.dataset.slot !== undefined && actionable.dataset.message) {
		openForeign(actionable.dataset.slot, actionable.dataset.message);
		return;
	} else if (action === "unified-star" && actionable.dataset.slot !== undefined && actionable.dataset.message) {
		void starForeign(actionable.dataset.slot, actionable.dataset.message);
		return;
	} else if (action === "unified-retry" && actionable.dataset.slot !== undefined) {
		void unified.refresh(actionable.dataset.slot);
		return;
	} else if (action === "message" && actionable.dataset.message) {
		pendingOpen = null;
		const listed = state.messages.find((message) => message.id === actionable.dataset.message);

		if (listed?.folder === "drafts" && (listed.indexed || localMode())) {
			void openDraft(listed.id);
			return;
		}

		openMessage(actionable.dataset.message);
	} else if (action === "star" && actionable.dataset.message) {
		const conversation = actionable.dataset.thread ? conversationOf(messageId) : undefined;

		if (conversation) {
			const starred = conversation.members.filter((member) => member.starred).map((member) => member.id);
			void setMessageFlag(starred.length > 0 ? starred : [conversation.id], "\\Flagged", starred.length === 0);
			return;
		}

		const starred = state.messages.find((message) => message.id === messageId)?.starred ?? false;
		void setMessageFlag([messageId], "\\Flagged", !starred);
		return;
	} else if (action === "toggle-quoted" && messageId) {
		if (quotedShown.has(messageId)) {
			quotedShown.delete(messageId);
		} else {
			quotedShown.add(messageId);
		}
	} else if (action === "toggle-message-wrap" && messageId) {
		toggleMessageWrap(messageId);
	} else if (action === "toggle-thread-message" && messageId) {
		if (threadView.expanded.has(messageId)) {
			threadView.expanded.delete(messageId);
		} else {
			threadView.expanded.add(messageId);
		}
	} else if (action === "reader-menu") {
		state.readerMenuOpen = !menuWasOpen;
	} else if (action === "label-menu" && messageId) {
		labelState.menuFor = labelMenuWas === messageId ? "" : messageId;
		render();
		root.querySelector<HTMLElement>(".label-menu button, .label-menu input")?.focus();
		return;
	} else if (action === "label-toggle" && messageId && actionable.dataset.keyword) {
		labelState.menuFor = labelMenuWas;
		void setMessageLabel(threadTargets(actionable, messageId), actionable.dataset.keyword, !actionable.dataset.on);
		return;
	} else if (action === "label-remove" && messageId && actionable.dataset.keyword) {
		void setMessageLabel(threadTargets(actionable, messageId), actionable.dataset.keyword, false);
		return;
	} else if (action === "label-delete" && actionable.dataset.keyword) {
		void deleteLabelEverywhere(actionable.dataset.keyword);
		return;
	} else if (action === "labels-settings") {
		settingsView.tab = "mail";
		root.querySelector<HTMLElement>('[data-action="open-domain-management"]')?.click();
		requestAnimationFrame(() => root.querySelector("#labels-settings")?.scrollIntoView({ block: "start" }));
		return;
	} else if (action === "mark-unread" || action === "mark-read") {
		void setMessageFlag(threadTargets(actionable, messageId), "\\Seen", action === "mark-read");
		return;
	} else if (action === "archive-message") {
		void moveMessages(threadTargets(actionable, messageId), "archive");
		return;
	} else if (action === "move-inbox") {
		void moveMessages(threadTargets(actionable, messageId), "inbox");
		return;
	} else if (action === "move-junk") {
		void moveMessages(threadTargets(actionable, messageId), "junk");
		return;
	} else if ((action === "block-sender" || action === "unblock-sender") && actionable.dataset.address) {
		void setSenderBlocked(actionable.dataset.address, action === "block-sender");
		return;
	} else if (action === "move-folder" && actionable.dataset.folder) {
		void moveMessages(threadTargets(actionable, messageId), actionable.dataset.folder);
		return;
	} else if (action === "delete-message") {
		const targets = threadTargets(actionable, messageId);
		void confirmPermanentDelete(targets).then((confirmed) => {
			if (confirmed) void (actionable.dataset.thread ? deleteMessages(targets) : deleteMessage(messageId));
		});
		return;
	} else if (action === "download-attachment") {
		void downloadAttachment(messageId, Number(actionable.dataset.index ?? 0));
		return;
	} else if (action === "show-remote-images") {
		state.remoteImagesFor = messageId || state.selectedId;
	} else if (action === "trust-sender") {
		trustSender(contentOwner(), actionable.dataset.address ?? "");
	} else if (action === "distrust-sender") {
		distrustSender(contentOwner(), actionable.dataset.address ?? "");

		if (state.remoteImagesFor) {
			state.remoteImagesFor = "";
		}
	} else if (action === "discard-draft") {
		void discardDraft();
		return;
	} else if (action === "save-signature") {
		void saveSignature();
		return;
	} else if (action === "signature-editor-mode" && actionable.dataset.mode) {
		signature.htmlMode = actionable.dataset.mode === "html";
		if (!signature.htmlMode) signature.draft = cleanEditorHtml(signature.draft);
	} else if (action === "compose-editor-mode" && actionable.dataset.mode) {
		state.compose.htmlMode = actionable.dataset.mode === "html";
		if (!state.compose.htmlMode) {
			const clean = cleanEditorHtml(state.compose.html);
			if (clean !== state.compose.html) {
				state.compose.html = clean;
				markComposeDirty();
			}
		}
	} else if (action === "show-more-messages") {
		state.listLimit += LIST_PAGE;
	} else if (action === "load-older-messages") {
		void (unifiedShown() && !deepSearchActive() ? loadOlderUnified() : loadOlderMessages());
		return;
	} else if (action === "retry-message" && messageId) {
		messageErrors.delete(messageId);
	} else if (action === "remove-compose-attachment") {
		removeComposeAttachment(Number(actionable.dataset.index ?? -1));
	} else if (action === "reply" || action === "reply-all" || action === "forward") {
		openReply(messageId, action);
		render();

		if (action === "forward" && state.messages.find((item) => item.id === messageId)?.attachment) {
			void attachForwardedFiles(messageId);
		}

		const body = root.querySelector<HTMLElement>('[data-editor="compose"]');

		if (action === "forward") {
			root.querySelector<HTMLInputElement>('[data-input="compose-to"]')?.focus();
		} else if (body) {
			body.focus();
			const range = document.createRange();
			range.setStart(body.firstChild ?? body, 0);
			range.collapse(true);
			window.getSelection()?.removeAllRanges();
			window.getSelection()?.addRange(range);
			body.scrollTop = 0;
		}

		return;
	} else if (action === "toggle-range") {
		rangeOpen = !rangeOpen;
		render();
		if (rangeOpen) root.querySelector<HTMLInputElement>("#range-from")?.focus();
		return;
	} else if (action === "clear-range") {
		state.range = { from: "", to: "" };
		if (!actionable.closest(".range-bar")) rangeOpen = false;
		void synchronizeVaultIndex();
	} else if (action === "show-copies") {
		state.compose.showCopies = true;
	} else if (action === "compose") {
		const fresh = !state.compose.open && !state.compose.draftId && !state.compose.to.trim();
		openCompose();
		const preferred = filteredAccount();

		if (fresh && preferred && sendingAccounts().some((account) => account.id === preferred.id)) {
			state.compose.accountId = preferred.id;
		}
	} else if (action === "unsubscribe" && actionable.dataset.message) {
		void unsubscribe(actionable.dataset.message);
		return;
	} else if (action === "write-to" && actionable.dataset.address) {
		openWriteTo(actionable.dataset.address, actionable.dataset.message ?? "");
		render();
		root.querySelector<HTMLInputElement>('[data-input="compose-to"]')?.blur();
		root.querySelector<HTMLElement>('[data-editor="compose"]')?.focus();
		return;
	} else if (action === "close-compose") {
		closeCompose();
	} else if (action === "send-message") {
		void submitCompose();
		return;
	} else if (action === "toggle-remind") {
		state.compose.remind = !state.compose.remind;
	} else if (action === "snooze-message" && messageId) {
		reminderState.panel = { kind: "snooze", ids: threadTargets(actionable, messageId), at: localInputValue(snoozePresets()[0]!.at) };
		state.readerMenuOpen = false;
		render();
		root.querySelector<HTMLElement>(".reminder-option")?.focus();
		return;
	} else if (action === "unsnooze-message" && messageId) {
		void unsnooze(threadTargets(actionable, messageId));
		return;
	} else if (action === "follow-up-message" && messageId) {
		reminderState.panel = { kind: "follow-up", ids: [messageId], at: localInputValue(followUpPresets()[1]!.at) };
		state.readerMenuOpen = false;
		render();
		root.querySelector<HTMLElement>(".reminder-option")?.focus();
		return;
	} else if (action === "follow-up-cancel" && actionable.dataset.hash) {
		void cancelReminder(actionable.dataset.hash);
		return;
	} else if (action === "reminder-preset" && actionable.dataset.at) {
		void applyReminderPanel(new Date(actionable.dataset.at));
		return;
	} else if (action === "reminder-custom") {
		const value = root.querySelector<HTMLInputElement>("#reminder-at")?.value ?? reminderState.panel?.at ?? "";
		const at = new Date(value);

		if (!value || !Number.isFinite(at.valueOf())) {
			toast(t("Pick a date and time"), "error");
			return;
		}

		void applyReminderPanel(at);
		return;
	} else if (action === "reminder-close") {
		reminderState.panel = null;
	} else if (action === "toggle-schedule") {
		state.compose.scheduling = !state.compose.scheduling;

		if (state.compose.scheduling) {
			state.compose.remind = false;
		}

		if (state.compose.scheduling && !state.compose.scheduleAt) {
			state.compose.scheduleAt = localInputValue(schedulePresets().find((preset) => preset.label === t("Tomorrow morning"))?.at ?? new Date());
		}
	} else if (action === "schedule-preset" && actionable.dataset.at) {
		void submitCompose(true, new Date(actionable.dataset.at));
		return;
	} else if (action === "schedule-custom") {
		const value = root.querySelector<HTMLInputElement>("#schedule-at")?.value ?? state.compose.scheduleAt;
		const at = new Date(value);

		if (!value || !Number.isFinite(at.valueOf())) {
			state.compose.error = t("Pick a date and time");
			render();
			return;
		}

		void submitCompose(true, at);
		return;
	} else if (action === "open-scheduled") {
		state.view = "scheduled";
		state.mobileView = "messages";
		void loadScheduled();
	} else if (action === "scheduled-edit" && actionable.dataset.id) {
		void editScheduled(actionable.dataset.id);
		return;
	} else if (action === "scheduled-send-now" && actionable.dataset.id) {
		const id = actionable.dataset.id;
		void scheduledAction(id, async () => {
			replaceScheduled(await rescheduleMessage(state.auth.serverUrl, id, new Date()));
			return t("It will be sent within a minute");
		});
		return;
	} else if (action === "scheduled-cancel" && actionable.dataset.id) {
		const id = actionable.dataset.id;
		const item = scheduledState.items.find((entry) => entry.id === id);

		const confirmed =
			item?.status === "failed"
				? Promise.resolve(true)
				: confirmDialog({
						title: t("Cancel this scheduled message?"),
						message: t("It will not be sent and cannot be recovered."),
						confirm: t("Cancel message"),
						cancel: t("Keep it"),
						danger: true,
					});

		void confirmed.then((cancel) => {
			if (!cancel) return;
			void scheduledAction(id, async () => {
				await cancelScheduledMessage(state.auth.serverUrl, id);
				scheduledState.items = scheduledState.items.filter((entry) => entry.id !== id);
				return item?.status === "failed" ? t("The message was deleted") : t("The message will not be sent");
			});
		});
		return;
	} else if (action === "undo-send") {
		stopSendCountdown();
		render();
		root.querySelector<HTMLElement>('[data-editor="compose"]')?.focus();
		return;
	} else if (action === "send-now") {
		stopSendCountdown();
		void submitCompose(true);
		return;
	} else if (action === "pgp-download-public" && actionable.dataset.fingerprint) {
		try {
			downloadText(`${actionable.dataset.fingerprint.slice(-16)}-public.asc`, publicKeyText(actionable.dataset.fingerprint));
		} catch (error) {
			reportActionError(error);
		}

		return;
	} else if (action === "pgp-download-contact" && actionable.dataset.fingerprint && actionable.dataset.email) {
		try {
			downloadText(`${actionable.dataset.email}.asc`, contactKeyText(actionable.dataset.email, actionable.dataset.fingerprint));
		} catch (error) {
			reportActionError(error);
		}

		return;
	} else if (action === "pgp-publish" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		void pgpAction(async () => {
			pgp.published = await publishKey(state.auth.serverUrl, publicKeyText(fingerprint));
			return pgp.published.some((entry) => entry.fingerprint === fingerprint && entry.autocrypt)
				? t("The key is published. Other mail apps can find it through Web Key Directory, and mail you send carries it")
				: t("The key is published. Other mail apps can now find it through Web Key Directory");
		});
		return;
	} else if (action === "pgp-unpublish" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		void pgpAction(async () => {
			pgp.published = await unpublishKey(state.auth.serverUrl, fingerprint);
			return t("The key is no longer published");
		});
		return;
	} else if (action === "pgp-export-private" && actionable.dataset.fingerprint) {
		pgp.exportFor = actionable.dataset.fingerprint;
		pgp.exportPassphrase = "";
	} else if (action === "pgp-export-cancel") {
		pgp.exportFor = "";
		pgp.exportPassphrase = "";
	} else if (action === "pgp-remove-own" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		const absent = missingKeys().some((item) => item.summary.fingerprint === fingerprint);

		void confirmDialog({
			title: absent ? t("Remove this key from your list?") : t("Remove this private key?"),
			message: absent
				? t("Its private key is not on this device. Devices that hold it keep their copy, and other devices stop asking for it.")
				: keyring.deviceOnly
					? t("The private key is deleted from this device and taken off your list. Mail encrypted to it can no longer be read here unless you have a backup.")
					: t("Mail encrypted to it can no longer be read unless you have a backup."),
			confirm: t("Remove key"),
			danger: true,
		}).then((remove) => {
			if (!remove) return;
			void pgpAction(async () => {
				if (pgp.published.some((entry) => entry.fingerprint === fingerprint)) {
					pgp.published = await unpublishKey(state.auth.serverUrl, fingerprint);
				}

				await removeOwnKey(fingerprint);
				return t("The key was removed");
			});
		});
		return;
	} else if (action === "pgp-remove-contact" && actionable.dataset.fingerprint && actionable.dataset.email) {
		const { email, fingerprint } = actionable.dataset;
		void pgpAction(async () => {
			await removeContactKey(email, fingerprint);
			return t("The key for {email} was removed", { email });
		});
		return;
	} else if (action === "settings-tab" && actionable.dataset.tab) {
		settingsView.tab = actionable.dataset.tab as SettingsTab;
		render();
		root.querySelector("[data-settings-panel]")?.scrollTo({ top: 0 });
		root.querySelector(".settings-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
		return;
	} else if (action === "toggle-protect") {
		state.compose.protect = !state.compose.protect;
		state.compose.error = "";

		if (state.compose.protect) {
			state.compose.encrypt = false;
			state.compose.keyStatus = "";
			state.compose.scheduling = false;
		}
	} else if (action === "toggle-encryption") {
		state.compose.encrypt = !state.compose.encrypt;
		if (state.compose.encrypt) state.compose.protect = false;
		state.compose.keyStatus = "";
		if (state.compose.draftId || state.compose.dirty) markComposeDirty();
		void checkComposeKeys().then(() => {
			if (state.compose.encrypt && keyring.protection === "locked") void unlockOpenPgp();
		});
	} else if (action === "toggle-sign") {
		const address = composeAddress();
		const methods = signMethods(address);
		const active = composeSignMethod(address);

		if (!active && methods.length === 0) {
			void unlockOpenPgp().then(async (unlocked) => {
				if (!unlocked) {
					return;
				}

				await syncSmime();
				const first = signMethods(composeAddress())[0];

				if (first) {
					state.compose.sign = first;
				} else {
					pgp.error = t("You have no OpenPGP key or S/MIME certificate for {composeAddress} that can sign", { composeAddress: composeAddress() });
				}

				render();
			});
			return;
		}

		state.compose.sign = active ? (methods[methods.indexOf(active) + 1] ?? "off") : (methods[0] ?? "off");
	} else if (action === "smime-import-key") {
		settingsView.tab = "smime";
		root.querySelector<HTMLElement>('[data-action="open-domain-management"]')?.click();
		requestAnimationFrame(() => root.querySelector("#smime-import-file")?.scrollIntoView({ block: "center" }));
		return;
	} else if (action === "smime-download-own" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		void ownCertificateText(fingerprint).then((text) => downloadText(`${fingerprint.slice(0, 16)}.pem`, text, "application/x-pem-file"), reportActionError);
		return;
	} else if (action === "smime-download-contact" && actionable.dataset.fingerprint && actionable.dataset.email) {
		const { email, fingerprint } = actionable.dataset;
		void contactCertificateText(email, fingerprint).then((text) => downloadText(`${email}.pem`, text, "application/x-pem-file"), reportActionError);
		return;
	} else if (action === "smime-export" && actionable.dataset.fingerprint) {
		smimeForm.exportFor = actionable.dataset.fingerprint;
		smimeForm.exportPassword = "";
	} else if (action === "smime-export-cancel") {
		smimeForm.exportFor = "";
		smimeForm.exportPassword = "";
	} else if (action === "smime-remove-own" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		void confirmDialog({
			title: t("Remove this certificate?"),
			message: t("Its private key is deleted here. Mail encrypted to it can no longer be read unless you still have the certificate file."),
			confirm: t("Remove certificate"),
			danger: true,
		}).then((remove) => {
			if (!remove) return;
			void pgpAction(async () => {
				await removeOwnCertificate(fingerprint);
				return t("The certificate was removed");
			});
		});
		return;
	} else if (action === "smime-remove-contact" && actionable.dataset.fingerprint && actionable.dataset.email) {
		const { email, fingerprint } = actionable.dataset;
		void pgpAction(async () => {
			await removeContactCertificate(email, fingerprint);
			reopenCertificateMail(fingerprint);
			return t("The certificate for {email} was removed", { email });
		});
		return;
	} else if (action === "smime-trust" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		void confirmDialog({
			title: t("Trust this certificate?"),
			message: `${t("No certificate authority on the trusted list vouches for it, so anyone could have made it. Trust it only after you compared this fingerprint with its owner in another way:")} ${groupedFingerprint(fingerprint)}`,
			confirm: t("Trust certificate"),
		}).then((trust) => {
			if (!trust) return;
			void pgpAction(async () => {
				await setCertificateTrusted(fingerprint, true);
				reopenCertificateMail(fingerprint);
				return t("You now trust this certificate");
			});
		});
		return;
	} else if (action === "smime-distrust" && actionable.dataset.fingerprint) {
		const fingerprint = actionable.dataset.fingerprint;
		void pgpAction(async () => {
			await setCertificateTrusted(fingerprint, false);
			reopenCertificateMail(fingerprint);
			return t("You no longer trust this certificate");
		});
		return;
	} else if (action === "pgp-unlock") {
		void unlockOpenPgp();
		return;
	} else if (action === "pgp-import-key") {
		settingsView.tab = "openpgp";
		root.querySelector<HTMLElement>('[data-action="open-domain-management"]')?.click();
		requestAnimationFrame(() => root.querySelector("#pgp-import-text")?.scrollIntoView({ block: "center" }));
		return;
	} else if (action === "pgp-keep-on-device") {
		keepPgpKeysOnDevice();
		return;
	} else if (action === "pgp-move-cancel") {
		pgp.moving = false;
		pgp.movePassphrase = "";
	} else if (action === "pgp-store-on-server") {
		storePgpKeysOnServer();
		return;
	} else if (action === "pgp-forget") {
		forgetSealedKeys();
		return;
	} else if (action === "pgp-passphrase-remove") {
		void pgpAction(async () => {
			await clearKeyringPassphrase();
			await rememberUnlock(false);
			return t("The passphrase was removed");
		});
		return;
	} else if (action === "mobile-navigation") {
		state.mobileView = "navigation";
	} else if (action === "mobile-messages") {
		state.mobileView = "messages";
	} else if (action === "add-mail-account") {
		state.mailAccounts.message = "";
		state.mailAccounts.error = "";
		state.mailAccountDraft.open = true;
	} else if (action === "filter-account" && actionable.dataset.account !== undefined) {
		filterAccount(actionable.dataset.account);
	} else if (action === "close-mail-account") {
		resetMailAccountDraft();
	} else if (action === "edit-mail-account" && actionable.dataset.mailAccount) {
		editMailAccount(actionable.dataset.mailAccount);
	} else if (action === "remove-mail-account" && actionable.dataset.mailAccount) {
		void removeMailAccount(actionable.dataset.mailAccount);
		return;
	} else if (action === "open-domain-management" && sharedAccess()) {
		openDomainManagement();
		void loadSignature().then(render);

		if (sharedAccess()?.role === "manage") {
			void loadMailRules();
			void loadFilters();
		}

		return;
	} else if (action === "open-domain-management" && isOffline()) {
		openDomainManagement();
		void loadOpenPgp();
		void loadFilters();
		void loadSignature().then(render);
		return;
	} else if (action === "open-domain-management") {
		openDomainManagement();
		void loadSharedMemberships();
		void loadMailApps();
		if (state.mailAccounts.nativeSending) void loadSendApi();
		const aliases = aliasContext();
		if (aliases) void loadPrivateAliases(aliases, render);
		if (state.mailAccounts.protectedMessages) void loadProtectedLinks(state.auth.serverUrl, render);
		void loadOpenPgp();
		void loadTwoFactor();
		void loadPasskeys();
		void loadSsoIdentities();
		void loadSignIns();
		void loadMailRules();
		void loadImport();
		void loadFilters();
		void loadSignature().then(render);
		return;
	} else if (action === "forwarding-remove") {
		void changeMailRules(
			() => removeForwarding(state.auth.serverUrl),
			t("Forwarding is off"),
			rules.state?.forwarding?.verified
				? {
						title: t("Stop forwarding to {target}?", { target: rules.state.forwarding.target }),
						message: t("New mail stays in this mailbox only."),
						confirm: t("Stop forwarding"),
					}
				: undefined,
		);
	} else if (action === "two-factor-saved") {
		twoFactor.recoveryCodes = null;
		twoFactor.message = t("Two-factor sign-in is on. Other devices were signed out.");
		void loadTwoFactor();
	} else if (action === "two-factor-cancel") {
		twoFactor.enrollment = null;
		twoFactor.code = "";
	} else if (action === "copy-two-factor-codes" && twoFactor.recoveryCodes) {
		void navigator.clipboard.writeText(twoFactor.recoveryCodes.join("\n"));
	} else if (action === "delete-app-password" && actionable.dataset.appPassword) {
		void removeAppPassword(actionable.dataset.appPassword);
		return;
	} else if (action === "delete-api-key" && actionable.dataset.apiKey) {
		void removeApiKey(actionable.dataset.apiKey);
		return;
	} else if (action === "copy-api-key" && sendApi.created) {
		void navigator.clipboard.writeText(sendApi.created.secret);
	} else if (action === "copy-webhook-secret" && sendApi.createdWebhook) {
		void navigator.clipboard.writeText(sendApi.createdWebhook.secret);
	} else if (action === "test-webhook" && actionable.dataset.webhook) {
		void runWebhookTest(actionable.dataset.webhook);
		return;
	} else if (action === "delete-webhook" && actionable.dataset.webhook) {
		void removeWebhook(actionable.dataset.webhook);
		return;
	} else if (action === "remove-suppression" && actionable.dataset.suppression) {
		void dropSuppression(actionable.dataset.suppression);
		return;
	} else if (action === "suppression-page" && actionable.dataset.page) {
		void showSuppressionPage(Number(actionable.dataset.page));
		return;
	} else if (action === "open-api-reference") {
		window.open(apiReferenceUrl(), "_blank", "noopener,noreferrer");
		return;
	} else if (action === "copy-send-example") {
		void navigator.clipboard.writeText(sendApiExample()).then(
			() => toast(t("Copied"), "success"),
			() => toast(t("Could not copy"), "error"),
		);
		return;
	} else if (action === "copy-connection-value" && actionable.dataset.value) {
		void navigator.clipboard.writeText(actionable.dataset.value).then(
			() => toast(t("Copied"), "success"),
			() => toast(t("Could not copy"), "error"),
		);
		return;
	} else if (action === "copy-app-password" && mailApps.created) {
		void navigator.clipboard.writeText(mailApps.created.secret);
	} else if (action === "download-apple-profile" && mailApps.created) {
		downloadAppleProfile(mailApps.created.secret);
	} else if (action === "close-domain-management") {
		state.domainManagement.open = false;

		if (mailImport.refreshAfter) {
			mailImport.refreshAfter = false;
			setTimeout(() => void refreshQuietly(), 0);
		}
	} else if (action === "close-details") {
		closeDetails();
	} else if (action === "open-security" && actionable.dataset.message) {
		state.securityMessageId = actionable.dataset.message;
		render();
		root.querySelector<HTMLElement>('[data-action="close-security"]')?.focus();
		return;
	} else if (action === "close-security") {
		const previous = state.securityMessageId;
		state.securityMessageId = "";
		render();
		root.querySelector<HTMLElement>(`[data-action="open-security"][data-message="${CSS.escape(previous)}"]`)?.focus();
		return;
	} else if (action === "open-storage-details") {
		state.storageDetailsOpen = true;
		render();
		root.querySelector<HTMLElement>('[data-action="close-storage-details"]')?.focus();
		return;
	} else if (action === "queued-edit" && actionable.dataset.id) {
		void editQueuedSend(actionable.dataset.id);
		return;
	} else if (action === "queued-remove" && actionable.dataset.id) {
		void removeQueuedSend(actionable.dataset.id);
		return;
	} else if (action === "close-storage-details") {
		state.storageDetailsOpen = false;
		render();
		root.querySelector<HTMLElement>('[data-action="open-storage-details"]')?.focus();
		return;
	} else if (action === "copy-pgp-fingerprint" && actionable.dataset.fingerprint) {
		void navigator.clipboard.writeText(actionable.dataset.fingerprint).then(() => toast(t("Key fingerprint copied.")), reportActionError);
		return;
	} else if (action === "show-details" && actionable.dataset.message) {
		void showDetails(actionable.dataset.message);
		return;
	} else if (action === "download-original" && actionable.dataset.message) {
		void downloadOriginal(actionable.dataset.message);
	} else if (action === "details-tab" && actionable.dataset.tab) {
		details.tab = actionable.dataset.tab as DetailsTab;
		details.query = "";
	} else if (action === "copy-details" && details.data) {
		const text = details.tab === "source" ? details.data.source : details.data.headers.map((header) => `${header.name}: ${header.value}`).join("\n");
		void navigator.clipboard.writeText(text).then(() => {
			actionable.textContent = t("Copied");
			setTimeout(() => {
				actionable.textContent = details.tab === "source" ? t("Copy source") : t("Copy headers");
			}, 1500);
		});
		return;
	} else if (action === "toggle-domain-mailbox" && actionable.dataset.mailbox) {
		void toggleDomainMailbox(actionable.dataset.mailbox, actionable.dataset.enabled === "true");
		return;
	} else if (action === "verify-managed-domain") {
		void verifySelectedDomain();
		return;
	} else if (action === "revoke-domain-invitation" && actionable.dataset.invitation) {
		void revokeMailboxInvitation(actionable.dataset.invitation);
		return;
	} else if (action === "copy-domain-invitation" && state.domainManagement.createdInvitation) {
		void navigator.clipboard.writeText(state.domainManagement.createdInvitation.secret);
		state.domainManagement.message = t("Invitation copied");
	} else if (action === "test-mail-account" && actionable.dataset.mailAccount) {
		void testStoredMailAccount(actionable.dataset.mailAccount);
		return;
	} else if (action === "sync-mail-account" && actionable.dataset.mailAccount) {
		void syncStoredMailAccount(actionable.dataset.mailAccount);
		return;
	} else if (action === "filter-add") {
		filters.draft = newFilterRule();
		filters.index = -1;
		filters.message = "";
		filters.error = "";
		patchFilterSection();
		root.querySelector<HTMLInputElement>("#filter-name")?.focus();
		return;
	} else if (action === "filter-edit") {
		const index = Number(actionable.dataset.index);
		const rule = filters.rules[index];

		if (rule) {
			filters.draft = structuredClone(rule);
			filters.index = index;
			filters.message = "";
			filters.error = "";
			patchFilterSection();
		}

		return;
	} else if (action === "filter-cancel") {
		filters.draft = null;
		filters.index = -1;
		filters.error = "";
		patchFilterSection();
		return;
	} else if (action === "filter-add-condition" && filters.draft) {
		filters.draft.conditions.push({ field: "subject", operator: "contains", value: "" });
		patchFilterSection();
		return;
	} else if (action === "filter-remove-condition" && filters.draft) {
		filters.draft.conditions.splice(Number(actionable.dataset.index), 1);
		patchFilterSection();
		return;
	} else if (action === "filter-up" || action === "filter-down") {
		const index = Number(actionable.dataset.index);
		const target = action === "filter-up" ? index - 1 : index + 1;
		const next = [...filters.rules];

		if (next[index] && next[target] && !blockedSenderRuleAddress(next[index]) && !blockedSenderRuleAddress(next[target])) {
			[next[index], next[target]] = [next[target]!, next[index]!];
			filters.draft = null;
			filters.index = -1;
			void storeFilters(next, t("The order was saved."));
		}

		return;
	} else if (action === "filter-delete") {
		const index = Number(actionable.dataset.index);
		const rule = filters.rules[index];

		if (rule) {
			void confirmDialog({
				title: t("Delete the rule {name}?", { name: rule.name }),
				message: t("Mail that it already filed stays where it is."),
				confirm: t("Delete rule"),
				danger: true,
			}).then((remove) => {
				if (!remove) return;
				filters.draft = null;
				filters.index = -1;
				void storeFilters(
					filters.rules.filter((candidate) => candidate !== rule),
					t("The rule was deleted."),
				);
			});
		}

		return;
	} else if (action === "deep-search") {
		void runDeepSearch();
		return;
	} else if (action === "deep-search-more") {
		void runDeepSearch(true);
		return;
	} else if (action === "import-run") {
		void importAction(() => runImport(state.auth.serverUrl));
		return;
	} else if (action === "import-stop") {
		void importAction(() => stopImport(state.auth.serverUrl));
		return;
	} else if (action === "import-forget") {
		void confirmDialog({ title: t("Forget this server?"), message: t("Mail that was already copied stays here."), confirm: t("Forget server") }).then(
			(forget) => {
				if (forget) void importAction(() => forgetImport(state.auth.serverUrl));
			},
		);

		return;
	} else if (action === "refresh-mail") {
		void syncAllMailAccounts();
		return;
	} else if (action === "empty-trash") {
		void emptyTrash();
		return;
	} else if (action === "show-register") {
		state.auth.stage = "register";
		state.auth.error = "";
	} else if (action === "show-login") {
		state.auth.stage = "login";
		state.auth.error = "";
	} else if (action === "show-connect") {
		showConnect();
	} else if (action === "connect-cancel") {
		cancelConnect();
	} else if (action === "connect-advanced") {
		connect.advanced = !connect.advanced;
	} else if (action === "connect-trust") {
		if (connect.trust) {
			connect.pinned[connect.trust.part] = connect.trust.fingerprint;
			connect.trust = null;
			void submitConnect();
			return;
		}
	} else if (action === "connect-distrust") {
		connect.trust = null;
	} else if (action === "connect-oauth") {
		void connectOAuth();
		return;
	} else if (action === "local-edit") {
		editLocalAccount();
	} else if (action === "local-dav-disconnect") {
		void disconnectLocalDav();
		return;
	} else if (action === "demo") {
		startDemo();
		return;
	} else if (action === "leave-demo") {
		leaveDemo();
		return;
	} else if (action === "show-recover") {
		state.auth.stage = "recover";
		state.auth.error = "";
	} else if (action === "show-unlock") {
		state.auth.stage = "unlock";
		state.auth.error = "";
	} else if (action === "set-theme") {
		const choice = actionable.dataset.themeChoice;

		if (choice === "system" || choice === "light" || choice === "dark") {
			setThemePreference(choice);
		}
	} else if (action === "logout") {
		void confirmSignOut();
		return;
	} else if (action === "domain-shared-remove" && actionable.dataset.shared && actionable.dataset.member) {
		const sharedId = actionable.dataset.shared;
		const memberId = actionable.dataset.member;

		void confirmDialog({
			title: t("Remove {memberEmail}?", { memberEmail: actionable.dataset.memberEmail ?? t("this member") }),
			message: t("The shared mailbox closes on their devices."),
			confirm: t("Remove member"),
			danger: true,
		}).then((remove) => {
			if (remove)
				void changeDomainShared((domainId) => removeDomainSharedMember(state.auth.serverUrl, domainId, sharedId, memberId), t("The member was removed"));
		});

		return;
	} else if (action === "domain-shared-name" && actionable.dataset.shared && actionable instanceof HTMLInputElement) {
		const sharedId = actionable.dataset.shared;
		const show = actionable.checked;
		void changeDomainShared(
			(domainId) => setDomainSharedMemberName(state.auth.serverUrl, domainId, sharedId, show),
			show ? t("Replies show the member's name") : t("Replies show only the shared name"),
		);
		return;
	} else if (action === "open-shared" && actionable.dataset.shared) {
		void openShared(actionable.dataset.shared);
		return;
	} else if (action === "shared-notify" && actionable.dataset.shared) {
		void toggleSharedNotifications(actionable.dataset.shared);
		return;
	} else if (action === "open-mailbox" && actionable.dataset.slot !== undefined) {
		openMailbox(actionable.dataset.slot);
		return;
	} else if (action === "add-mailbox") {
		addMailbox();
		return;
	} else if (action === "push-test") {
		void pushAction(() => testPush(state.auth.serverUrl, sessionSlot()), t("A test notification is on its way."));
		return;
	} else if (action === "cancel-add-mailbox") {
		cancelAddingMailbox();
		return;
	} else if (action === "passkey-remove" && actionable.dataset.passkey) {
		void deletePasskey(actionable.dataset.passkey);
		return;
	} else if (action === "sign-in-passkey-remove" && actionable.dataset.passkey) {
		void deleteSignInPasskey(actionable.dataset.passkey);
		return;
	} else if (action === "sign-in-passkey") {
		void submitPasskeySignIn();
		return;
	} else if (action === "sign-in-sso" && actionable.dataset.provider) {
		void submitSsoSignIn(actionable.dataset.provider);
		return;
	} else if (action === "sso-cancel") {
		cancelSsoSignIn();
	} else if (action === "sso-unlink" && actionable.dataset.identity) {
		void removeSsoIdentity(actionable.dataset.identity);
		return;
	} else if (action === "unlock-passkey") {
		void unlockWithPasskey();
		return;
	} else if (action === "key-rotation-open") {
		keyRotation.open = true;
		keyRotation.error = "";
		keyRotation.message = "";
	} else if (action === "key-rotation-cancel") {
		keyRotation.open = false;
		keyRotation.currentMaster = "";
		keyRotation.newMaster = "";
		keyRotation.confirmMaster = "";
		keyRotation.error = "";
	} else if (action === "key-rotation-continue") {
		keyRotation.failed.clear();
		void reencryptStoredMail();
	} else if (action === "copy-key-recovery" && keyRotation.recoveryCode) {
		void navigator.clipboard.writeText(keyRotation.recoveryCode);
		return;
	} else if (action === "key-recovery-saved") {
		keyRotation.recoveryCode = "";
	} else if (action === "copy-recovery") {
		void navigator.clipboard.writeText(state.auth.recoveryCode);
	} else if (action === "finish-recovery" && state.auth.recoverySaved) {
		state.auth.recoveryCode = "";
		state.messages = [];
		state.selectedId = "";
		state.auth.stage = "ready";
		void synchronizeVaultIndex();
	}

	render();
});

root.addEventListener("input", (event) => {
	const input = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
	if (rememberCalendarFields(root, event.target)) render();
	rememberContactField(root, event.target);
	rememberAliasField(root, event.target);
	rememberLabelField(event.target);
	const name = input.dataset.input;
	const editor = (event.target as HTMLElement).closest?.<HTMLElement>("[data-editor]");

	if (editor) {
		syncEditor(editor);
		return;
	}

	if (name?.startsWith("connect-")) {
		if (updateConnect(name, input.value)) render();
		return;
	}

	if (name === "local-dav-address" || name === "local-dav-username" || name === "local-dav-password") {
		localDav[name.slice("local-dav-".length) as "address" | "username" | "password"] = input.value;
		return;
	}

	if (name === "search") {
		state.query = input.value;
		state.listLimit = LIST_PAGE;

		if (deepSearch.query && deepSearch.query !== state.query.trim()) {
			resetDeepSearch();
		}

		render();
		const replacement = root.querySelector<HTMLInputElement>('[data-input="search"]');
		replacement?.focus();
		replacement?.setSelectionRange(state.query.length, state.query.length);
	} else if (name === "compose-to" || name === "compose-cc" || name === "compose-bcc") {
		state.compose[ADDRESS_FIELDS[name]] = input.value;
		markComposeDirty();
		updateSuggestions(input as HTMLInputElement, name);
		scheduleKeyCheck();
	} else if (name === "compose-account") {
		state.compose.accountId = input.value;
		markComposeDirty();
	} else if (name === "compose-subject") {
		state.compose.subject = input.value;
		markComposeDirty();
	} else if (name === "compose-html-source") {
		state.compose.html = input.value;
		markComposeDirty();
	} else if (name === "signature-html-source") {
		signature.draft = input.value;
	} else if (name === "auth-mode") {
		state.auth.mode = input.value === "standard" ? "standard" : "zero-access";
		render();
	} else if (name === "auth-email") {
		state.auth.email = input.value;
	} else if (name === "auth-password") {
		state.auth.authenticationPassword = input.value;
	} else if (name === "master-password") {
		state.auth.masterPassword = input.value;
	} else if (name === "security-current-password") {
		security.currentPassword = input.value;
	} else if (name === "security-new-password") {
		security.newPassword = input.value;
	} else if (name === "security-confirm-password") {
		security.confirmPassword = input.value;
	} else if (name === "passkey-label") {
		passkeyForm.label = input.value;
	} else if (name === "passkey-master") {
		passkeyForm.master = input.value;
	} else if (name === "passkey-password") {
		passkeyForm.password = input.value;
	} else if (name === "passkey-code") {
		passkeyForm.code = input.value;
	} else if (name === "sso-provider") {
		ssoForm.provider = input.value;
	} else if (name === "sso-password") {
		ssoForm.password = input.value;
	} else if (name === "sso-code") {
		ssoForm.code = input.value;
	} else if (name === "key-current-master") {
		keyRotation.currentMaster = input.value;
	} else if (name === "key-new-master") {
		keyRotation.newMaster = input.value;
	} else if (name === "key-confirm-master") {
		keyRotation.confirmMaster = input.value;
	} else if (name === "security-current-master") {
		security.currentMaster = input.value;
	} else if (name === "security-new-master" || name === "new-master-password") {
		security.newMaster = input.value;
	} else if (name === "security-confirm-master" || name === "confirm-new-master-password") {
		security.confirmMaster = input.value;
	} else if (name === "recovery-code") {
		security.recoveryCode = input.value;
	} else if (name === "confirm-master-password") {
		state.auth.confirmMasterPassword = input.value;
	} else if (name === "invitation-code") {
		state.auth.invitationCode = input.value;
	} else if (name === "server-url") {
		state.auth.serverUrl = input.value;
	} else if (name === "auth-code") {
		state.auth.twoFactorCode = input.value;
	} else if (name === "forwarding-target") {
		rules.target = input.value;
	} else if (name === "forwarding-code") {
		rules.code = input.value;
	} else if (name === "details-query") {
		details.query = input.value;
		refreshDetailsContent();
	} else if (name === "schedule-at") {
		state.compose.scheduleAt = input.value;
	} else if (name === "reminder-at") {
		if (reminderState.panel) {
			reminderState.panel.at = input.value;
		}
	} else if (name === "remind-days") {
		state.compose.remindDays = REMIND_CHOICES.includes(Number(input.value)) ? Number(input.value) : 3;
	} else if (name === "protect-password") {
		state.compose.protectPassword = input.value;
		clearComposeError();
	} else if (name === "protect-confirm") {
		state.compose.protectConfirm = input.value;
		clearComposeError();
	} else if (name === "protect-hint") {
		state.compose.protectHint = input.value;
	} else if (name === "protect-days") {
		state.compose.protectDays = Number(input.value) || PROTECTED_DEFAULT_DAYS;
	} else if (name === "send-delay") {
		setSendDelaySeconds(Number(input.value));
	} else if (name === "account-display-name") {
		accountProfile.draft = input.value;
		accountProfile.message = "";
		accountProfile.error = "";
	} else if (name === "app-language") {
		void changeLanguage(input.value);
	} else if (name === "date-format") {
		setDateFormatPreference(input.value);
		render();
	} else if (name === "time-format") {
		setTimeFormatPreference(input.value);
		render();
	} else if (name === "message-wrap-default") {
		setDefaultMessageWrap((input as HTMLInputElement).checked);
		render();
	} else if (name === "conversation-view") {
		setConversationView((input as HTMLInputElement).checked);
		conversationMemo = null;
		threadView.id = "";

		if ((input as HTMLInputElement).checked && state.auth.stage === "ready" && !folderPages.has(folderNameFor("sent"))) {
			void loadFolderPage("sent")
				.then((loaded) => (loaded ? loadVaultMessages(loadedRecords()).then(applyEntries) : undefined))
				.then(render, () => undefined);
		}

		render();
	} else if (name === "notifications-push") {
		changePushEnabled((input as HTMLInputElement).checked);
	} else if (name === "notifications-preview") {
		const preview = (input as HTMLInputElement).checked;
		void pushAction(
			() => setPushPreview(state.auth.serverUrl, sessionSlot(), preview),
			preview ? t("Notifications show the sender and subject.") : t("Notifications only say that new mail arrived."),
		);
	} else if (name === "background-tray" || name === "background-login") {
		void changeBackground(name, (input as HTMLInputElement).checked);
	} else if (name === "notifications-local") {
		const enabled = (input as HTMLInputElement).checked;
		void setLocalBackground(enabled)
			.then(() => toast(enabled ? t("RabbitMail checks for new mail in the background.") : t("Background checks are off."), "success"))
			.catch((error) => {
				setLocalBackground(false).catch(() => undefined);
				toast(error instanceof Error ? error.message : String(error), "error");
			})
			.finally(render);
	} else if (name === "notifications-desktop") {
		setDesktopNotifications((input as HTMLInputElement).checked);
		render();
	} else if (name === "sender-icons-bimi" || name === "sender-icons-unverified" || name === "sender-icons-gravatar") {
		setSenderIconPreference(name.slice("sender-icons-".length) as keyof SenderIconPreferences, (input as HTMLInputElement).checked);
		render();
	} else if (name?.startsWith("filter-") && name !== "filter-enabled") {
		const draft = filters.draft;
		const index = Number(input.dataset.index ?? -1);
		const condition = draft?.conditions[index];
		const checked = (input as HTMLInputElement).checked;

		if (!draft) {
			return;
		}

		if (name === "filter-name") {
			draft.name = input.value;
		} else if (name === "filter-match") {
			draft.match = input.value === "any" ? "any" : "all";
		} else if (name === "filter-field" && condition) {
			condition.field = (FILTER_FIELDS.find(([field]) => field === input.value)?.[0] ?? "from") as FilterField;
		} else if (name === "filter-operator" && condition) {
			condition.operator = (FILTER_OPERATORS.find(([operator]) => operator === input.value)?.[0] ?? "contains") as FilterOperator;
		} else if (name === "filter-value" && condition) {
			condition.value = input.value;
		} else if (name === "filter-folder") {
			draft.actions.folder = input.value;
		} else if (name === "filter-read") {
			draft.actions.markRead = checked;
		} else if (name === "filter-star") {
			draft.actions.star = checked;
		} else if (name === "filter-trash") {
			draft.actions.trash = checked;
			const folder = root.querySelector<HTMLInputElement>("#filter-folder");

			if (folder) {
				folder.disabled = checked;
			}
		} else if (name === "filter-stop") {
			draft.stop = checked;
		} else if (name === "filter-label" && input.dataset.keyword) {
			const current = draft.actions.labels ?? [];
			draft.actions.labels = checked ? [...new Set([...current, input.dataset.keyword])] : current.filter((keyword) => keyword !== input.dataset.keyword);
		}
	} else if (name === "filter-enabled") {
		const index = Number(input.dataset.index);
		const checked = (input as HTMLInputElement).checked;
		void storeFilters(
			filters.rules.map((rule, position) => (position === index ? { ...rule, enabled: checked } : rule)),
			checked ? t("The rule is on.") : t("The rule is off."),
		);
	} else if (name === "import-host") {
		mailImport.host = input.value;
	} else if (name === "import-port") {
		mailImport.port = input.value;
	} else if (name === "import-security") {
		mailImport.security = input.value === "starttls" ? "starttls" : "tls";
		mailImport.port =
			mailImport.security === "starttls" ? (mailImport.port === "993" ? "143" : mailImport.port) : mailImport.port === "143" ? "993" : mailImport.port;
		const portInput = root.querySelector<HTMLInputElement>("#import-port");

		if (portInput) {
			portInput.value = mailImport.port;
		}
	} else if (name === "import-username") {
		mailImport.username = input.value;
	} else if (name === "import-password") {
		mailImport.password = input.value;
	} else if (name === "export-format") {
		mailExport.format = input.value === "mbox" ? "mbox" : "zip";
	} else if (name === "export-connected") {
		mailExport.connected = (input as HTMLInputElement).checked;
	} else if (name === "import-keep") {
		mailImport.keepSyncing = (input as HTMLInputElement).checked;
	} else if (name === "import-junk") {
		mailImport.includeJunk = (input as HTMLInputElement).checked;
	} else if (name === "import-keep-saved") {
		void importAction(() => updateImport(state.auth.serverUrl, { keepSyncing: (input as HTMLInputElement).checked }));
	} else if (name === "import-junk-saved") {
		void importAction(() => updateImport(state.auth.serverUrl, { includeJunk: (input as HTMLInputElement).checked }));
	} else if (name === "auto-reply-enabled") {
		rules.autoReply.enabled = (input as HTMLInputElement).checked;
	} else if (name === "auto-reply-subject") {
		rules.autoReply.subject = input.value;
	} else if (name === "auto-reply-body") {
		rules.autoReply.body = input.value;
	} else if (name === "auto-reply-starts") {
		rules.autoReply.startsOn = input.value;
	} else if (name === "auto-reply-ends") {
		rules.autoReply.endsOn = input.value;
	} else if (name === "delete-account-password") {
		accountDeletion.password = input.value;
	} else if (name === "delete-account-code") {
		accountDeletion.code = input.value;
	} else if (name === "two-factor-password") {
		twoFactor.password = input.value;
	} else if (name === "two-factor-code") {
		twoFactor.code = input.value;
	} else if (name === "pgp-passphrase") {
		pgp.passphrase = input.value;
	} else if (name === "pgp-passphrase-repeat") {
		pgp.passphraseRepeat = input.value;
	} else if (name === "pgp-remember" && input instanceof HTMLInputElement) {
		pgp.remember = input.checked;
	} else if (name === "pgp-address") {
		pgp.address = input.value;
	} else if (name === "pgp-profile") {
		pgp.profile = input.value === "post-quantum" ? "post-quantum" : "curve25519";
	} else if (name === "pgp-import-text") {
		pgp.importText = input.value;
	} else if (name === "pgp-import-passphrase") {
		pgp.importPassphrase = input.value;
	} else if (name === "pgp-contact-text") {
		pgp.contactText = input.value;
	} else if (name === "smime-import-password") {
		smimeForm.password = input.value;
	} else if (name === "smime-contact-text") {
		smimeForm.contactText = input.value;
	} else if (name === "smime-export-password") {
		smimeForm.exportPassword = input.value;
	} else if (name === "pgp-export-passphrase") {
		pgp.exportPassphrase = input.value;
	} else if (name === "pgp-move-passphrase") {
		pgp.movePassphrase = input.value;
	} else if (name === "app-password-label") {
		mailApps.label = input.value;
	} else if (name === "api-key-label") {
		sendApi.label = input.value;
	} else if (name === "api-key-scope") {
		const scope = API_KEY_SCOPE_ORDER.find((item) => item === input.value);
		if (!scope) return;
		const others = sendApi.scopes.filter((item) => item !== scope);
		sendApi.scopes = API_KEY_SCOPE_ORDER.filter((item) => ((input as HTMLInputElement).checked ? [...others, scope] : others).includes(item));
		render();
	} else if (name === "api-key-expiry") {
		sendApi.expiry = ["7", "30", "90", "365", "never"].includes(input.value) ? input.value : "90";
	} else if (name === "api-key-addresses") {
		sendApi.addresses = input.value;
	} else if (name === "webhook-url") {
		sendApi.webhookUrl = input.value;
	} else if (name === "suppression-email") {
		sendApi.suppressionEmail = input.value;
	} else if (name === "suppression-search") {
		sendApi.suppressionSearch = input.value;
	} else if (name === "webhook-event") {
		const event = input.value === "received" ? "received" : "delivery";
		const others = sendApi.webhookEvents.filter((item) => item !== event);
		sendApi.webhookEvents = (["delivery", "received"] as const).filter((item) =>
			((input as HTMLInputElement).checked ? [...others, event] : others).includes(item),
		);
		render();
	} else if (name === "domain-license-key") {
		state.domainManagement.licenseKey = input.value;
	} else if (name === "domain-manager-invitation") {
		state.domainManagement.managerInvitationCode = input.value;
	} else if (name === "domain-invitation-email") {
		state.domainManagement.invitationEmail = input.value;
	} else if (name === "domain-invitation-days") {
		state.domainManagement.invitationDays = input.value;
	} else if (name === "domain-invitation-storage") {
		state.domainManagement.invitationStorageMiB = input.value;
	} else if (name === "domain-invitation-sends") {
		state.domainManagement.invitationMonthlySends = input.value;
	} else if (name === "managed-domain") {
		void selectManagedDomain(input.value);
	} else if (name === "recovery-saved" && input instanceof HTMLInputElement) {
		state.auth.recoverySaved = input.checked;
		render();
	} else if (name) {
		updateMailAccountDraft(name, input.value);
	}
});

root.addEventListener("submit", (event) => {
	event.preventDefault();
	const form = event.target as HTMLFormElement;

	if (submitCalendarForm(form.dataset.form ?? "", state.auth.serverUrl, render)) {
		return;
	}

	if (submitContactForm(form.dataset.form ?? "", state.auth.serverUrl, render)) {
		return;
	}

	const aliases = form.dataset.form?.startsWith("alias-") ? aliasContext() : null;

	if (aliases && submitAliasForm(form, aliases, render)) {
		return;
	}

	if (form.dataset.form === "connect") {
		void submitConnect();
	} else if (form.dataset.form === "local-dav") {
		void connectLocalDav();
	} else if (form.dataset.form === "login") {
		void submitLogin();
	} else if (form.dataset.form === "register") {
		void submitRegistration();
	} else if (form.dataset.form === "unlock") {
		void submitUnlock();
	} else if (form.dataset.form === "recover") {
		void submitRecovery();
	} else if (form.dataset.form === "account-profile") {
		void submitAccountProfile();
	} else if (form.dataset.form === "delete-account") {
		void submitAccountDeletion();
	} else if (form.dataset.form === "change-password") {
		void submitPasswordChange();
	} else if (form.dataset.form === "change-master-password") {
		void submitMasterPasswordChange();
	} else if (form.dataset.form === "replace-vault-key") {
		void submitKeyRotation();
	} else if (form.dataset.form === "add-passkey") {
		void submitAddPasskey();
	} else if (form.dataset.form === "link-sso") {
		void submitLinkSso();
	} else if (form.dataset.form === "sso-code") {
		void submitSsoCode();
	} else if (form.dataset.form?.startsWith("two-factor-")) {
		void submitTwoFactor(form.dataset.form, (event as SubmitEvent).submitter?.hasAttribute("data-two-factor-disable") ?? false);
	} else if (form.dataset.form === "forwarding-request") {
		void changeMailRules(() => requestForwarding(state.auth.serverUrl, rules.target.trim()), t("Check that inbox for the code"));
	} else if (form.dataset.form === "forwarding-confirm") {
		void changeMailRules(() => confirmForwarding(state.auth.serverUrl, rules.code), t("Forwarding is on"));
	} else if (form.dataset.form === "filter-rule") {
		void submitFilter();
	} else if (form.dataset.form === "label-create" || form.dataset.form === "label-edit") {
		void submitLabelForm(form);
	} else if (form.dataset.form === "block-sender") {
		void setSenderBlocked(String(new FormData(form).get("address") ?? ""), true);
	} else if (form.dataset.form === "imap-import") {
		submitImport();
	} else if (form.dataset.form === "mailbox-export") {
		void runExport();
	} else if (form.dataset.form === "auto-reply") {
		const reply = rules.autoReply;
		void changeMailRules(
			() =>
				saveAutoReply(state.auth.serverUrl, {
					enabled: reply.enabled,
					subject: reply.subject,
					body: reply.body,
					startsOn: reply.startsOn || null,
					endsOn: reply.endsOn || null,
				}),
			reply.enabled ? t("Auto-reply is on") : t("Auto-reply is off"),
		);
	} else if (form.dataset.form === "mail-account") {
		void submitMailAccount();
	} else if (form.dataset.form === "pgp-create") {
		submitPgpCreate();
	} else if (form.dataset.form === "pgp-import") {
		submitPgpImport();
	} else if (form.dataset.form === "pgp-contact") {
		submitPgpContact();
	} else if (form.dataset.form === "pgp-export") {
		submitPgpExport();
	} else if (form.dataset.form === "smime-import") {
		submitSmimeImport();
	} else if (form.dataset.form === "smime-contact") {
		submitSmimeContact();
	} else if (form.dataset.form === "smime-export") {
		submitSmimeExport();
	} else if (form.dataset.form === "pgp-move") {
		submitPgpMove();
	} else if (form.dataset.form === "pgp-passphrase") {
		submitPgpPassphrase();
	} else if (form.dataset.form === "app-password") {
		void submitAppPassword();
	} else if (form.dataset.form === "api-key") {
		void submitApiKey();
	} else if (form.dataset.form === "webhook") {
		void submitWebhook();
	} else if (form.dataset.form === "suppression") {
		void submitSuppression();
	} else if (form.dataset.form === "suppression-search") {
		void searchSuppressions();
	} else if (form.dataset.form === "license") {
		void submitDomainLicense();
	} else if (form.dataset.form === "domain-manager-invitation") {
		void submitDomainManagerInvitation();
	} else if (form.dataset.form === "domain-invitation") {
		void submitDomainInvitation();
	} else if (form.dataset.form === "domain-shared-create") {
		const data = new FormData(form);
		const email = String(data.get("email") ?? "").trim();
		void changeDomainShared(
			(domainId) => createDomainSharedMailbox(state.auth.serverUrl, domainId, email, String(data.get("displayName") ?? "").trim()),
			t("{email} was added", { email }),
			form,
		);
	} else if (form.dataset.form === "domain-shared-member" && form.dataset.shared) {
		const data = new FormData(form);
		const email = String(data.get("email") ?? "").trim();
		const sharedId = form.dataset.shared;
		void changeDomainShared(
			(domainId) => setDomainSharedMember(state.auth.serverUrl, domainId, sharedId, email, String(data.get("role")) as SharedRole),
			t("{email} can open it now", { email }),
			form,
		);
	} else if (form.dataset.form === "domain-mailbox-limits") {
		void submitMailboxLimits(form);
	}
});

function deleteOpenMessageOnKey(event: KeyboardEvent): boolean {
	if (
		(event.key !== "Delete" && event.key !== "Del") ||
		event.repeat ||
		event.isComposing ||
		event.altKey ||
		event.ctrlKey ||
		event.metaKey ||
		event.shiftKey ||
		state.view !== "mail" ||
		(window.innerWidth <= 960 && state.mobileView !== "reader") ||
		!state.selectedId ||
		state.compose.open ||
		state.mailAccountDraft.open ||
		state.domainManagement.open ||
		state.securityMessageId ||
		reminderState.panel ||
		details.open
	)
		return false;

	const target = event.target as Element | null;
	if (target?.closest?.("input, textarea, select, button, a, [contenteditable='true'], [role='textbox']")) return false;
	const conversation = conversationOf(state.selectedId);
	const message = conversation?.inFolder.at(-1) ?? conversation?.latest;
	if (!message || message.folder === "trash" || !canMove(message)) return false;

	event.preventDefault();
	void moveMessages(conversation?.inFolder.map((member) => member.id) ?? [message.id], "trash");
	return true;
}

document.addEventListener("keydown", (event) => {
	if (typeof event.key !== "string") {
		return;
	}

	if (deleteOpenMessageOnKey(event)) return;

	const field = event.target instanceof HTMLInputElement ? event.target : null;

	if (event.key === "Enter" && field?.dataset.calendarField === "guest" && field.value.trim() && !event.isComposing) {
		event.preventDefault();
		if (rememberCalendarFields(root, field, true)) render();
		return;
	}

	if (event.key === "Enter" && (event.target as HTMLElement | null)?.id === "mail-search" && !event.isComposing) {
		event.preventDefault();
		void runDeepSearch();
		return;
	}

	if (suggestions.field && (event.target as HTMLElement | null)?.id === suggestions.field && !event.isComposing) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			suggestions.index = (suggestions.index + step + suggestions.items.length) % suggestions.items.length;
			drawSuggestions();
			return;
		}

		if (event.key === "Enter" || event.key === "Tab") {
			event.preventDefault();
			acceptSuggestion(suggestions.index);
			return;
		}

		if (event.key === "Escape") {
			event.preventDefault();
			hideSuggestions();
			return;
		}
	}

	if (event.key === "Escape" && state.view === "contacts" && closeContactDialog()) {
		render();
		return;
	}
	if (event.key === "Escape" && state.view === "calendar" && closeCalendarDialog(true, render)) {
		render();
		return;
	}

	if (event.key === "Escape" && labelState.menuFor) {
		labelState.menuFor = "";
		render();
		root.querySelector<HTMLElement>('[data-action="label-menu"]')?.focus();
		return;
	}

	if (event.key === "Escape" && details.open) {
		closeDetails();
		render();
		return;
	}

	if (event.key === "Escape" && reminderState.panel) {
		reminderState.panel = null;
		render();
		return;
	}

	if (event.key === "Escape" && state.securityMessageId) {
		const previous = state.securityMessageId;
		state.securityMessageId = "";
		render();
		root.querySelector<HTMLElement>(`[data-action="open-security"][data-message="${CSS.escape(previous)}"]`)?.focus();
		return;
	}

	if (event.key === "Escape" && state.storageDetailsOpen) {
		state.storageDetailsOpen = false;
		render();
		root.querySelector<HTMLElement>('[data-action="open-storage-details"]')?.focus();
		return;
	}

	if (event.key === "Escape" && (state.compose.open || state.mailAccountDraft.open || state.domainManagement.open)) {
		if (state.compose.open) {
			closeCompose();
		}

		if (state.mailAccountDraft.open) {
			resetMailAccountDraft();
		}

		state.domainManagement.open = false;

		render();
	}
});

root.addEventListener("mousedown", (event) => {
	const option = (event.target as Element | null)?.closest?.<HTMLElement>("[data-suggest-index]");

	if (option) {
		event.preventDefault();
		acceptSuggestion(Number(option.dataset.suggestIndex));
	}
});

root.addEventListener("focusout", (event) => {
	if (suggestions.field && (event.target as HTMLElement | null)?.id === suggestions.field) {
		hideSuggestions();
	}
});

root.addEventListener("change", (event) => {
	const input = event.target as HTMLInputElement;
	if (input.dataset.formatSelect) {
		applyFormat(input.dataset.formatSelect === "block" ? "formatBlock" : "fontSize", input.dataset.editorTarget ?? "", input.value);
		return;
	}
	if (input.dataset.formatColor) {
		applyFormat(input.dataset.formatColor, input.dataset.editorTarget ?? "", input.value);
		return;
	}
	if (input instanceof HTMLSelectElement && input.dataset.domainSharedRole) {
		const sharedId = input.dataset.domainSharedRole;
		const email = input.dataset.memberEmail ?? "";
		const role = input.value as SharedRole;
		void changeDomainShared((domainId) => setDomainSharedMember(state.auth.serverUrl, domainId, sharedId, email, role), t("Access changed"));
		return;
	}
	if (rememberCalendarFields(root, event.target, true)) render();
	const name = input.dataset.change;

	if (name === "compose-files") {
		void attachComposeFiles([...(input.files ?? [])]);
		return;
	}

	if (name === "scheduled-time" && input.dataset.id) {
		const id = input.dataset.id;
		const at = new Date(input.value);

		if (input.value && Number.isFinite(at.valueOf())) {
			void scheduledAction(id, async () => {
				const item = await rescheduleMessage(state.auth.serverUrl, id, at);
				replaceScheduled(item);
				return t("It will be sent {time}", { time: scheduleTimeText(new Date(item.sendAt)) });
			});
		}

		return;
	}

	if (name === "mail-account-sync-interval" && input.dataset.id) {
		void changeMailAccountSyncInterval(input.dataset.id, Number(input.value));
		return;
	}

	if (name === "keep-unlocked") {
		if (input.checked) {
			localStorage.setItem(KEEP_UNLOCKED_KEY, "on");
		} else {
			localStorage.removeItem(KEEP_UNLOCKED_KEY);
			keptVaults.clear();
		}

		void unified.refresh();
		render();
		return;
	}

	if (name === "offline-keep" && state.auth.account) {
		void changeOfflineKept(state.auth.account.id, input.checked);
		return;
	}

	if (name === "offline-messages" && state.auth.account) {
		setOfflineMessages(state.auth.account.id, Number(input.value));
		render();
		void downloadForOffline();
		return;
	}

	if (name === "sign-default") {
		if (input.checked) {
			localStorage.setItem(signPreferenceKey(), "on");
		} else {
			localStorage.removeItem(signPreferenceKey());
		}

		render();
		return;
	}

	if (name === "sign-default-method") {
		localStorage.setItem(signPreferenceKey(), input.value === "smime" ? "smime" : "on");
		render();
		return;
	}

	if (name === "smime-import-file" || name === "smime-contact-file") {
		const file = input.files?.[0];

		if (file && file.size > 1024 * 1024) {
			reportActionError(new Error(t("The file is too large to be a certificate")));
		} else if (file) {
			void file.arrayBuffer().then((buffer) => {
				const bytes = new Uint8Array(buffer);

				if (name === "smime-import-file") {
					smimeForm.file = bytes;
					smimeForm.fileName = file.name;
					render();
					root.querySelector<HTMLElement>("#smime-import-password")?.focus();
					return;
				}

				void pgpAction(async () => t("The certificate for {addresses} was added", { addresses: (await importContactCertificates(bytes)).join(", ") }));
			}, reportActionError);
		}

		return;
	}

	if (name === "pgp-import-file" || name === "pgp-contact-file") {
		const file = input.files?.[0];

		if (file) {
			void readKeyFile(file, name === "pgp-import-file" ? "PRIVATE" : "PUBLIC").then((text) => {
				if (name === "pgp-import-file") {
					pgp.importText = text;
				} else {
					pgp.contactText = text;
				}

				render();
			}, reportActionError);
		}

		return;
	}

	if (name !== "range-from" && name !== "range-to") {
		return;
	}

	const next = { ...state.range, [name === "range-from" ? "from" : "to"]: input.value };

	if (next.from && next.to && next.from > next.to) {
		render();
		return;
	}

	state.range = next;
	void synchronizeVaultIndex();
});

root.addEventListener("dragover", (event) => {
	if (state.compose.open && !state.compose.sent && (event.target as HTMLElement).closest(".compose-card") && event.dataTransfer?.types.includes("Files")) {
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	}
});

root.addEventListener("drop", (event) => {
	if (state.compose.open && !state.compose.sent && (event.target as HTMLElement).closest(".compose-card") && event.dataTransfer?.files.length) {
		event.preventDefault();
		void attachComposeFiles([...event.dataTransfer.files]);
	}
});

root.addEventListener("mousedown", (event) => {
	const button = (event.target as HTMLElement).closest<HTMLElement>("[data-format]");

	if (button) {
		event.preventDefault();
		applyFormat(button.dataset.format ?? "", button.dataset.editorTarget ?? "");
	} else {
		const control = (event.target as HTMLElement).closest<HTMLElement>("[data-format-select], [data-format-color]");
		if (control) {
			const editor = root.querySelector<HTMLElement>(`[data-editor="${control.dataset.editorTarget ?? ""}"]`);
			if (editor) saveEditorSelection(editor);
		}
	}
});

document.addEventListener("selectionchange", () => {
	const selected = selectionElement(window.getSelection()?.anchorNode ?? null);
	const editor = selected?.closest<HTMLElement>("[data-editor]");
	if (!editor || !editorSelection(editor)) return;
	saveEditorSelection(editor);
	updateEditorToolbar(editor.dataset.editor ?? "");
});

root.addEventListener("click", (event) => {
	const button = (event.target as HTMLElement).closest<HTMLElement>("[data-format]");

	if (button && event.detail === 0) {
		applyFormat(button.dataset.format ?? "", button.dataset.editorTarget ?? "");
	}
});

root.addEventListener("paste", (event) => {
	const editor = (event.target as HTMLElement).closest?.<HTMLElement>("[data-editor]");

	if (!editor || !event.clipboardData) {
		return;
	}

	event.preventDefault();

	const html = event.clipboardData.getData("text/html");
	if (editor.dataset.editor === "compose" && isHtmlDocument(html)) {
		state.compose.html = html;
		markComposeDirty();
		render();
		return;
	}
	if (editor.dataset.editor === "signature" && isHtmlDocument(html)) {
		signature.draft = html;
		render();
		return;
	}
	const clean = html ? sanitizeComposeHtml(html) : "";

	if (clean) {
		document.execCommand("insertHTML", false, clean);
	} else if (editor.dataset.editor === "compose" && event.clipboardData.files.length > 0) {
		void attachComposeFiles([...event.clipboardData.files]);
		return;
	} else {
		document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
	}

	syncEditor(editor);
});

window.addEventListener("beforeunload", (event) => {
	if (state.compose.dirty || state.compose.draftSaving || draftPromise) {
		void saveComposeDraft();
		event.preventDefault();
	}
});

root.addEventListener(
	"scroll",
	(event) => {
		const list = event.target as HTMLElement;

		if (!list.classList?.contains("message-list") || list.scrollTop + list.clientHeight < list.scrollHeight - 400) {
			return;
		}

		if (listConversations().length > state.listLimit) {
			state.listLimit += LIST_PAGE;
			render();
		}
	},
	true,
);

let liveUpdates: LiveConnection | null = null;

function startLiveUpdates(): void {
	if (liveUpdates || state.auth.stage !== "ready" || !unlockedVault || (nativeAndroid && document.hidden)) {
		return;
	}

	liveUpdates = connectLiveUpdates(state.auth.serverUrl, sessionSlot(), (slot) => {
		if (slot === undefined || slot === sessionSlot()) {
			void refreshQuietly();
			void watchActiveMailbox();
		} else {
			void refreshOtherMailboxes();
		}
	});
}

function stopLiveUpdates(): void {
	liveUpdates?.stop();
	liveUpdates = null;
}

function liveUpdatesVisibility(): void {
	if (nativeAndroid && document.hidden) {
		stopLiveUpdates();
	} else if (liveUpdates) {
		liveUpdates.resume();
	} else {
		startLiveUpdates();
	}
}

async function watchActiveMailbox(): Promise<void> {
	const email = state.auth.account?.email;

	if (!desktopNotificationsEnabled() || state.auth.stage !== "ready" || !email) {
		return;
	}

	const slot = sessionSlot();
	noticeUnread(slot, email, await inboxUnread(state.auth.serverUrl, slot).catch(() => null));
}

function refreshInBackground(): void {
	if (localMode() && !document.hidden) {
		void refreshLocal(false);
	}

	void refreshQuietly();
	catchUp();
	void refreshOtherMailboxes(true);
	void watchActiveMailbox();

	if (!document.hidden) {
		void openNotifiedMailbox();
	}

	if (state.view === "calendar" && !document.hidden) {
		void refreshCalendarQuietly(state.auth.serverUrl, render);
	}

	if (state.view === "scheduled" && !document.hidden) {
		void loadScheduled();
	}
}

setInterval(refreshInBackground, 60_000);
root.addEventListener("focusout", () => setTimeout(catchUp, 0));
document.addEventListener("visibilitychange", refreshInBackground);
document.addEventListener("visibilitychange", liveUpdatesVisibility);
document.addEventListener("visibilitychange", appBadgeVisibility);

function androidBack(): boolean {
	if (cancelDialog()) {
		return true;
	}
	if (suggestions.field) {
		hideSuggestions();
		return true;
	}
	if (state.view === "calendar" && closeCalendarDialog(true, render)) {
		render();
		return true;
	}
	if (details.open) {
		closeDetails();
		render();
		return true;
	}
	if (reminderState.panel) {
		reminderState.panel = null;
		render();
		return true;
	}
	if (state.securityMessageId) {
		state.securityMessageId = "";
		render();
		return true;
	}
	if (state.storageDetailsOpen) {
		state.storageDetailsOpen = false;
		render();
		return true;
	}
	if (state.compose.open || state.mailAccountDraft.open || state.domainManagement.open) {
		if (state.compose.open) closeCompose();
		if (state.mailAccountDraft.open) resetMailAccountDraft();
		state.domainManagement.open = false;
		render();
		return true;
	}
	if (state.view !== "mail") {
		state.view = "mail";
		state.mobileView = "messages";
		render();
		return true;
	}
	if (state.mobileView !== "messages") {
		state.mobileView = "messages";
		render();
		return true;
	}
	return false;
}

if (nativeAndroid) {
	void onBackButtonPress(() => {
		if (!androidBack()) moveAndroidToBack();
	});
}

startTheme();
render();
registerServiceWorker();

if (pushSupport() === "web") {
	navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as { type?: unknown; mailbox?: unknown } | null;

		if (data?.type === "open-mailbox" && typeof data.mailbox === "string") {
			openMailboxByEmail(data.mailbox);
		}
	});
}

async function start(): Promise<void> {
	const linked = new URLSearchParams(location.search).get("mailbox");

	if (linked !== null) {
		history.replaceState(null, "", location.pathname);
	}

	const notified = linked ?? (await androidOpenedMailbox());
	const target = notified ? savedMailboxes().find((item) => item.email.toLowerCase() === notified.toLowerCase()) : undefined;

	if (target && target.slot !== activeMailboxSlot()) {
		selectMailbox(target.slot);
	}

	const returned = readSsoReturn();
	singleSignOn.returned = returned;
	await restoreSession();

	if (returned?.error) {
		if (state.auth.stage === "login") {
			state.auth.error = returned.error;
			render();
		} else {
			toast(returned.error, "error");
		}
	} else if (returned?.linked) {
		toast(t("Your {linked} sign-in is linked. You can now sign in with it.", { linked: returned.linked }));
	}
}

void start();
void startDesktopBackground();
