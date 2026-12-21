# Mailboxes and mail apps

## Mailbox types

Every mailbox is either zero-access or standard. The type is chosen when the account is created.

A zero-access mailbox works as described in the [encryption model](#encryption-model). Only the user's devices hold the vault key, the server cannot read stored mail, and the mailbox opens with a separate master password.

A standard mailbox has no master password. The client creates the vault and gives its key to the server, which stores it encrypted with the server credential key. Stored mail is still encrypted, but the server can decrypt it. This is what allows server-side access for other mail apps. It protects against disclosure of storage or backups alone, not against a compromised server or its operator.

Each user can set a display name under Settings, Account in the RabbitMail client. It replaces the default RabbitMail mailbox label beside the account address and appears as the sender name on messages sent with the RabbitMail composer. The name is saved on the server and follows the user across devices.

## Several mailboxes in one app

The web client and the apps can stay signed in to several mailboxes at once, on the same RabbitMail server or on different ones. Each mailbox appears in the bar on the left with its count of unread messages in the Inbox, and the plus button below them adds another one. Selecting a mailbox opens it. A zero-access mailbox asks for its master password or passkey each time it is opened, because its vault key is never stored on the device. The unread counts of the other mailboxes come from the server's folder index and refresh every minute, so they also work for zero-access mailboxes that are still locked.

Every mailbox keeps its own session. In a browser each one has its own HttpOnly cookie, and the apps keep one token per mailbox in the system keychain or in Android Keystore. Signing out ends only the session of the open mailbox and opens the next one. A device keeps up to 20 mailboxes.

## Notifications

Settings under Notifications turns on notifications about new mail for the open mailbox on this device. The server sends a notice when mail arrives in the inbox, either over SMTP or from a connected account during its automatic check. Mail that filter rules file in another folder or mark as read, and mail that lands in Junk, does not notify.

In a browser the notice goes through the browser's push service (Web Push). Each notice is encrypted to the device as RFC 8291 describes and signed with the server's VAPID key, so the push service learns only that a message was sent and how large it was. The VAPID key pair is created on first use and kept in the database, encrypted with the credential key. A push subscription is tied to the session that created it. Signing out, or ending the session in any other way, stops its notifications, and subscriptions that the push service no longer knows are deleted.

The Android app receives the same notices through UnifiedPush, so it works without Google services. Install a UnifiedPush distributor such as ntfy, which can use ntfy.sh or your own ntfy server, and turn on notifications in RabbitMail. Android asks for permission to show notifications the first time. Tapping a notification opens the mailbox it belongs to.

By default a notice only says that new mail arrived for which address. For a standard mailbox, Show sender and subject adds those to the notice on that device. A zero-access mailbox never includes them, because the server cannot read its mail. One device gets notifications from one RabbitMail server, because a browser and the Android app can only hold one server key at a time. Several mailboxes on the same server share one subscription.

The desktop apps cannot receive Web Push. While a desktop app runs, it shows a system notification when new inbox mail arrives and the window is not in focus, right away for the open mailbox and within a minute for the others. This can be turned off under Notifications. Closing the window keeps RabbitMail running in the system tray, so notifications continue until you choose Quit RabbitMail in the tray menu. Settings can turn this off and can start RabbitMail hidden in the tray when you sign in to the computer. Opening RabbitMail again while it runs in the tray brings back its window. On Linux the tray needs the AppIndicator library, and without it closing the window quits the app as before.

## Other mail apps

A standard mailbox can be used from other mail apps such as Thunderbird, Apple Mail, or a phone's mail app. Zero-access mailboxes cannot, because the server is unable to read them.

Mail apps sign in with the mailbox address and an app password, never the account password. App passwords are created in the settings dialog of the RabbitMail client, shown once, and can be removed individually. The same dialog shows the server names and ports to enter in the mail app.

Set `RABBITMAIL_IMAP_ENABLED=true` to serve IMAP on port 993. The service accepts TLS connections only and has no unencrypted mode. It provides the Inbox, Drafts, Sent, Archive, Junk, and Trash folders, user-created folders, flags, server-side search, and push notification of new mail through IDLE.

Searching message text over IMAP makes the server decrypt every message it examines. A search by sender, recipient, subject, header, or body that names no dates is therefore limited to mail from the last 365 days by default, which the console's Settings can change. A search that includes its own date condition covers exactly those dates, and searches by flags, size, or date alone always cover the whole folder. Set the value to 0 to remove the limit.

Set `RABBITMAIL_SMTP_SUBMISSION_ENABLED=true` to accept outgoing mail from mail apps on port 587. It requires STARTTLS before sign-in and needs `RABBITMAIL_SMTP_OUTBOUND_ENABLED=true`. Submitted mail is signed, queued, and counted against the send allowance exactly like mail sent from the RabbitMail client. The From header must be the signed-in mailbox address.

Set `RABBITMAIL_SMTP_SUBMISSION_TLS_PORT` to also accept mail apps on a port that starts TLS at once, as RFC 8314 recommends and as port 465 does. Some phones, printers and older apps only support this. It needs submission to be enabled, follows the same rules as port 587, and the PROXY protocol works on it too. The Docker setup listens on 2465 inside the container and publishes it as 465. When it is enabled, Thunderbird and Outlook setup offer it first, the Apple profile uses it, and the DNS guide adds a `_submissions._tcp` record.

All three services use the same certificate. RabbitMail gets it from Let's Encrypt when that is turned on under Mail apps in the console, and otherwise reads it from `RABBITMAIL_SMTP_TLS_CERT_PATH`. The same page sets the host name mail apps connect to, which is `RABBITMAIL_SMTP_HOSTNAME` unless you enter another one, and lets mail apps connect [through the edge servers](deployment.md#at-home-behind-edge-servers-and-cloudflare).

The RabbitMail web client and IMAP share one folder and flag index for the hosted mailbox. A message moved, starred, marked read, or deleted in a mail app shows the same way in the web client, and the reverse. Mail synchronized from an external provider account is outside this index. In the web client its read and star state lasts only until the page is reloaded, and deleting it removes the RabbitMail copy without touching the provider.

A zero-access mailbox can be converted to a standard one by a client that has unlocked the vault. A standard mailbox can be converted to a zero-access one by setting a master password, but the server has already held the key, so this protects only against later disclosure of the stored key. The server API supports both conversions. The client does not offer them yet.

The client can register and sign in against RabbitMail Server. Account authentication uses an HttpOnly session cookie. Vault creation and unlocking run in the browser, and the master password is never included in an API request. Demo mode remains available without a server.

### Connected provider accounts

Authenticated users can add IMAP and SMTP accounts from the client and test both connections. Provider passwords are encrypted with AES-256-GCM before they are written to the database. Account ownership and the mail account ID are authenticated with each credential envelope, and API responses never include provider passwords.

The compose window can submit validated messages through a selected account. RabbitMail Server fixes the sender identity to that stored account, resolves the SMTP destination under the same private-network policy as connection tests, and disables file and URL content access in Nodemailer. The exact RFC 822 bytes accepted for SMTP delivery are encrypted to the user's vault and shown in Sent after the client refreshes its vault index. With Encrypt turned on, the client encrypts and signs the message with OpenPGP before it leaves the browser.

### OpenPGP

Under Settings, each user can create an OpenPGP key for any of their sending addresses, import a private key with its passphrase, download the public key and back up the private key with a new passphrase. A Curve25519 key works with every OpenPGP app. A post quantum key uses ML-KEM-1024 with X448 and ML-DSA-87 with Ed448, and only recent apps such as GnuPG 2.5 and Sequoia read it, so someone who writes to people with older apps also needs a Curve25519 key. Publish lets other mail apps find the key through Web Key Directory. Only one key is published for each address, and publishing another key for the same address replaces it.

In compose, Encrypt looks up a key for every recipient. Keys of RabbitMail users who published one are found on the server, and keys of other people are found through the Web Key Directory of their domain. Keys that are found are kept under Contact keys, where keys can also be added by hand. A message is sent only when every recipient has a key. The reader decrypts OpenPGP mail, checks its signature and shows the result above the subject. Replies to an encrypted message are encrypted by default.

### Moving mail from another server

Settings has an Import mail section that copies a whole mailbox from any IMAP server, such as an old Mailu, Dovecot or provider account, into the hosted RabbitMail mailbox. It copies every folder and all history, keeps the read, flagged, answered and draft marks, keywords and the original received dates, and maps Sent, Drafts, Archive, Junk and Trash to the RabbitMail folders by their special-use flags or common names in several languages. Other folders keep their names and nesting. Junk and Trash are skipped unless the user asks for them. Messages larger than the message size setting and messages already marked deleted on the old server are skipped.

The import runs on the server, so the browser can be closed. It remembers the last UID of every folder and a SHA-256 digest of every copied message, so running it again copies only new mail, never copies a message twice even when it sits in two folders, and does not bring back mail deleted in RabbitMail. Each run also carries over read and flag changes made on the old server since the last run, but never deletes anything on either side. With Keep copying new mail turned on, the server repeats the import every 10 minutes, which lets mail keep arriving at the old server until DNS points to RabbitMail. The old server is only read and never changed.

Imported mail does not receive a new SPF, DKIM or DMARC result from RabbitMail. The client therefore does not offer automatic loading of external images from those messages, but Load once remains available for external images. Images embedded in the message display locally.

Each message is encrypted to the user's public vault key as it arrives, the same way as delivered mail, so this works for zero-access mailboxes as well. The password for the old server is encrypted with AES-256-GCM under the server credential key and bound to the account, and it is deleted when the user forgets the server. The import counts against the storage limit and stops with a message when the mailbox is full.

### Synchronizing connected accounts

The server checks every connected account for new INBOX mail on its own, every 10 minutes by default, even when no app is open. Settings under Import and apps sets how often for each account: every 5, 10 or 30 minutes, every hour, or only when you ask. Each check reads batches until the inbox is caught up, up to 10 batches, and the time and any error of the last check are shown next to the account. A failed check is tried again at the next interval. Accounts of suspended users are skipped. The refresh button next to an account still synchronizes it right away. RabbitMail opens the mailbox read-only, downloads a bounded batch, encrypts each raw RFC 822 message and its IMAP metadata to the user's public vault key, then writes only the encrypted object to filesystem, NFS, or S3 storage. UIDVALIDITY and UID cursors make later synchronization incremental. Repeated batches are idempotent.

Edit next to a connected account changes its label, address, display name, servers and passwords. A password field left empty keeps the saved password, but a new IMAP or SMTP host needs its password again, so a saved password is never sent to a different server. The server tests both connections with the new settings and saves them only when both work, and a successful save clears the last sync error. Remove deletes the account and its encrypted passwords. Mail already copied into the vault stays. With more than one account, the sidebar lists All accounts above them. Clicking an account shows only its mail in every folder, with matching counts and search, and makes it the default sender for new messages. Clicking it again, or All accounts, shows everything together. The choice is remembered on the device for each mailbox. Only the inbox of a connected account is copied, so its other folders hold just the mail you send through it from RabbitMail or move there yourself. Gmail, Outlook and other providers with two-step verification refuse the normal account password over IMAP and SMTP and need an app password created in the provider's security settings.

### Reading and searching mail

After the vault is unlocked, the client lists the messages in the selected date range and shows them from small encrypted summaries that hold the sender, recipients, subject, date, a preview line and the attachment list. The server writes a summary next to every message it stores, encrypted to the same vault key as the message, and returns up to 100 of them in one request. The full message is downloaded and decrypted only when it is opened. Summaries are kept in the browser's IndexedDB, encrypted with a key derived from the vault, so a reload shows the mailbox without downloading anything but the list. Mail stored by an older RabbitMail has no summary yet. The client downloads such a message once, creates the summary and uploads it, so this happens only the first time. Signing out deletes the cached summaries. While the vault is unlocked, the client keeps one connection open to `/api/v1/events`, and the server announces new inbox mail on it the moment it is stored, so the list updates within a second. The connection is checked against the session every 30 seconds and closes when the session ends, and an account can hold at most 10 of them. The Android app closes it while in the background and relies on push notifications there. The client also checks for new mail every minute and whenever the tab becomes visible again.

The client loads only mail inside the date range shown above the message list, which starts as the last year. The From and To fields change the range, and the search box searches the sender, subject and preview of what is loaded as you type. Pressing Enter or Search all mail searches the whole mailbox in every folder and every date. For a standard mailbox the server decrypts each message and searches its subject, addresses, text and attachment names, newest first, about 2,000 messages or five seconds at a time, and Search older mail continues where it stopped. Words are all required and can be limited with `from:`, `to:` and `subject:`, and quotes search for a phrase. Accents and case are ignored.

A zero-access mailbox cannot be searched on the server, so the client loads the summaries of every date instead and searches their sender, subject and preview. Folder counts cover the same range. The list shows 100 messages at a time and adds more while scrolling. The server filters by message date before anything is listed, and the client lists at most 25,000 messages in one range. The 40 most recently opened messages stay in memory and are not downloaded again.

HTML mail is displayed inside a sandboxed frame that cannot run scripts or submit forms. Images embedded in the message with Content-ID display locally without contacting the sender. Images and other content from the internet stay blocked, because loading them tells the sender when and from where a message was opened. The reader can load external images once, or always for a sender whose message passed DMARC. Trusted senders are kept on the device and can be removed in Settings under Privacy. Tracking pixels, hidden images and link pings are removed even when content is loaded, and requests carry no referrer. Attachments are listed and can be downloaded, which decrypts the message again on demand.

### Message actions and composition

The reader can archive, delete, star, mark unread, and move messages to and from Junk. Deleting moves a message to Trash, and deleting from Trash removes it permanently. Pressing Delete while reading a message also moves it to Trash. Trash has no automatic expiration. The Empty Trash button permanently deletes every message in the hosted RabbitMail mailbox's Trash, including messages outside the selected date range. Reply, reply all, and forward open the compose window with the recipients, subject, quoted message, and threading headers filled in. The compose window supports Cc and Bcc, bold, italic, underline, strikethrough, lists, quotes and links. Messages are sent as HTML with a plain text version generated from the same content. Pasted content keeps only that basic formatting, and images, scripts, styles and unsafe links are removed. A signature set in the settings dialog is added below new messages, replies and forwards.

While typing in the To, Cc and Bcc fields of a new message, the client suggests people you have received mail from or written to, ranked by how often and how recently. The suggestions are built on the device from the messages already loaded, so they never leave it. The browser's own autofill is turned off for these fields and the subject.

The More actions menu of an open message has View details and headers and Download original (.eml). The details window shows a summary with warnings when replies or bounces go to another domain, the Authentication-Results, DKIM signatures, spam filter headers and the MIME structure. It also shows the route of the message built from its Received headers, with the delay between hops, every header with a filter, and the full source with find and copy. The original is decrypted on the device for this and is never sent anywhere.

After Send, the compose window waits 10 seconds before the message leaves, with Undo and Send now buttons. Settings under Mail change the wait from 5 to 60 seconds or turn it off for the device.

Messages from the RabbitMail mailbox can be scheduled with Schedule next to Send, using a suggested time or any date and time up to a year ahead. The server keeps the message and sends it at that time even when no device is open. Scheduled in the sidebar lists the waiting messages, where the time can be changed, a message can be sent right away, cancelled, or turned back into a draft with Edit. A message that could not be sent at its time, for example because the send limit was reached, stays there marked as failed. The console sets how many messages each mailbox can keep scheduled. Scheduling is available for the RabbitMail mailbox and its addresses, not for connected provider accounts.

### Sender icons and appearance

Senders are shown with their brand logo when their domain publishes one through BIMI, and otherwise with their Gravatar picture. The RabbitMail server looks icons up, checks them and caches them for a day, so logo hosts and Gravatar never see the reader's address or when a message was opened. A logo gets a blue check mark when a trusted authority certified it with a mark certificate, the domain enforces DMARC and the message passed DMARC. Logos without a valid certificate are shown with an orange warning, because anyone can publish them. Messages rated dangerous never show an icon. Settings under Privacy turn brand logos, unverified logos and Gravatar on or off for the device, and the administrator can turn the lookups off for the whole server under Settings in the console.

The web client and the administration console have a light and a dark theme. Settings offers System, Light and Dark, and System follows the device. The choice is kept in the browser. In the dark theme, HTML messages are shown on a white card because most of them are designed for a white background.

### Drafts and attachments

The compose window saves a draft to the Drafts folder a few seconds after each change and when it is closed. Every closed message is its own draft, and New message always starts empty. Mail apps see the same Drafts folder over IMAP. Opening a draft from the folder continues it, and sending or discarding it removes it. Leaving the page with unsaved changes asks for confirmation. Files are attached with the paperclip button or by dropping them on the compose window, and forwarding carries the original attachments. A message with its attachments must fit the console's message size setting, and files grow by about a third when encoded for sending, so the compose window refuses files that would push the message over the limit. Drafts are saved with their attachments, so a draft with large files uploads them again each time it is saved.

Conversation view groups a message with its replies, using the `Message-ID`, `In-Reply-To` and `References` headers, so your own replies from Sent appear in the Inbox conversation in date order. Older messages in a conversation are collapsed to one line and open with a click, while unread ones and the newest open on their own. Archive, delete, move and mark as read act on the whole conversation in the open folder. Trash and Junk never pull in messages from other folders. The grouping happens on your device from the encrypted summaries it already holds, so the server learns nothing new. Turn it off under Settings, Mail, Conversations to list every message on its own. Quoted text from earlier messages, such as an "On ... wrote:" line with the quote under it, is hidden behind a small button that shows it again, so long reply chains stay short. This works for quotes written by RabbitMail, Gmail, Proton Mail, Outlook, Thunderbird and plain text mail apps, and never hides answers written between quoted lines.

## Encryption model

RabbitMail wraps every random object key with a hybrid of X448 and ML-KEM-1024, so stored mail stays protected even against an attacker who copies it today and later gains a quantum computer. Message payloads use random AES-256-GCM object keys. The details are in the [security model](security.md).

The master password derives a wrapping key with Argon2id in the client. Changing the master password replaces the root key envelope and does not re-encrypt messages.

RabbitMail Server account authentication uses Bun's native Argon2id password hashing. The server authentication password and vault derivation are intentionally separate security operations.

See [security.md](security.md) for the trust model and current limitations.
