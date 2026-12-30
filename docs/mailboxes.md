# Mailboxes and mail apps

## Mailbox types

Every mailbox is either zero-access or standard. The type is chosen when the account is created.

A zero-access mailbox works as described in the [encryption model](#encryption-model). Only the user's devices hold the vault key, the server cannot read stored mail, and the mailbox opens with a separate master password.

A standard mailbox has no master password. The client creates the vault and gives its key to the server, which stores it encrypted with the server credential key. Stored mail is still encrypted, but the server can decrypt it. This is what allows server-side access for other mail apps. It protects against disclosure of storage or backups alone, not against a compromised server or its operator.

Each user can set a display name under Settings, Account in the RabbitMail client. It replaces the default RabbitMail mailbox label beside the account address and appears as the sender name on messages sent with the RabbitMail composer. The name is saved on the server and follows the user across devices.

## Several mailboxes in one app

The web client and the apps can stay signed in to several mailboxes at once, on the same RabbitMail server or on different ones. Each mailbox appears in the bar on the left with its count of unread messages in the Inbox, and the plus button below them adds another one. Selecting a mailbox opens it. Drag a mailbox up or down to change the order, or on a phone hold it briefly first and then drag. With the keyboard, Alt and the up or down arrow move the selected mailbox. The order is kept on each device. A zero-access mailbox asks for its master password or passkey each time it is opened, because its vault key is never stored on the device. The unread counts of the other mailboxes come from the server's folder index, so they also work for zero-access mailboxes that are still locked. In a browser, the counts of mailboxes on the same server as the open one change the moment mail arrives. Mailboxes on another server, and all of them in the desktop and Android apps, refresh every minute.

Every mailbox keeps its own session. In a browser each one has its own HttpOnly cookie, and the apps keep one token per mailbox in the system keychain or in Android Keystore. Signing out ends only the session of the open mailbox and opens the next one. A device keeps up to 20 mailboxes.

### All inboxes

With two or more mailboxes in the app, All inboxes appears above Inbox in the folder list. It shows the Inbox of every mailbox in one list, newest first, and each message carries the address of the mailbox it belongs to. The number next to it counts the unread mail of all of them. Mailboxes on RabbitMail servers and accounts on other mail servers appear together, and so does the Inbox of accounts connected to a RabbitMail mailbox. Shared mailboxes opened from your own are not part of it. The choice is remembered on the device, and selecting Inbox shows the open mailbox alone again.

Selecting a message of another mailbox opens that mailbox with the message, so replying, labels and every other action work as always, and the list stays where it was. The star works directly in the list. The search box filters the loaded messages of every mailbox by sender, subject and preview, while Search all mail still searches the open mailbox only. Load older messages fetches the next 200 of each mailbox that has more. The list never reaches further back than the oldest message loaded for such a mailbox, so mail does not appear out of order.

In a browser, new mail for another mailbox on the same server as the open one appears within a second. In the apps, accounts on other mail servers are watched the whole time. Every other mailbox is checked once a minute. Filter rules of an account on another mail server run while that account is open, so mail they would file can show in All inboxes until then. From an account connected to another mailbox, the list shows the Inbox mail among its 500 most recently stored messages.

A zero-access mailbox locks when another mailbox is opened, so its mail is missing from the list and a note says so. Settings, Privacy, Keep zero-access mailboxes unlocked for All inboxes changes that. After you unlock such a mailbox it then stays unlocked in memory, and opens without asking again, until the page or the app is closed or the mailbox is signed out. The setting is off by default.

## Mail servers without RabbitMail

The Android and desktop apps can also open a mail account on any IMAP and SMTP server, such as Gmail, Outlook, Fastmail, iCloud, Stalwart or Mailu, without a RabbitMail server. Choose Use another mail server on the sign-in screen, or the plus button in the mailbox bar, and enter the email address and password. Many providers want an app password here instead of the account password. The app fills in the server settings from a list of well-known providers, from the provider's own autoconfig file at `autoconfig.<domain>` or `<domain>/.well-known/autoconfig`, or by trying common names such as `imap.<domain>` and `smtp.<domain>`. Advanced settings show the servers, ports, security and user names to change them by hand. Proton Mail works through Proton Mail Bridge, which the app reaches at `127.0.0.1`.

Google and Microsoft accounts can sign in with Continue with Google or Continue with Microsoft when the build includes their client IDs, as described in [development.md](development.md). Outlook.com and Microsoft 365 accept only this sign-in. Other Gmail accounts can use an app password instead.

Connections always use TLS on its own port or STARTTLS, and the app checks the server certificate against the public certificate authorities. A server with a certificate it cannot check, such as a self-signed one on a home server, shows its SHA-256 fingerprint before the account is saved. Trusting it pins that exact certificate for that server only. The app tests the incoming and outgoing servers before it saves anything.

An account can use JMAP instead of IMAP and SMTP when the mail server offers it, as RabbitMail, Stalwart, Cyrus and Fastmail do. Open Servers on the sign-in screen, choose JMAP under Connect with, and enter the address of the server. Left empty, the app uses the domain of the email address. The app looks for the service at `/.well-known/jmap` on that address, always over HTTPS, and follows the server to wherever its JMAP service lives. It signs in with the user name and password, or with an API token entered as the password for providers that hand out tokens. One HTTPS connection then covers reading, searching, sorting and sending mail, so it works on networks that block the mail ports. New mail and changes made elsewhere arrive within a second while the app is open, and the Android background check covers JMAP accounts too. Everything else about the account works as it does over IMAP, including the encrypted cache on the device, labels, snooze, filter rules, OpenPGP and S/MIME. When the server also offers contacts or calendars over JMAP, Contacts and Calendar show those of the account with nothing more to set up, as described in [contacts.md](contacts.md) and [calendar.md](calendar.md).

The account works like a RabbitMail mailbox in most ways. Folders are matched to Inbox, Sent, Drafts, Archive, Junk and Trash by their special-use flags or by common names in several languages, and other folders are listed by name. A folder shows its newest 100 messages first, and Load older messages goes back further, up to 5,000. Read, flagged, moved and deleted messages change on the server right away. New mail arrives instantly where the server supports IMAP IDLE, and otherwise every two minutes. Searching all mail asks the server. The app writes the message itself, sends it through the SMTP server and keeps a copy in Sent, except at Gmail and Outlook, which keep their own copy. Drafts are saved to the server's Drafts folder. A signature is set under Settings, Mail, as for a RabbitMail mailbox. It is kept on that device, so each device has its own.

Mail is cached on the device so the account opens quickly and works offline. The cache is encrypted with AES-256-GCM under a key kept in the system keychain or Android Keystore, together with the password. Remove from this device, under Settings, Account, deletes the account, its password and its cache from that device and leaves the mail on the server.

OpenPGP works for these accounts as it does in Thunderbird. Settings, OpenPGP creates or imports a key for the address, backs it up and keeps the keys of other people. Encrypt in compose looks up recipient keys through the Web Key Directory of their domain or uses the ones added by hand, and encrypted mail is decrypted and its signature checked when it is opened. The keys stay on that device, encrypted with the rest of the account's cache, and a passphrase can be added on top. Sign in compose signs a message without encrypting it. Sent mail carries your public key in an Autocrypt header so other apps can reply encrypted and check your signature. Back up the private key before removing the account from the device, because it exists nowhere else, and import it on every device that should read the mail. S/MIME works the same way under Settings, S/MIME. The certificate and its private key stay on that device, so keep the certificate file.

Snooze and filter rules work for these accounts too, and the app does the work in place of a server. Snoozing moves the message to a folder named Snoozed on the mail server, which the app creates when it is missing, so other mail apps stop showing it as well. The time it is due is kept on that device. When the time comes the app moves the message back to the folder it came from and marks it unread. This happens while the app is open, or the next time it opens after that, on the device that snoozed it. Unsnooze brings a message back early from any device.

Filter rules and blocked senders are set under Settings, Mail, with the same editor as for a RabbitMail mailbox. The app runs them on new mail that reaches the Inbox while it is open, and when it opens again it catches up on the mail that arrived in the meantime, as far as the newest 100 messages. Mail that was already in the Inbox when the first rule is made is left alone. Rules are kept on that device, so each device has its own, and mail is sorted only by a device that is running. The To condition sees addresses only, without names. Rules the provider runs itself, such as Gmail filters or Sieve scripts, keep working on the server and are not shown in the app.

Features that need a RabbitMail server are not available for these accounts: zero-access encryption, private aliases, scheduled sending, reply reminders, password-protected messages, shared mailboxes and the sending API. One-click unsubscribe is sent from the device after a confirmation, so the sender sees its network address.

On Android, background checks look for new unread mail in the Inbox of every such account about every 15 minutes and show a notification, as long as RabbitMail is not open. They start when the first account is added, and Android asks whether RabbitMail may show notifications. Settings, Notifications can turn them off. Android decides the exact time of each check, so a notification can come a few minutes late. The desktop apps notify while they run, including from the system tray.

Settings, Account can also connect calendars and contacts over CalDAV and CardDAV, which then appear under Calendar and Contacts as described in [calendar.md](calendar.md) and [contacts.md](contacts.md).

## Shared mailboxes

A shared mailbox is an address like support@ or billing@ that several people read from their own mailbox. An administrator adds it on the Shared mailboxes page of the console, and a domain manager adds it under Settings, Domains and licenses. Members must have a standard mailbox on the same domain. Zero-access mailboxes cannot be members, because their mail opens only with one person's key, and a shared mailbox is always a standard mailbox for the same reason.

Nobody signs in to a shared mailbox. It has no password, no app passwords and no two-factor sign-in, and the console refuses to reset its password. Members find it in the bar on the left with a round badge, dashed until they first open it, and selecting it opens it beside their own mailbox, each in its own session. It also appears under Settings, Account with an Open button and a Notify me switch.

Everyone sees the same mailbox. Read status, stars, folders, snoozed messages and drafts are shared, so a message one member opened is read for everyone. Replies come from the shared address and copies go to its Sent folder. The mailbox can show who replied, so a reply from Ana goes out as "Ana from Example Support". This is off by default and is switched on per mailbox.

Each member has one of three levels of access.

| Access         | What the member can do                                                        |
| -------------- | ----------------------------------------------------------------------------- |
| Read and sort  | Read, flag, move, archive, snooze and move to Trash                           |
| Read and reply | Also send, reply, forward, keep drafts and delete for good                    |
| Manage         | Also filters, auto-reply, forwarding, the signature and the name on sent mail |

The reader shows who sent a message from the shared mailbox and who moved it to Trash. This activity is kept as long as the sign-in history, 30 days by default. New mail notifications go to every member with Notify me on. Removing a member, suspending their own mailbox or deleting it closes the shared mailbox on all of their devices at once. Signing out of their own mailbox closes it on that device, and changes of access apply to open sessions right away. Shared mailboxes are not offered over IMAP yet.

## Notifications

Settings under Notifications turns on notifications about new mail for the open mailbox on this device. The server sends a notice when mail arrives in the inbox, either over SMTP or from a connected account during its automatic check. Mail that filter rules file in another folder or mark as read, and mail that lands in Junk, does not notify.

In a browser the notice goes through the browser's push service (Web Push). Each notice is encrypted to the device as RFC 8291 describes and signed with the server's VAPID key, so the push service learns only that a message was sent and how large it was. The VAPID key pair is created on first use and kept in the database, encrypted with the credential key. A push subscription is tied to the session that created it. Signing out, or ending the session in any other way, stops its notifications, and subscriptions that the push service no longer knows are deleted.

The Android app receives the same notices through UnifiedPush, so it works without Google services. Install a UnifiedPush distributor such as ntfy, which can use ntfy.sh or your own ntfy server, and turn on notifications in RabbitMail. Android asks for permission to show notifications the first time. Tapping a notification opens the mailbox it belongs to.

On an iPhone or iPad, notifications need RabbitMail on the Home Screen, which works from iOS 16.4. Open RabbitMail in Safari, choose Share and then Add to Home Screen, open it from the new icon and turn on notifications there. A normal Safari tab cannot receive them. Apple requires every notice to be shown, so on these devices a notification also appears while RabbitMail is open.

The app icon shows how many unread messages wait in the inboxes of the mailboxes on the device. While RabbitMail is open the number comes from the mailboxes themselves. A notice that arrives while it is closed adds its new messages, so mail read on another device lowers the number the next time RabbitMail opens. The counts are kept only on the device. On Android a launcher shows the badge only while a RabbitMail notification is in the notification shade. Pixel phones show a dot and the number when you hold the icon, Samsung and some other launchers show the number itself. Each mailbox has one notification that lists the newest senders, and opening the mailbox in RabbitMail removes it. Browsers show the number on installed web apps where they support it, such as Home Screen apps on iPhone and installed apps in Chrome and Edge.

By default a notice only says that new mail arrived for which address. For a standard mailbox, Show sender and subject adds those to the notice on that device. A zero-access mailbox never includes them, because the server cannot read its mail. One device gets notifications from one RabbitMail server, because a browser and the Android app can only hold one server key at a time. Several mailboxes on the same server share one subscription.

The desktop apps cannot receive Web Push. While a desktop app runs, it shows a system notification when new inbox mail arrives and the window is not in focus, right away for the open mailbox and within a minute for the others. This can be turned off under Notifications. Closing the window keeps RabbitMail running in the system tray, so notifications continue until you choose Quit RabbitMail in the tray menu. Settings can turn this off and can start RabbitMail hidden in the tray when you sign in to the computer. Opening RabbitMail again while it runs in the tray brings back its window. On Linux the tray needs the AppIndicator library, and without it closing the window quits the app as before.

## Other mail apps

A standard mailbox can be used from other mail apps such as Thunderbird, Apple Mail, or a phone's mail app, over IMAP and SMTP or over JMAP. Zero-access mailboxes cannot, because the server is unable to read them.

Mail apps sign in with the mailbox address and an app password, never the account password. App passwords are created in the settings dialog of the RabbitMail client, shown once, and can be removed individually. The same dialog shows the server names and ports to enter in the mail app.

Set `RABBITMAIL_IMAP_ENABLED=true` to serve IMAP on port 993. The service accepts TLS connections only and has no unencrypted mode. It provides the Inbox, Drafts, Sent, Archive, Junk, and Trash folders, user-created folders, flags, server-side search, and push notification of new mail through IDLE.

Searching message text over IMAP makes the server decrypt every message it examines. A search by sender, recipient, subject, header, or body that names no dates is therefore limited to mail from the last 365 days by default, which the console's Settings can change. A search that includes its own date condition covers exactly those dates, and searches by flags, size, or date alone always cover the whole folder. Set the value to 0 to remove the limit.

Set `RABBITMAIL_JMAP_ENABLED=true` to serve JMAP, the newer protocol for mail apps from RFC 8620 and RFC 8621, with contacts from RFC 9610 and calendars from the JMAP calendars draft of the IETF. It needs no port of its own, because it runs over HTTPS at the address of the web client. A JMAP app finds it at `https://<server name>/.well-known/jmap` and signs in with the mailbox address and an app password. The server then tells the app which addresses to use for requests, uploads, downloads and the event stream. When `RABBITMAIL_PUBLIC_URL` is an HTTPS address these always start with it, also when the app asked under another host name or the request came through a proxy, so a password is never sent to an address without TLS. The Docker setup turns it on, and `JMAP_ENABLED=false` in its `.env` file turns it off. The settings dialog of the RabbitMail client shows the address under Connect other apps while it is on.

Over JMAP a mail app can list, create, rename and delete folders, read messages whole or in parts, follow conversations, set keywords, move and delete mail, search with highlighted snippets, upload and import messages, send mail, and read or set the vacation reply. Changes reach the app at once over an event stream. Sending needs `RABBITMAIL_SMTP_OUTBOUND_ENABLED=true` and follows the same rules as port 587, so the message is signed, queued and counted against the send allowance, and the sender must be the mailbox address or one of its aliases. A search in message text follows the same 365 day rule as IMAP. The server keeps 14 days of change history, and an app that was away for longer reads its folders again. Sending at a later time and push to a web address are not offered.

JMAP also serves the address book of the mailbox, the same one that the web client and CardDAV show. An app can list, search and sort contacts, add, change and delete them, and follow changes made anywhere else over the same event stream. Each contact is a JSContact card from RFC 9553 with every field the format knows, such as several names, postal addresses, birthdays, pictures and group members. A picture can be sent as an uploaded file and is read back as a download. A mailbox has one address book, which cannot be renamed, removed or joined by a second one. See [contacts.md](contacts.md) for how the three ways to reach the address book fit together.

JMAP serves the calendars of the mailbox too, the same ones that the web client and CalDAV show. An app can create, rename, colour and remove calendars, add, change, move and delete events, search them by time, text, calendar or guest, expand repeating events into their dates, change or cancel a single date, attach files, read an `.ics` file without saving it, and follow changes made anywhere else over the event stream. Each event is a JSCalendar object with guests, places, links, reminders and repeat rules. When the app asks for it, RabbitMail mails invitations, updates and cancellations to the guests and answers to the organizer, and it sends reminders as a notice to connected apps or as an email. Calendars connected from another provider stay outside JMAP, and sharing a calendar with another mailbox is not offered. See [calendar.md](calendar.md#jmap) for the details.

Set `RABBITMAIL_SMTP_SUBMISSION_ENABLED=true` to accept outgoing mail from mail apps on port 587. It requires STARTTLS before sign-in and needs `RABBITMAIL_SMTP_OUTBOUND_ENABLED=true`. Submitted mail is signed, queued, and counted against the send allowance exactly like mail sent from the RabbitMail client. The From header must be the signed-in mailbox address.

Set `RABBITMAIL_SMTP_SUBMISSION_TLS_PORT` to also accept mail apps on a port that starts TLS at once, as RFC 8314 recommends and as port 465 does. Some phones, printers and older apps only support this. It needs submission to be enabled, follows the same rules as port 587, and the PROXY protocol works on it too. The Docker setup listens on 2465 inside the container and publishes it as 465. When it is enabled, Thunderbird and Outlook setup offer it first, the Apple profile uses it, and the DNS guide adds a `_submissions._tcp` record.

All three services use the same certificate. RabbitMail gets it from Let's Encrypt when that is turned on under Mail apps in the console, and otherwise reads it from `RABBITMAIL_SMTP_TLS_CERT_PATH`. The same page sets the host name mail apps connect to, which is `RABBITMAIL_SMTP_HOSTNAME` unless you enter another one, and lets mail apps connect [through the edge servers](deployment.md#at-home-behind-edge-servers-and-cloudflare).

The RabbitMail web client, IMAP and JMAP share one folder and flag index for the hosted mailbox. A message moved, starred, marked read, or deleted in a mail app shows the same way in the web client, and the reverse. Mail synchronized from an external provider account is outside this index. In the web client its read and star state lasts only until the page is reloaded, and deleting it removes the RabbitMail copy without touching the provider.

A zero-access mailbox can be converted to a standard one by a client that has unlocked the vault. A standard mailbox can be converted to a zero-access one by setting a master password, but the server has already held the key, so this protects only against later disclosure of the stored key. The server API supports both conversions. The client does not offer them yet.

The client can register and sign in against RabbitMail Server. Account authentication uses an HttpOnly session cookie. Vault creation and unlocking run in the browser, and the master password is never included in an API request. Explore demo on the sign-in screen opens three sample mailboxes without a server: a personal one, a work one and a shared support mailbox. The demo runs the real app against a stand-in server inside the page, so mail, settings, calendar and contacts all work. Nothing leaves the page, and everything resets when the tab closes.

### Connected provider accounts

Authenticated users can add IMAP and SMTP accounts from the client and test both connections. Provider passwords are encrypted with AES-256-GCM before they are written to the database. Account ownership and the mail account ID are authenticated with each credential envelope, and API responses never include provider passwords.

The compose window can submit validated messages through a selected account. RabbitMail Server fixes the sender identity to that stored account, resolves the SMTP destination under the same private-network policy as connection tests, and disables file and URL content access in Nodemailer. The exact RFC 822 bytes accepted for SMTP delivery are encrypted to the user's vault and shown in Sent after the client refreshes its vault index. With Encrypt turned on, the client encrypts and signs the message with OpenPGP or S/MIME before it leaves the browser.

### OpenPGP

Under Settings, each user can create an OpenPGP key for any of their sending addresses, import a private key with its passphrase, download the public key and back up the private key with a new passphrase. A Curve25519 key works with every OpenPGP app. A post quantum key uses ML-KEM-1024 with X448 and ML-DSA-87 with Ed448, and only recent apps such as GnuPG 2.5 and Sequoia read it, so someone who writes to people with older apps also needs a Curve25519 key. Publish lets other mail apps find the key through Web Key Directory. Only one key is published for each address, and publishing another key for the same address replaces it.

A standard mailbox asks for a passphrase of at least 10 characters before the first key is created or imported. The private keys are sealed with it on the device, so the server stores them without being able to use them. RabbitMail asks for the passphrase once after each sign-in, when you open or write an encrypted message, and the desktop and Android apps can remember it on that device. Nobody can reset a forgotten passphrase. The keys can then only be deleted and restored from a backup. A zero-access mailbox already keeps its keys away from the server, so the passphrase is optional there. Change passphrase and Remove passphrase are under the same settings page.

Private keys do not have to be stored on the server at all. Under Where your private keys are kept, Keep them only on this device moves them into the browser or app you are using. If you already have keys, RabbitMail first downloads a backup file of all of them, protected with a passphrase you choose. From then on the server holds your public keys alone. Every other device shows the key as Not on this device and asks you to import the private key from your backup, both in Settings and on an encrypted message you open there. A key you create in this mode is marked Not backed up yet until you use Back up. Signing out asks whether the keys stay on that device, and clearing the site data of the browser removes them, so keep the backup. A passphrase is optional in this mode, also in a standard mailbox. Store them on the server moves the keys back, which needs a passphrase in a standard mailbox and the private key of every key in the list on that device.

Mail sent from RabbitMail with a published key also carries that key in an Autocrypt header, so Thunderbird, Delta Chat and other Autocrypt apps can reply encrypted without looking anything up. This covers the web and desktop clients, scheduled mail, the send API and automatic replies. The key table shows Sent with your mail next to such a key. Post quantum keys are too large for the 10 KiB limit of the header, so their table row says Too large to send with your mail and Web Key Directory stays the only way to find them. The header does not ask other apps to encrypt automatically. Mail that other apps send through SMTP submission is left as the app wrote it, because only that app knows which key it holds.

In compose, Encrypt looks up a key for every recipient. Keys of RabbitMail users who published one are found on the server, and keys of other people are found through the Web Key Directory of their domain. Keys that are found are kept under Contact keys, where keys can also be added by hand. A message is sent only when every recipient has a key. While Encrypt is on, the draft is saved encrypted to your own key, so the Drafts folder never holds a readable copy. The reader decrypts OpenPGP mail, checks its signature and shows the result above the subject. Replies to an encrypted message are encrypted by default.

Sign in compose signs a message with your key and leaves it readable, for people whose key you do not have. Their mail app needs your public key to check the signature. A published key travels with the message in the Autocrypt header and can be found through Web Key Directory, and you can also send the public key yourself. Apps without OpenPGP show the text and a small attachment named `signature.asc`. The button appears when the sending address has a key of its own, and when the keys are locked it asks for the passphrase first. If the address has both a Curve25519 key and a post quantum key, the Curve25519 key signs, because more apps can check it. Sign every message I send without encryption from an address that has a key or certificate, under Settings, OpenPGP, turns signing on for all such mail on that device.

### S/MIME

S/MIME signs and encrypts mail with a certificate from a certificate authority. Outlook, Apple Mail and many companies use it. Under Settings, S/MIME, import the file you received from the authority, usually a `.p12` or `.pfx` file with a password. The table shows the address, the issuer, the dates and whether the certificate can sign and encrypt. Back up downloads the certificate and its private key again as a `.p12` file with a new password. Certificate downloads the public certificate alone, which you can give to other people. RabbitMail does not create certificates, because a certificate only helps when an authority that other mail apps trust issued it.

The private key of a certificate is kept in the same place as your OpenPGP private keys and follows the same rules. A standard mailbox seals it with the key passphrase, which is chosen under Settings, OpenPGP. A zero-access mailbox keeps it in the vault. With Keep them only on this device it never reaches the server, and you import the file on every device you use.

Sign in the compose window signs one message with your certificate. The recipient needs nothing but a mail app that knows S/MIME, and other apps still show the text. The button appears when the sending address has a valid certificate. Sign every message I send without encryption from an address that has a key or certificate, under Settings, S/MIME, turns it on for all such mail on that device. A signed message carries your certificate, so the recipient can answer encrypted. When the address also has an OpenPGP key, the button says which of the two signs and another click switches to the other. OpenPGP comes first unless you choose S/MIME next to the setting.

Encrypt works with both standards. RabbitMail uses OpenPGP when you have a key and every recipient has one. Otherwise it uses S/MIME when you have a certificate and it holds a certificate for every recipient. The line under the editor says which one is used or who is missing. An S/MIME message is signed and then encrypted for every recipient and for yourself. Its subject stays readable on the way, as in other S/MIME apps, because Outlook and Apple Mail would show an empty subject otherwise. A draft written with Encrypt on is saved with its subject hidden.

Certificates of other people are collected from signed mail. When you open a signed message whose signature is good and whose certificate is trusted, RabbitMail keeps the certificate under Certificates of other people. Asking someone for a signed message is therefore all it takes to write to them encrypted. A certificate file in PEM, DER or `.p7b` form can also be added by hand.

A certificate is trusted when a certificate authority on Mozilla's list for email issued it, which is the list Thunderbird uses, and its dates, its purpose and every certificate up to the authority are in order. A certificate from a private or company authority shows as Signature not trusted. Trust this certificate, in the security details of the message, accepts that one certificate after you compared its fingerprint with the owner. Stop trusting takes it back. RabbitMail does not check whether a certificate was revoked, so remove a certificate when its owner tells you it is no longer safe.

The reader shows S/MIME signed, S/MIME encrypted or Encrypted & signed above the message, and the security details list the certificate, its issuer and the algorithms. Mail that was encrypted with an older cipher that cannot detect changes, such as AES-CBC or Triple DES, is opened, but remote content stays blocked in it unless a verified signature shows that nobody changed it.

### Moving mail from another server

Settings has an Import mail section that copies a whole mailbox from any IMAP server, such as an old Mailu, Dovecot or provider account, into the hosted RabbitMail mailbox. It copies every folder and all history, keeps the read, flagged, answered and draft marks, keywords and the original received dates, and maps Sent, Drafts, Archive, Junk and Trash to the RabbitMail folders by their special-use flags or common names in several languages. Other folders keep their names and nesting. Junk and Trash are skipped unless the user asks for them. Messages larger than the message size setting and messages already marked deleted on the old server are skipped.

The import runs on the server, so the browser can be closed. It remembers the last UID of every folder and a SHA-256 digest of every copied message, so running it again copies only new mail, never copies a message twice even when it sits in two folders, and does not bring back mail deleted in RabbitMail. Each run also carries over read and flag changes made on the old server since the last run, but never deletes anything on either side. With Keep copying new mail turned on, the server repeats the import every 10 minutes, which lets mail keep arriving at the old server until DNS points to RabbitMail. The old server is only read and never changed.

Imported mail does not receive a new SPF, DKIM or DMARC result from RabbitMail. The client therefore does not offer automatic loading of external images from those messages, but Load once remains available for external images. Images embedded in the message display locally.

Each message is encrypted to the user's public vault key as it arrives, the same way as delivered mail, so this works for zero-access mailboxes as well. The password for the old server is encrypted with AES-256-GCM under the server credential key and bound to the account, and it is deleted when the user forgets the server. The import counts against the storage limit and stops with a message when the mailbox is full.

### Exporting mail

Settings under Import and apps has Export mailbox. It saves every message as a file that Thunderbird, Apple Mail and most other mail apps can import. The default is a ZIP file with a folder for the mailbox and for each connected account, holding one mbox file for each mail folder. The other choice is a single mbox file with all folders together. Mail from connected accounts can be left out, and mail kept from removed accounts is saved under Removed accounts. Messages are decrypted on the device doing the export, so the export works the same for zero-access mailboxes, and the server never sees them unencrypted. Messages encrypted with OpenPGP stay encrypted in the file. In Chrome and Edge the file is written to disk while the export runs. Other browsers and the apps collect it in memory and save it at the end, so a very large mailbox is best exported from Chrome or Edge. Stop ends the export without saving a file. A message that cannot be opened is left out and counted in the result.

### Synchronizing connected accounts

The server checks every connected account for new INBOX mail on its own, every 10 minutes by default, even when no app is open. Settings under Import and apps sets how often for each account: every 5, 10 or 30 minutes, every hour, or only when you ask. Each check reads batches until the inbox is caught up, up to 10 batches, and the time and any error of the last check are shown next to the account. A failed check is tried again at the next interval. Accounts of suspended users are skipped. The refresh button next to an account still synchronizes it right away. RabbitMail opens the inbox read-only, downloads a bounded batch, encrypts each raw RFC 822 message and its IMAP metadata to the user's public vault key, then writes only the encrypted object to filesystem, NFS, or S3 storage. UIDVALIDITY and UID cursors make later synchronization incremental. Repeated batches are idempotent.

Edit next to a connected account changes its label, address, display name, servers and passwords. A password field left empty keeps the saved password, but a new IMAP or SMTP host needs its password again, so a saved password is never sent to a different server. The server tests both connections with the new settings and saves them only when both work, and a successful save clears the last sync error. Remove deletes the account and its encrypted passwords. Mail already copied into the vault stays. With more than one account, the sidebar lists All accounts above them. Clicking an account shows only its mail in every folder, with matching counts and search, and makes it the default sender for new messages. Clicking it again, or All accounts, shows everything together. The choice is remembered on the device for each mailbox. Only the inbox of a connected account is copied, so its other folders hold just the mail you send through it from RabbitMail or move there yourself. Gmail, Outlook and other providers with two-step verification refuse the normal account password over IMAP and SMTP and need an app password created in the provider's security settings.

Synchronization works both ways for the inbox. Marking a message from a connected account as read or unread, starring it, moving it to Inbox, Archive, Junk or Trash, and deleting it are written back to the provider over IMAP a few seconds later and before every check. The server finds the provider's Archive, Junk and Trash folders by their special-use flags, falling back to All Mail for Archive. Deleting a message moves it to the provider's Trash, and deleting it again from Trash removes it there for good. Each check also reads the read and starred marks of the inbox messages already copied, so a change made in another mail app shows up in RabbitMail. A message that left the provider's inbox in another app moves to Archive in RabbitMail and keeps its copy. A change made in RabbitMail that is not yet written back wins over the provider until it is, and a change the provider refuses is tried again at the next check. Mail from a connected account can only be moved between those four folders. The server keeps the folder, the read and starred marks and the provider location of each such message in plain form, the same metadata a mail provider holds, while the message itself stays encrypted.

### Reading and searching mail

After the vault is unlocked, the client lists the messages, newest first and 200 at a time, and shows them from small encrypted summaries that hold the sender, recipients, subject, date, a preview line and the attachment list. The server writes a summary next to every message it stores, encrypted to the same vault key as the message, and returns up to 100 of them in one request. The full message is downloaded and decrypted only when it is opened. Summaries are kept in the browser's IndexedDB, encrypted with a key derived from the vault, so a reload shows the mailbox without downloading anything but the list. Mail stored by an older RabbitMail has no summary yet. The client downloads such a message once, creates the summary and uploads it, so this happens only the first time. Signing out deletes the cached summaries. While the vault is unlocked, the client keeps one connection open to `/api/v1/events`, and the server announces new inbox mail on it the moment it is stored, so the list updates within a second. In a browser the same connection also announces mail for the other mailboxes that are signed in on that server, each named by its session cookie, so their unread counts and notifications do not wait for the next check. When the list cannot be redrawn at that moment, because a message is being written, a dialog is open or a field has focus, the update is shown as soon as that ends. The connection is checked against every session it covers every 15 seconds. It closes when the session of the open mailbox ends and stops announcing another mailbox when that one's session ends, and an account can hold at most 10 of them. The Android app closes it while in the background and relies on push notifications there. The client also checks for new mail every minute and whenever the tab becomes visible again.

Folders show mail from every date, and Load older messages at the end of the list fetches the next 200. The calendar button next to the search box limits the list to a date range with From and To fields. While a range is set, the list heading shows it as a chip, and clicking the chip shows mail from every date again. The search box searches the sender, subject and preview of what is loaded as you type. Pressing Enter or Search all mail searches the whole mailbox in every folder and every date. For a standard mailbox the server decrypts each message and searches its subject, addresses, text and attachment names, newest first, about 2,000 messages or five seconds at a time, and Search older mail continues where it stopped. Words are all required and can be limited with `from:`, `to:` and `subject:`, and quotes search for a phrase. Accents and case are ignored.

A zero-access mailbox cannot be searched on the server, so the client loads the summaries of every date instead and searches their sender, subject and preview. Folder counts cover the same range. The list shows 100 messages at a time and adds more while scrolling. The server filters by message date before anything is listed, and the client lists at most 25,000 messages in one range. The 40 most recently opened messages stay in memory and are not downloaded again.

HTML mail is displayed inside a sandboxed frame that cannot run scripts or submit forms. Images embedded in the message with Content-ID display locally without contacting the sender. Images and other content from the internet stay blocked, because loading them tells the sender when and from where a message was opened. The reader can load external images once, or always for a sender whose message passed DMARC. Trusted senders are kept on the device and can be removed in Settings under Privacy. Tracking pixels, hidden images and link pings are removed even when content is loaded, and requests carry no referrer. Attachments are listed and can be downloaded, which decrypts the message again on demand.

### Offline copy

The apps keep an encrypted copy of a RabbitMail mailbox on the device, so the mailbox opens and its mail can be read when RabbitMail Server cannot be reached. The web client can do the same in a browser. There it is off until you turn it on under Settings, Account, Mail on this browser, and it then also keeps the client itself, so the page loads without the server. Turn it on only in a browser that nobody else uses.

The copy holds the message lists of Inbox, Snoozed, Sent, Drafts, Archive, your own folders and Starred, the full text and attachments of the newest 1,000 messages in them and of every message you open, and your labels, contacts, filter rules and signature. The same setting changes that number to 200 or 5,000, or keeps only the messages you open. A message larger than 25 MiB is kept once you open it, and Junk and Trash are kept once you open them. The copy is limited to 2 GiB and drops what was unused for the longest time first when it is full. What you change while the server can be reached is in the copy a few seconds later, and the folders are checked again every 10 minutes.

While the server cannot be reached, the status below the folder list shows Offline. The app checks every 15 seconds and catches up by itself when the server is back. The search box covers the kept messages only. A zero-access mailbox still asks for the master password or passkey before it opens.

What you change in that time is kept on the device and reaches the server when it is back, in the order you made it. This covers marking as read or unread, starring, labels, moving, archiving and moving to Trash, saving a draft and sending a message from the mailbox's own addresses. A message sent offline shows Message waits for the server and is sent once, even when the connection drops in the middle of sending. The status below the folder list shows what is waiting. If the server refuses a waiting message, the status shows Not sent and the message stays there with its reason until you choose Edit or Remove. Deleting for good, emptying Trash, snoozing, follow-up reminders, creating or changing labels, scheduled and password-protected messages and sending from a connected account at another provider need the server. Up to 2,000 changes can wait.

Signing out or turning the setting off deletes the copy from that device together with anything that still waits, and the app asks first when something does. A shared mailbox opened from your own has no copy.

### Message actions and composition

The reader can archive, delete, star, mark unread, and move messages to and from Junk. A star is the IMAP `\Flagged` mark, so stars set in other mail apps show up too, and the Starred view in the sidebar lists starred mail from every folder except Trash and Junk, newest first, with the number of starred messages next to it. Deleting moves a message to Trash, and deleting from Trash removes it permanently after asking. Pressing Delete while reading a message also moves it to Trash. Trash has no automatic expiration. The Empty Trash button permanently deletes every message in the hosted RabbitMail mailbox's Trash, including messages outside a date range that is set. Reply, reply all, and forward open the compose window with the recipients, subject, quoted message, and threading headers filled in. The compose window supports Cc and Bcc, bold, italic, underline, strikethrough, lists, quotes and links. Messages are sent as HTML with a plain text version generated from the same content. Pasted content keeps only that basic formatting, and images, scripts, styles and unsafe links are removed. A signature set in the settings dialog is added below new messages, replies and forwards.

Mailing lists and newsletters that send a List-Unsubscribe header get an Unsubscribe button next to the sender's address. When the sender also supports one-click unsubscribe (RFC 8058), RabbitMail's server sends the request after you confirm, so the sender never sees your device's IP address, and the button changes to Unsubscribed. The server only posts to a public https address on the standard port, connects to the exact address it checked, does not follow redirects, gives up after 10 seconds, and allows 60 requests an hour for each user. A sender that only takes email gets a prefilled message to its unsubscribe address, which you send yourself. A sender that only has a web page gets that page opened in the browser after you confirm.

While typing in the To, Cc and Bcc fields of a new message, the client suggests people you have received mail from or written to, ranked by how often and how recently. The suggestions are built on the device from the messages already loaded, so they never leave it. The browser's own autofill is turned off for these fields and the subject.

The More actions menu of an open message has View details and headers and Download original (.eml). The details window shows a summary with warnings when replies or bounces go to another domain, the Authentication-Results, DKIM signatures, spam filter headers and the MIME structure. It also shows the route of the message built from its Received headers, with the delay between hops, every header with a filter, and the full source with find and copy. The original is decrypted on the device for this and is never sent anywhere.

After Send, the compose window waits 10 seconds before the message leaves, with Undo and Send now buttons. Settings under Mail change the wait from 5 to 60 seconds or turn it off for the device.

Messages from the RabbitMail mailbox can be scheduled with Schedule next to Send, using a suggested time or any date and time up to a year ahead. The server keeps the message and sends it at that time even when no device is open. Scheduled in the sidebar lists the waiting messages, where the time can be changed, a message can be sent right away, cancelled, or turned back into a draft with Edit. A message that could not be sent at its time, for example because the send limit was reached, stays there marked as failed. The console sets how many messages each mailbox can keep scheduled. Scheduling is available for the RabbitMail mailbox and its addresses, not for connected provider accounts.

### Snooze and reply reminders

The clock button of an open message snoozes it, or its whole conversation, until a suggested time or any date and time up to a year ahead. The server moves it to the Snoozed folder, so other mail apps also stop showing it, and at that time moves it back to the folder it came from, marks it unread, gives it the time it came back as its date so it sits at the top, and sends a notification. Snoozed lists the waiting messages with their time, and Unsnooze brings one back early. A message moved out of Snoozed by hand stays where it was put. Messages in Drafts, Junk and Trash cannot be snoozed.

Remind me in the compose window, or Remind me if nobody replies in the More actions menu of a sent message, sets a reply reminder. If nobody replies by then, the sent message comes back to the top of the Inbox marked No reply yet, with a notification and Remind me again and Done buttons. A reply from anyone in the conversation cancels the reminder, recognised by its In-Reply-To and References headers. Automatic replies, delivery reports, mail in Junk and copies you send yourself do not count. Replying in the conversation after the reminder came back marks it done. Reminders cannot be combined with Schedule or Protect.

Each mailbox can have up to 1000 snoozed messages and 1000 reminders. Both work for the RabbitMail mailbox, in standard and zero-access mode, and not for connected provider accounts. Accounts opened directly on another mail server in the apps can snooze as described under [Mail servers without RabbitMail](#mail-servers-without-rabbitmail).

### Labels

A message lives in one folder but can carry several labels, such as Receipts and Lisbon on the same booking. The tag button of an open message lists the labels with a check next to the ones it has, and can create a new label and apply it at once. For a conversation the labels go on every message of it in the open folder. Labels show as colored chips in the message list and under the subject, where the small cross takes one off. Each label appears under Labels in the sidebar with its unread count, and opening it lists every labelled message from all folders except Junk and Trash. Settings under Mail renames labels, changes their color and deletes them, and deleting a label takes it off every message without moving any. Filter rules can add labels to new mail.

Labels are stored as IMAP keywords, the same marks Thunderbird uses for its tags, so a label set in RabbitMail shows up as a tag in Thunderbird and the other way round. A new label's keyword is its name in lowercase with spaces turned into underscores, and names with letters such as č or ž are written in modified UTF-7 like Thunderbird does, so Služba becomes `slu&AX4-ba`. Renaming a label or changing its color keeps the keyword, so messages keep it. Thunderbird's five built-in tags show as Important, Work, Personal, To do and Later, and a keyword that another app set without a saved label is listed under its own name until it is renamed or given a color. Keywords that mail apps use for their own state, such as `$Forwarded`, `$MDNSent` or `Junk`, are not labels.

Each mailbox can have up to 100 saved labels with names of up to 40 characters. A shared mailbox member can apply labels with any role, and only the manage role creates, renames or deletes them. Labels work for the RabbitMail mailbox in standard and zero-access mode and for accounts opened directly on a mail server, where the names and colors are kept on the device and the keywords on the server. Connected provider accounts do not have labels.

### Private aliases

Settings, Aliases creates random addresses on the mailbox's own domain, such as `k7x2m9qpwa@example.com`, one for each website or newsletter. An optional start makes the address easier to recognize, so `shop` gives `shop.n6g857@example.com`. The start is part of the address, so the website sees it. Mail to an alias arrives in the Inbox, and replies and new messages can be sent from it like from any other alias.

Each alias can carry a note such as the name of the website. The client encrypts the note with the mailbox's vault key before saving it, so only the mailbox owner can read it, also for standard mailboxes. The list shows how many messages each alias received and when the last one arrived.

Switching an alias off refuses its mail during the SMTP session, so the sender gets a rejection and the mailbox no bounce. Edge servers refuse it too, a catch-all never takes it over, and it disappears from the From list until it is switched on again. The list counts the refused attempts, which shows whether a leaked address is still being used. Deleting an alias refuses its mail for good, and the address is never handed out again, not to the same person, another mailbox or an administrator, so nobody can receive mail meant for it later. Deleting the mailbox retires all its private aliases in the same way.

A mailbox can have 100 aliases in total, counting the ones an administrator added, and a person can create 20 an hour. Aliases an administrator added appear in the same list but can only be changed in the console.

Programs can create and manage private aliases with an API key, see [Alias API](#alias-api).

### Password-protected messages

Protect in the compose window sends a message to people who use neither RabbitMail nor OpenPGP. Choose a password, an optional hint and how long the message can be opened, from one day to 90 days. Instead of the message, recipients get a short email with a link to a page on your server. The page asks for the password, shows the message and its attachments, and lets them reply. Replies arrive in your Inbox from the recipient's address, in the same conversation as the notification in Sent. Tell them the password another way, for example in person or by phone, never in the same email.

Every recipient gets a separate link, and a message can go to at most 10 people. Settings, Mail lists the active messages and shows who opened them, and Withdraw deletes a message at once. A link stops working after ten wrong passwords, and each link can send ten replies. A message with its attachments can be up to 25 MB, and a mailbox can keep 100 of them with 100 MB in total. Expired messages are deleted automatically.

Protect is offered for the RabbitMail mailbox when the server delivers mail itself and serves the web client. It cannot be combined with OpenPGP encryption or Schedule. The links use the address in `RABBITMAIL_PUBLIC_URL`, which defaults to the mail hostname.

### Sender icons and appearance

Senders are shown with their brand logo when their domain publishes one through BIMI, and otherwise with their Gravatar picture. The RabbitMail server looks icons up, checks them and caches them for a day, so logo hosts and Gravatar never see the reader's address or when a message was opened. A logo gets a blue check mark when a trusted authority certified it with a mark certificate, the domain enforces DMARC and the message passed DMARC. Logos without a valid certificate are shown with an orange warning, because anyone can publish them. Messages rated dangerous never show an icon. Settings under Privacy turn brand logos, unverified logos and Gravatar on or off for the device, and the administrator can turn the lookups off for the whole server under Settings in the console.

The web client and the administration console have a light and a dark theme. Settings offers System, Light and Dark, and System follows the device. The choice is kept in the browser. In the dark theme, HTML messages are shown on a white card because most of them are designed for a white background.

### Drafts and attachments

The compose window saves a draft to the Drafts folder a few seconds after each change and when it is closed. Every closed message is its own draft, and New message always starts empty. Mail apps see the same Drafts folder over IMAP. Opening a draft from the folder continues it, and sending or discarding it removes it. Leaving the page with unsaved changes asks for confirmation. Files are attached with the paperclip button or by dropping them on the compose window, and forwarding carries the original attachments. A message with its attachments must fit the console's message size setting, and files grow by about a third when encoded for sending, so the compose window refuses files that would push the message over the limit. Drafts are saved with their attachments, so a draft with large files uploads them again each time it is saved.

Conversation view groups a message with its replies, using the `Message-ID`, `In-Reply-To` and `References` headers, so your own replies from Sent appear in the Inbox conversation in date order. Older messages in a conversation are collapsed to one line and open with a click, while unread ones and the newest open on their own. Archive, delete, move and mark as read act on the whole conversation in the open folder. Trash and Junk never pull in messages from other folders. The grouping happens on your device from the encrypted summaries it already holds, so the server learns nothing new. Turn it off under Settings, Mail, Conversations to list every message on its own. Quoted text from earlier messages, such as an "On ... wrote:" line with the quote under it, is hidden behind a small button that shows it again, so long reply chains stay short. This works for quotes written by RabbitMail, Gmail, Proton Mail, Outlook, Thunderbird and plain text mail apps, and never hides answers written between quoted lines.

## Sending API

Programs can send mail from a hosted mailbox with one HTTPS request instead of speaking SMTP. Create an API key under Settings, Import and apps, API keys. The key is shown once. It starts with `rmk_` and works for standard and zero-access mailboxes.

Each key has its own permissions, chosen when it is made:

| Permission             | Scope        | Lets the key use                                                         |
| ---------------------- | ------------ | ------------------------------------------------------------------------ |
| Send mail              | `send`       | This sending API and the [Resend compatible API](#resend-compatible-api) |
| Manage private aliases | `aliases`    | The [alias API](#alias-api)                                              |
| Read mail              | `mail:read`  | Reading the [mail API](#mail-api), standard mailboxes only               |
| File and delete mail   | `mail:write` | Marking, moving, labelling and deleting with the mail API                |
| Manage webhooks        | `webhooks`   | Adding, testing and removing [webhooks](#webhooks)                       |

Keys made before version 0.11.1 can only send. A key used for something it may not do gets `403`.

A key expires after 7, 30, 90 or 365 days, or never. 90 days is preselected. A key can also be limited to up to 20 IP addresses or networks, such as `203.0.113.7` or `2001:db8::/32`, and then works from nowhere else. Behind a reverse proxy, the administrator sets `RABBITMAIL_TRUSTED_PROXIES` so RabbitMail sees the real address. An expired key gets `401` with `This API key has expired`, and a key used from another address gets `403`. Keys made before these limits existed never expire and work from anywhere. The settings list what each key can do, when it expires, and when and from which address it was last used.

Every server describes these APIs at `/api/v1/docs`, a reference page that lists every request with its fields, answers and webhook events, and in an OpenAPI 3.1 document at `/api/v1/openapi.json` that tools like Postman, Bruno or openapi-generator can import. The API reference button in the API key settings opens the page.

```sh
curl https://mail.example.com/api/v1/emails \
  -H "Authorization: Bearer rmk_..." \
  -H "Content-Type: application/json" \
  -d '{
    "from": "Billing <billing@example.com>",
    "to": "customer@example.org",
    "subject": "Your invoice",
    "html": "<p>Thanks for your order</p>",
    "scheduledAt": "2027-01-15T09:30:00Z"
  }'
```

`POST /api/v1/emails` accepts these fields:

| Field         | Meaning                                                                                                                                                                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`        | `address` or `Name <address>`. The address must be the mailbox or one of its aliases. Without it the mailbox address is used.                                                                                                                                                            |
| `to`          | Required. One address or a list.                                                                                                                                                                                                                                                         |
| `cc`, `bcc`   | One address or a list.                                                                                                                                                                                                                                                                   |
| `replyTo`     | One address or a list of up to 10.                                                                                                                                                                                                                                                       |
| `subject`     | Required.                                                                                                                                                                                                                                                                                |
| `text`        | Plain text body. When only `html` is given, the text is made from it.                                                                                                                                                                                                                    |
| `html`        | HTML body. Give `text`, `html` or both.                                                                                                                                                                                                                                                  |
| `headers`     | Up to 20 extra headers. Names must start with `X-` or be `List-Unsubscribe`, `List-Unsubscribe-Post`, `List-Id`, `List-Help`, `Feedback-ID`, `CFBL-Address`, `CFBL-Feedback-ID`, `Auto-Submitted` or `Precedence`. `List-Help` takes `mailto:` and `https:` addresses in angle brackets. |
| `attachments` | A list of `{ "filename", "content", "contentType", "contentId" }`. `content` is Base64. Without `contentType` it is guessed from the file name. With `contentId` the file is an inline image that the HTML shows with `<img src="cid:...">`.                                             |
| `inReplyTo`   | The Message-ID of the message this answers, with or without angle brackets. Mail apps then show the reply in the same conversation.                                                                                                                                                      |
| `references`  | The Message-IDs of the conversation, oldest first, as a list or separated by spaces. Without it `inReplyTo` is used.                                                                                                                                                                     |
| `scheduledAt` | An ISO 8601 time with a time zone, up to 366 days ahead. The message is stored encrypted and sent at that time.                                                                                                                                                                          |

A message sent right away returns `202` with `{ "id", "messageId", "status": "queued", "accepted", "rejected" }`. `messageId` is the `Message-ID` header of the message. A scheduled message returns `201` with `{ "id", "status": "scheduled", "scheduledAt" }`. Errors return a status code and `{ "error" }`. Unknown fields are refused so a typo does not go unnoticed.

`GET /api/v1/emails/{id}` shows where a message is. While it waits for its time, the answer has `status: "scheduled"`, the recipients and the subject. `PATCH /api/v1/emails/{id}` with `{ "scheduledAt" }` moves it and `DELETE /api/v1/emails/{id}` cancels it. Scheduled messages sent through the API also appear in the web client.

Once a message is sent, scheduled or not, the same id shows its delivery for 30 days:

```json
{
	"id": "7c0e8c8e-3f5a-4a39-9f0e-2b1d1c0a9e11",
	"status": "partially_delivered",
	"messageId": "<5b1f...@example.com>",
	"createdAt": "2027-01-15T09:30:00.000Z",
	"recipients": [
		{ "email": "customer@example.org", "status": "delivered", "attempts": 1, "detail": "250 2.0.0 OK", "updatedAt": "2027-01-15T09:30:04.000Z" },
		{ "email": "old@example.net", "status": "bounced", "attempts": 1, "detail": "550 5.1.1 No such user", "updatedAt": "2027-01-15T09:30:05.000Z" }
	]
}
```

A recipient is `queued` until the first attempt, `deferred` while the receiving server asks RabbitMail to try again later, then `delivered` or `bounced`. A deferred message is retried for up to three days. A recipient that was `delivered` turns `bounced` when the receiving server returns the message later, and `complained` when the recipient reports it as unwanted. A recipient on the [suppression list](#suppression-list) is `suppressed` and nothing is sent to it. The message status is `queued` or `deferred` while any recipient still is, then `delivered`, `bounced` or `partially_delivered`. A sent message can no longer be moved or cancelled, so `PATCH` and `DELETE` return `409`.

The DKIM signature covers the `List-` headers, `Feedback-ID`, `CFBL-Address`, `CFBL-Feedback-ID` and `X-CSA-Complaints` when a message has them, as mail providers and the Certified Senders Alliance ask.

### Suppression list

Mail to addresses that do not exist makes receiving servers distrust everything a mailbox sends. Each mailbox therefore has a suppression list, and the sending API sends nothing to an address on it. An address is added when:

- the receiving server answers that the mailbox does not exist, right away or in a bounce report that arrives later
- the domain of the address does not exist or accepts no mail
- the recipient reports a message as unwanted and their mail provider passes that on

A full mailbox, a refusal for policy reasons, a delivery that ran out of time and a message an administrator removed from the queue never add an address.

A later message through the API leaves a suppressed recipient out and still goes to the others. The address is named in `rejected`, shows as `suppressed` under `GET /api/v1/emails/{id}` and sends an `email.suppressed` event. When every recipient is suppressed, the request returns `422` and nothing is sent. Mail written in the web client or sent by a mail app is never held back.

The owner sees and changes the list in the web client and the apps, under Settings, Import and apps, below the webhooks. The same place shows how many recipients of the last seven days had no mailbox or reported the mail, next to the limits that follow below.

| Request                               | Does                                                                                                             |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/suppressions`            | Lists the addresses, newest first, with `reason`, `detail` and `createdAt`. Takes `search`, `limit` and `offset` |
| `POST /api/v1/suppressions`           | Adds `{ "email" }`, for people who unsubscribed somewhere else                                                   |
| `DELETE /api/v1/suppressions/{email}` | Removes an address, so mail goes to it again                                                                     |
| `GET /api/v1/reputation`              | Shows what happened to the mail of the last seven days                                                           |

`reason` is `bounce`, `complaint` or `manual`. All four requests need a key that can send mail.

```json
{
	"days": 7,
	"sent": 12480,
	"delivered": 12391,
	"bounced": 89,
	"hardBounced": 61,
	"complained": 9,
	"suppressed": 240,
	"hardBounceRate": 0.00489,
	"complaintRate": 0.00073,
	"hardBounceRateLimit": 0.01,
	"complaintRateLimit": 0.003
}
```

`hardBounced` counts the bounces that added an address to the list. Many mail providers start to distrust a sender above a hard bounce rate of `0.01` or a complaint rate of `0.003`, which are the limits the Certified Senders Alliance uses too. The answer repeats them as `hardBounceRateLimit` and `complaintRateLimit`.

To learn about complaints, every message sent through the API carries a `CFBL-Address` header (RFC 9477) that names the sending address. Mail providers that take part send their complaint reports there. RabbitMail reads those reports and bounce reports when they arrive in the mailbox, and leaves them in the inbox. A `CFBL-Address` header of your own sends the reports elsewhere, and RabbitMail then learns nothing from them. Large providers such as Gmail and Outlook.com report complaints only in their own dashboards.

### Resend compatible API

Apps and libraries written for Resend can send through RabbitMail without code changes. Give them a RabbitMail API key in place of the Resend key and point them at `https://mail.example.com/api/resend` in place of `https://api.resend.com`. The official Resend libraries read the address from the `RESEND_BASE_URL` environment variable or a `baseUrl` option:

```js
import { Resend } from "resend";

const resend = new Resend("rmk_...", { baseUrl: "https://mail.example.com/api/resend" });
await resend.emails.send({ from: "Acme <info@example.com>", to: "customer@example.org", subject: "Welcome", html: "<p>Hello</p>" });
```

| Endpoint                              | Does                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------- |
| `POST /api/resend/emails`             | Sends or schedules a message and returns `{ "id" }`                     |
| `POST /api/resend/emails/batch`       | Sends a list of up to 100 messages and returns `{ "data": [{ "id" }] }` |
| `GET /api/resend/emails/{id}`         | Shows a message with `last_event`, as Resend does                       |
| `PATCH /api/resend/emails/{id}`       | Moves a scheduled message with `{ "scheduled_at" }`                     |
| `POST /api/resend/emails/{id}/cancel` | Cancels a scheduled message                                             |

The fields are the ones Resend uses: `from`, `to`, `cc`, `bcc`, `reply_to`, `subject`, `html`, `text`, `headers`, `attachments` with `content`, `filename`, `content_type` and `content_id`, `tags` and `scheduled_at`. `scheduled_at` takes an ISO 8601 time or a phrase such as `in 10 minutes`, `in an hour` or `in 2 days`. Errors come back as `{ "statusCode", "name", "message" }` with Resend's error names, the `Idempotency-Key` header works as it does on Resend, and the `x-batch-validation: permissive` header sends the valid messages of a batch and lists the others in `errors`. In the default strict mode an invalid message refuses the whole batch. If a message fails while the batch is being sent, the ones before it are already on their way, so the answer lists them in `data` and the rest in `errors`.

The rules of this server still apply. `from` must be the mailbox or one of its aliases, headers are limited as above, messages count toward the sending limits, and a copy is saved in Sent. Some parts of Resend have no counterpart here and are refused with a clear error rather than ignored: templates (`template`), topics (`topic_id`) and attachments given as a `path` to download, since the server never fetches files from addresses in a request. Tags are checked and accepted but not stored. Listing messages, domains, contacts and the other Resend endpoints are not available. The `GET` answer never includes `html` or `text`, because an API key cannot read mail, and a message sent right away also has no `from` or `subject`, because the server keeps no readable copy outside Sent. Webhooks keep RabbitMail's own events and signature described below, so code written for Resend webhooks needs changes.

An app that only has a field for the Resend key and always calls `api.resend.com` cannot be pointed at RabbitMail, because no other server can answer for Resend's address. Such apps can usually send through SMTP with an app password instead.

### Webhooks

Instead of asking for the status, a program can be told. Add the address of your endpoint under Settings, Import and apps, API keys, Webhooks, choose its events, and copy the signing secret that is shown once. A mailbox can have five webhooks. Test sends a `webhook.test` event right away and shows the answer.

Each webhook gets the events it was created with. Delivery of mail sent through the API sends the events below, and Incoming mail sends [`email.received`](#incoming-mail). Webhooks made before incoming mail events existed only get delivery events. `POST /api/v1/webhooks` takes `{ "url", "events" }`, where `events` is a list of `delivery`, `received` or both, and is `["delivery"]` when left out. `GET /api/v1/webhooks` lists them, `POST /api/v1/webhooks/{id}/test` sends a test event and `DELETE /api/v1/webhooks/{id}` removes one. A key with Manage webhooks can call all of them, so a program can register its own webhook.

For delivery, RabbitMail sends a `POST` with a JSON body for each recipient of a message sent through the API:

| Event                    | Sent when                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `email.delivered`        | The receiving server accepted the message                                                |
| `email.delivery_delayed` | The first attempt was deferred. RabbitMail keeps trying for three days                   |
| `email.bounced`          | The message was refused, every attempt failed, or the receiving server returned it later |
| `email.suppressed`       | The recipient was left out because the address is on the suppression list                |
| `email.complained`       | The recipient reported the message as unwanted                                           |

```json
{
	"type": "email.bounced",
	"timestamp": "2027-01-15T09:30:05.000Z",
	"data": {
		"id": "7c0e8c8e-3f5a-4a39-9f0e-2b1d1c0a9e11",
		"messageId": "<5b1f...@example.com>",
		"to": "old@example.net",
		"attempts": 1,
		"detail": "550 5.1.1 No such user"
	}
}
```

Requests are signed the [Standard Webhooks](https://www.standardwebhooks.com) way, so its libraries for Node.js, Python, Go, PHP and other languages verify them with the secret. To check by hand, compute an HMAC-SHA256 with the Base64-decoded part of the secret after `whsec_` over `{webhook-id}.{webhook-timestamp}.{body}`, encode it as Base64, and compare it with the value after `v1,` in the `webhook-signature` header. Refuse requests whose `webhook-timestamp` is more than five minutes old, and use `webhook-id` to ignore an event you already handled.

#### Incoming mail

`email.received` is sent once for every message that arrives in the mailbox, also through an alias or a catch-all, and also when it is filed in Junk. A standard mailbox sends the headers, the text and the attachment names:

```json
{
	"type": "email.received",
	"timestamp": "2027-01-15T09:30:02.000Z",
	"data": {
		"id": "3f0d2a4e-8c1b-4f7a-9e55-0b6f1d2c7a90",
		"mailId": "kq3Z8vT1xN0pR4mW7yB2cH5jL9sD6fG0aE1uI8oQ3rX",
		"mailbox": "dana@example.com",
		"recipient": "shop.n6g857@example.com",
		"sender": "bounces@shop.example",
		"folder": "Inbox",
		"junk": false,
		"size": 18342,
		"receivedAt": "2027-01-15T09:30:02.000Z",
		"zeroAccess": false,
		"message": {
			"from": { "name": "Shop", "address": "hello@shop.example" },
			"to": [{ "name": "", "address": "shop.n6g857@example.com" }],
			"cc": [],
			"replyTo": [],
			"subject": "Your sign-in code",
			"date": "2027-01-15T09:30:00.000Z",
			"messageId": "<code-1@shop.example>",
			"text": "Your sign-in code is 481516",
			"textTruncated": false,
			"attachments": [{ "filename": "terms.pdf", "contentType": "application/pdf", "size": 48211 }]
		}
	}
}
```

`recipient` is the address the mail was sent to, which shows which alias received it. `sender` is the envelope sender, which can differ from the `From` header and is empty for bounces. `id` matches the `Queued as` answer the sending server got and the mail log. `mailId` opens the message with the [mail API](#mail-api), for example to fetch an attachment or move it. `text` is the plain text part, or the visible text of the HTML part when there is none, cut to 16,000 characters with `textTruncated` set. Attachments are listed with their name, type and size but are not included. A whole event stays under 40 KB, so a very long text or attachment list is shortened further.

A zero-access mailbox sends `zeroAccess: true` and `message: null`. The event then only says who the message is from and to, the folder, the size and the time, and the subject, text and attachments stay encrypted.

Events wait in the database until they are delivered. They are encrypted there with AES-256-GCM under the server credential key, because an incoming mail event can contain the text of a message.

Answer with any `2xx` status within ten seconds. Other answers, redirects and timeouts are retried after 1, 5, 30, 120, 360 and 720 minutes, about 20 hours in total, and the event is then dropped. The settings show the result of the last call for each webhook. The address must use `https` with a valid certificate and must not point to a private network.

Send an `Idempotency-Key` header of up to 256 characters to make retries safe. For 24 hours, the same key with the same body returns the first response without sending again, and the same key with a different body returns `422`. A request that failed can be retried with the same key.

Mail sent through the API counts toward the mailbox's hourly and monthly sending limits, and a copy is saved in Sent. The endpoint allows 300 requests a minute from one address. Remove a key in the same settings section to stop it working at once.

## Mail API

Programs can read and file the mail of a standard mailbox, for example to process invoices, answer a support inbox or archive what a script has handled. Zero-access mailboxes refuse every request with `403`, because their mail is encrypted with a key only the owner holds. Create an API key with Read mail, File and delete mail or both under Settings, Import and apps, API keys.

```sh
curl "https://mail.example.com/api/v1/mail/messages?folder=INBOX&limit=20" \
  -H "Authorization: Bearer rmk_..."
```

| Method   | Path                                             | Scope        | Does                                                                              |
| -------- | ------------------------------------------------ | ------------ | --------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/mail/folders`                           | `mail:read`  | Lists folders with total and unread counts, and the number of starred messages    |
| `GET`    | `/api/v1/mail/messages`                          | `mail:read`  | Lists a folder, a label or the starred messages, newest first                     |
| `GET`    | `/api/v1/mail/search?q=`                         | `mail:read`  | Searches every folder the way Search all mail does in the app                     |
| `GET`    | `/api/v1/mail/messages/{id}`                     | `mail:read`  | Opens a message with its addresses, text, HTML and attachment list                |
| `GET`    | `/api/v1/mail/messages/{id}/raw`                 | `mail:read`  | Downloads the original message as `.eml`                                          |
| `GET`    | `/api/v1/mail/messages/{id}/attachments/{index}` | `mail:read`  | Downloads one attachment                                                          |
| `PATCH`  | `/api/v1/mail/messages/{id}`                     | `mail:write` | Takes `read`, `starred`, `folder`, `addLabels` and `removeLabels`, all optional   |
| `DELETE` | `/api/v1/mail/messages/{id}`                     | `mail:write` | Moves the message to Trash, or deletes it for good when it is already there       |
| `PATCH`  | `/api/v1/mail/messages`                          | `mail:write` | Takes `ids`, a list of up to 500 message ids, and the same changes as one message |
| `POST`   | `/api/v1/mail/messages/delete`                   | `mail:write` | Takes `ids` and deletes up to 500 messages the same way as one                    |

The batch requests answer with the ids they changed in `updated`, or in `trash` and `deleted`, and the ids they did not find in `missing`, so one request can archive or clean up hundreds of messages.

To answer a message, send it through the [sending API](#sending-api) with `inReplyTo` set to the `messageId` of the opened message and `references` set to its `references` followed by its `messageId`, and start the subject with `Re:`. Apps written for Resend can send `In-Reply-To` and `References` in `headers` instead.

The message list takes `folder`, which is the inbox when left out, or `label` with a label keyword such as `$label1`, or `starred=true`. Labels and starred list every folder except Trash and Junk. `limit` is 1 to 100 and 50 by default, and `since` and `until` limit the arrival time. Each answer has `next`, which goes back as `before` for the following page and is `null` on the last one. Each message in the list has its `id`, folder, flags, `read`, `starred`, labels, arrival time, size, sender, recipients, subject, a preview line and the attachment names, taken from the encrypted summary the server keeps next to every message.

`html` in an opened message is exactly what the sender wrote, so a program that shows it in a browser must sanitize it first. Attachments and the original message download with `Content-Disposition: attachment`. The mail API allows 120 requests a minute from one address, because each request decrypts mail.

## Alias API

A program can hand out a fresh private alias for every sign-up form, shop or newsletter, for example from a password manager or a browser extension. Create an API key with Manage private aliases under Settings, Import and apps, API keys, and send it as `Authorization: Bearer rmk_...`.

```sh
curl https://mail.example.com/api/v1/aliases \
  -H "Authorization: Bearer rmk_..." \
  -H "Content-Type: application/json" \
  -d '{ "prefix": "shop" }'
```

| Method   | Path                        | Body                                         | Does                                                      |
| -------- | --------------------------- | -------------------------------------------- | --------------------------------------------------------- |
| `GET`    | `/api/v1/aliases`           |                                              | Lists the aliases, the domains they can use and the limit |
| `POST`   | `/api/v1/aliases`           | `{ "prefix", "domain" }`, both optional      | Creates a random alias and returns it as `created`        |
| `PATCH`  | `/api/v1/aliases/{address}` | `{ "enabled": false }` or `{ "note": null }` | Switches an alias off or on, or removes its note          |
| `DELETE` | `/api/v1/aliases/{address}` |                                              | Deletes the alias for good                                |

Without `prefix` the address is fully random, such as `k7x2m9qpwa@example.com`. With it, the prefix and six random characters make the address, such as `shop.n6g857@example.com`. `domain` picks one of the mailbox's own domains when it has several. Each alias in the answer has `address`, `enabled`, `createdBy`, `createdAt`, `received`, `refused`, `lastReceivedAt` and `note`.

The same rules apply as in the apps. A mailbox can have 100 aliases and create 20 an hour, a deleted alias is never handed out again, and aliases an administrator added can't be changed. Notes are encrypted with the vault key on the device, so a program can remove a note but can't write one. Errors return a status code and `{ "error" }`.

Together with a webhook for [incoming mail](#incoming-mail), a program learns right away when a message arrives at one of its aliases, because the event names the alias in `recipient`.

## Encryption model

RabbitMail wraps every random object key with a hybrid of X448 and ML-KEM-1024, so stored mail stays protected even against an attacker who copies it today and later gains a quantum computer. Message payloads use random AES-256-GCM object keys. The details are in the [security model](security.md).

The master password derives a wrapping key with Argon2id in the client. Changing the master password replaces the root key envelope and does not re-encrypt messages.

RabbitMail Server account authentication uses Bun's native Argon2id password hashing. The server authentication password and vault derivation are intentionally separate security operations.

See [security.md](security.md) for the trust model and current limitations.
