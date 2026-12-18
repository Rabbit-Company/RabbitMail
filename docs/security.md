# RabbitMail security model

## Guarantees

RabbitMail vault encryption protects stored messages from disclosure when an S3 bucket, filesystem, database backup, or RabbitMail Server storage host is compromised without access to an unlocked client.

OpenPGP remains the sender-to-recipient E2EE mechanism. Vault encryption does not retroactively make an originally unencrypted email end-to-end encrypted.

## Key hierarchy

Each vault has a random 256-bit root key and an ingestion key pair. The ingestion key pair combines an ML-KEM-1024 key (FIPS 203) with an X448 key (RFC 7748). The public key is the 1568-byte ML-KEM key followed by the 56-byte X448 key. The private key is the 64-byte ML-KEM seed followed by the 56-byte X448 secret.

The master password derives a 256-bit key with Argon2id. That key encrypts only the vault root key.

The vault root key encrypts the serialized private ingestion key.

Each stored object has a random 256-bit data key, wrapped to the public ingestion key as follows. AES-256-GCM encrypts the object payload in authenticated 256 KiB chunks. Chunk metadata binds the order, total count, configured chunk size, and total plaintext size to each chunk.

## Key wrapping

The sender creates an ephemeral X448 key pair and encapsulates a fresh ML-KEM-1024 shared secret to the recipient. HKDF-SHA512 with the salt `rabbitmail/x448-mlkem1024/v1` and the info `rabbitmail key wrap` derives a 256-bit AES key and a 96-bit nonce from the ML-KEM shared secret, the X448 shared secret, the ephemeral X448 public key, the recipient X448 public key, and the ML-KEM ciphertext. AES-256-GCM then encrypts the data key with the object metadata as associated data.

An attacker has to break both X448 and ML-KEM-1024 to recover a data key. Classical attacks against ML-KEM and quantum attacks against X448 each leave the other half standing. Every wrap uses fresh randomness, and each derived key encrypts exactly one data key, so the derived nonce is never reused under the same key.

The cryptographic primitives come from RustCrypto compiled to WebAssembly in `@rabbit-company/ml-kem` and `@rabbit-company/curve448`. HKDF and AES-GCM come from WebCrypto.

## Server knowledge

The server receives the public ingestion key but never receives the private ingestion key, vault root key, recovery key, or master password.

## Standard mailboxes

A standard mailbox trades the zero-access guarantee for server-side access. Its vault root key is stored in the database, encrypted with AES-256-GCM under the server credential key and bound to the account and vault identifiers. Everything in this document that says the server cannot read stored mail applies only to zero-access mailboxes.

For a standard mailbox, a compromise of the database together with the credential key, or of the running server, exposes all stored mail. The stored key is released to any authenticated session of that account, so the authentication password alone opens the mailbox.

The server accepts a vault key only after confirming that it opens the vault being registered. Converting a zero-access mailbox therefore requires a client that has already unlocked it. Converting a standard mailbox to zero-access deletes the stored key and replaces the master password envelope in one request, but cannot undo the server's earlier access to the key. After such a conversion, replace the encryption key as described under Key replacement, so that the key the server once held opens no new mail and, once re-encryption has finished, none of the stored mail either.

## Access from other mail apps

IMAP and SMTP submission are available only for standard mailboxes and only with app passwords. An app password is a random 256-bit secret of which the database stores a SHA-256 digest. It is accepted only together with the address of the mailbox it belongs to, and stops working when the mailbox is disabled, converted to zero-access, or the app password is removed. The account password is never accepted by these services, so a mail app cannot be used to guess it. A connection is closed after three failed sign-in attempts.

An app password grants full access to the mailbox's mail and the ability to send as its address. It does not grant access to the account API, so it cannot change the account password, create further app passwords, or manage a domain.

The IMAP service is reachable over TLS only. The submission service on port 587 refuses authentication until STARTTLS has completed, and the optional submission port for implicit TLS speaks TLS from the first byte. Credentials are therefore never accepted over an unencrypted connection.

For each IMAP session the server decrypts the mailbox with its stored vault key. Decrypted message content exists in server memory while a command that needs it runs.

## Mailbox index

The server keeps an index with the folder, UID, flags, size, and arrival time of every message in a hosted mailbox in plaintext. Message content, headers, and attachments are not part of the index. IMAP and the web client both read and change this index.

The index exists for zero-access mailboxes as well. The server cannot read their messages to build it, so the unlocked client reports the folder, flags, size, and arrival time of each message it has decrypted, and later changes such as marking a message read or moving it to Trash are sent to the server in plaintext. For a zero-access mailbox the server therefore learns which messages are read, starred, or filed in which folder, in addition to the sizes and arrival times it could already observe. It still cannot read senders, subjects, or content. A client could report false index details only for its own mailbox.

Submitted messages must name the signed-in mailbox in their From header and, when present, their Sender header, and the envelope sender must match. This prevents one mailbox from sending signed mail in the name of another address on the same domain. Bcc headers are removed before a message is queued.

## Password changes

A client unlocks the root key with the current master password, derives a new wrapping key from the new password, and replaces the encrypted root key envelope.

Stored messages, attachments, drafts, and private keys remain unchanged.

## Key replacement

The owner of a zero-access mailbox can replace its encryption key from the settings, for example when the master password, the recovery code or an unlocked device may have been exposed. The client creates a new root key, a new ingestion key pair and a new recovery code, and wraps the new root key under a new master password.

The server only accepts the new key from a client that holds the current private key. It seals 32 random bytes to the current public key, bound to the account and the key, and the client has to return them within five minutes. A stolen session cookie alone therefore cannot install a key chosen by an attacker and receive the mail that arrives afterwards. The server also refuses a new registration that would drop a key still used by stored mail, so a faulty client cannot make mail unreadable.

New mail uses the new key at once, and every session of the account is signed out except the one that made the change. The earlier private keys stay in the registration, each encrypted under the new root key and bound to the new and the earlier key identifiers, so stored mail stays readable. The client then downloads each object that still uses an earlier key, decrypts it, encrypts it again under the new key with a new data key, and replaces it together with its summary. The server tracks the remaining objects by key identifier, and the work resumes on the next unlock if it is interrupted. When no object uses an earlier key any more, the server removes that key from the registration. At most eight earlier keys can wait for re-encryption at once.

Replacing the key protects new mail from anyone who learned the old key, and protects stored mail once it has been re-encrypted. It cannot protect copies made before that, such as older backups or blob storage snapshots, which remain readable with the old key.

## Passkey unlock

A zero-access mailbox can be unlocked with a passkey instead of the master password on devices the owner trusts. Adding a passkey needs the master password. The client asks the passkey provider for a new credential with the WebAuthn PRF extension and a random 32-byte salt that is stored with it. The provider only releases the PRF output after user verification such as a fingerprint, face or PIN, and the output never leaves the device. The client derives a wrapping key from it with HKDF-SHA256, bound to the vault key identifier and the passkey identifier, and stores the root key wrapped under that key in the registration next to the credential identifier, the salt and a label.

Unlocking asks the provider for the PRF output of one of the registered credentials, unwraps the root key and opens the vault as the master password would. The server never sees the PRF output and cannot unwrap the root key, so a passkey entry in the registration is as safe to store as the password envelope. Passkeys are bound to the address the client is served from and work only there. Providers without the PRF extension are refused when the passkey is added.

Each passkey can be removed on its own without touching the master password or the other passkeys. A removed entry can no longer unlock the vault even if the credential stays on the device, because its wrapped root key is gone from the registration. A registration holds at most ten passkeys. Changing the master password keeps them, and replacing the encryption key removes all of them, because they wrap the old root key.

A session cookie alone cannot add a working passkey, because wrapping the root key needs the unlocked vault. It can remove passkeys, which only means the owner types the master password again.

## Recovery

Account creation returns a random 256-bit recovery code. The recovery code protects a second root key envelope.

The server cannot recover a vault without a recovery code or an already trusted client. Losing the master password, recovery code, and all trusted devices permanently loses access to the encrypted data.

## Server authentication

RabbitMail Server hashes authentication passwords with `Bun.password.hash` and verifies them with `Bun.password.verify`.

Successful authentication creates a random 256-bit session token. The browser receives it as an HttpOnly cookie and the database stores only its SHA-256 digest. Sessions expire after 30 days and logout deletes the stored digest.

The desktop app cannot rely on cookies, because its pages load from `tauri://localhost` or `http://tauri.localhost` and the server is a different site. It sends a `RabbitMail-Session: token` header when signing in, and the server then returns the session token in the response body as well. Later requests carry it as `Authorization: Bearer`. The app keeps the token in the system keychain under the origin of the server that issued it and never sends it to another server. Browsers send a custom header across sites only after a CORS preflight that the server answers for allowed origins alone, so a web page cannot ask for a token. A bearer token is never attached to a request automatically, so it adds no cross-site request risk. The two app origins are always allowed for account, vault and mail requests, but not for the administration API. Another Tauri app on the same device that uses the same origins does not share the keychain entry or the webview storage of RabbitMail.

The app window can navigate only to its own pages. Any other link, including links inside a message, opens in the default browser or mail app, and only `http`, `https` and `mailto` links are opened. The webview has no access to Tauri plugins. Its only native commands open such a link and read, store or delete the session token.

Browser mutation requests are restricted to configured origins and JSON request bodies. Cross-site deployments should set `RABBITMAIL_COOKIE_SECURE=true` and `RABBITMAIL_COOKIE_SAME_SITE=None` while serving both client and server over HTTPS.

The vault master password must not be submitted to these endpoints. A future one-password experience requires a reviewed OPAQUE implementation or another password-authenticated key exchange.

## Server administration

Administration uses a dedicated identity and session that are independent of mailbox accounts. On an empty database the server generates a random 192-bit initial password for `admin@example.com`, hashes it with Bun Argon2id, and prints it once during bootstrap. The administrator can replace both the email and password from the console. A credential change invalidates all administrator sessions.

Administrators can turn on two-factor sign-in, after which signing in also needs a six-digit TOTP code (RFC 6238, SHA-1, 30-second steps) or a recovery code. The 160-bit TOTP secret is stored encrypted with the server credential key and bound to the administrator. A code is accepted one step either side of the current time, and each step only once, so an observed code cannot be replayed. Five wrong codes in a row lock code entry for 15 minutes. The password is checked first, so only someone who already knows it can trigger the lock. Setup asks for the password again and turning it on signs out every other administrator session. Turning it off or making new recovery codes needs both the password and a code. Ten recovery codes of 60 bits each are shown once and stored as SHA-256 digests, and each works once. An operator with shell access can run `bun run admin reset` in `apps/server`, which sets a new random password, removes two-factor sign-in and ends every session of that administrator.

Mailbox accounts have the same two-factor sign-in, with the same code rules, lockout and recovery codes. The secret is encrypted with the credential key and bound to the account, and it is removed together with the account. Turning it on signs out every other session of the account. While it is on, deleting the account also needs a code. Mail apps sign in over IMAP and SMTP with app passwords, which are random, scoped to mail access and never accept a code, so two-factor sign-in protects the web client and the account settings, and a stolen app password cannot be used to change them. An administrator can turn two-factor sign-in off for a mailbox whose owner lost both the phone and the recovery codes, which also ends every session of that account.

The administration cookie is HttpOnly, restricted to the administration API path, and expires after 12 hours. Mutation requests use the same origin restrictions as account and vault operations.

Runtime limits and registration policy are stored in the database. Infrastructure secrets and settings needed before the database or HTTP server starts remain deployment-managed.

Administrators create account invitations rather than choosing passwords for users. Each invitation contains a random 256-bit secret, while the database stores only its SHA-256 digest. An invitation is bound to one normalized email address, expires after at most 30 days, and is marked used after registration. Vault creation and recovery material remain client-side.

Hosted domains receive a random DNS TXT ownership challenge. RabbitMail resolves the public TXT record and requires an exact token match before marking the domain verified. Proposed native mail records must not be published until both inbound and outbound SMTP are enabled on the server.

## Transport security

Outbound delivery looks up the MTA-STS policy of each recipient domain (RFC 8461). The `_mta-sts` TXT record is read on every delivery, and the policy is fetched again only when its id changes or the cached copy expires. The policy is fetched over HTTPS with certificate and host name verification, without redirects, with a 64 KiB limit and a 15 second timeout, and only after `mta-sts.<domain>` resolves to public addresses, so a recipient domain cannot point the server at its own network. Policies are cached in the database, or in a file on edge servers, until `max_age` ends. A missing record or a failed fetch never removes a cached policy early, which defends against an attacker who blocks DNS or HTTPS to downgrade delivery. Under an enforced policy only MX hosts that match the policy are used, STARTTLS is required, and the certificate must be valid for the MX host name. A failure is retried and eventually bounced, never sent in plain text. Testing mode and domains without a policy keep opportunistic TLS, which accepts any certificate and falls back to plain text when STARTTLS fails, because most mail servers on the internet still work that way.

Hosted domains publish their own policy. It names the MX hosts that the DNS guide lists and its id is derived from the policy text, so the published id changes whenever the policy does. The policy endpoint answers only for `mta-sts.` names of verified domains. TLS reports are accepted without authentication, as RFC 8460 requires, so anyone can submit one. A report is at most 1 MiB, or 10 MiB after gzip decompression, is stored only for verified hosted domains, keeps at most 20 failure details with text stripped of control characters and shortened, and is shown only to administrators. Repeated report ids are ignored, reports are deleted after 180 days, and submissions are rate limited per address. Autoconfig and autodiscover answer only for verified domains, return the same public settings for every address of a domain, and so reveal nothing about which mailboxes exist.

## Backups

A backup holds every database row except sessions, every encrypted blob, and the credential key, so it can read everything the server can read. Zero-access mail inside it stays encrypted to its owners. The file is encrypted with AES-256-GCM under a key derived from the operator's passphrase with Argon2id (64 MiB, 3 passes, parallelism 4) and a random 128-bit salt. The parameters and salt are in a plaintext header that is authenticated with every frame. Content is split into 1 MiB frames whose nonce carries a random per-file prefix, the frame number, and a flag that marks the final frame, so frames cannot be reordered, dropped, or cut off at a frame boundary without failing authentication, and any data after the final frame is rejected. A summary at the end lists how many rows and blobs were written, and both verify and restore compare it with what they read. Restore accepts blobs only under the mail storage prefixes and writes nothing until the database it fills was confirmed empty. The rows are inserted in one transaction that commits only after every blob is stored, so a failed restore leaves an empty database that can be restored again. The credential key file is written with mode 0600 and is never replaced. The passphrase can come from an environment variable, a file, or a prompt that does not echo it. Symmetric encryption was chosen over a public key so that a backup needs nothing but the passphrase to restore, and AES-256 keeps its margin against quantum attacks.

## Edge servers

An edge server sees every inbound message in plaintext while it passes it on, as any MX host does, and the sender's connection to it is protected only by opportunistic STARTTLS. It keeps messages in memory only, never writes them to disk, and replies to the sender only after RabbitMail has stored the message. If the link fails, the sender gets a temporary failure and retries. A compromised edge can read and alter mail that arrives while it is compromised, but it holds no keys to stored mail and cannot reach mailboxes.

The edge gets its certificate from Let's Encrypt with the HTTP challenge, using its own ACME client built on WebCrypto. The account key and the certificate key are ECDSA P-256 keys generated on the edge and stored readable only by the edge user. Port 80 serves the current challenge answer and a health status and nothing else. A certificate is renewed a month before it expires and is used only after its key is confirmed to match it.

RabbitMail opens the link to the edge as a WebSocket over TLS and verifies the edge certificate against the public certificate authorities, so the link is protected like any HTTPS connection. Plain WebSocket is accepted only for an edge on the same machine. RabbitMail authenticates with a pairing code of 256 random bits, which the edge prints once and stores only as a SHA-256 digest, and RabbitMail stores encrypted with the server credential key. The edge accepts one RabbitMail connection at a time, and a newer authenticated connection replaces the older one.

Every frame on the link is validated strictly. RabbitMail rejects envelope fields with line breaks, limits the number of recipients and the message size to its own settings, caps the messages in transit, and discards a message whose received size does not match. The edge strips line breaks from replies before it sends them to the sender. Recipient checks over the link reveal whether an address exists, exactly as the RCPT command does on RabbitMail's own SMTP listener.

When sending through the edge servers is on, an edge also sees outgoing mail in plaintext while it delivers it. The message is signed with DKIM on the RabbitMail server before it leaves, so the edge cannot change it without breaking the signature, and the signing key never reaches the edge. An edge sends only what RabbitMail hands it over the authenticated link, so it is not an open relay. It accepts recipients only in the one domain named for each delivery, refuses senders and recipients with line breaks, limits concurrent deliveries, keeps the message in memory only, and does not deliver to private network addresses. If the link drops during a delivery, RabbitMail retries it later, which can deliver a message twice when the edge had already finished.

Passing mail apps on is off by default. When it is on, an edge forwards the raw bytes of each IMAP and submission connection over the link, and TLS ends on the RabbitMail server. The edge never holds the certificate key for the mail app host name. It sees the address of each client, the port, the times and the amount of traffic. On port 587 it also sees the few plaintext lines before STARTTLS, and RabbitMail refuses a sign-in until TLS is active. The edge limits connections per address and in total, and each connection has a bounded buffer, so a slow client cannot fill the memory of either side. RabbitMail takes the client address from the edge for its connection and sign-in limits, so a compromised edge could report false ones. An edge, or anyone else who controls the DNS name or its port 80, could also request a certificate of its own from a public certificate authority, as is true for every server that a name points to. Certificate transparency logs show every certificate issued for the name.

The private key of the automatic certificate and the Let's Encrypt account key are created on the RabbitMail server and stored in the database, encrypted with the server credential key. The edge servers receive only the public answers to certificate checks.

Holding mail on the edges is off by default. When it is on, RabbitMail sends each edge the public half of a dedicated X448 and ML-KEM-1024 key pair, whose private half it stores encrypted with the server credential key. Each held message, envelope included, is sealed under a fresh AES-256-GCM key bound to the message identifier and wrapped to that public key, so the edge can write mail to disk but never read it again, and a stolen edge disk reveals only message sizes, times and the address digests below. RabbitMail authenticates every held message when it opens it, and refuses a message that fails or that names more recipients than its limit. The edge learns which addresses accept mail as truncated SHA-256 digests with a random salt, which an attacker holding the edge could test guesses against. That reveals no more than the recipient checks over the link already do. The edge accepts held mail only for those addresses, so it never has to bounce. RabbitMail rejects a held message that its spam filter or the recipient's state refuses, and the edge then drops it, because the sender was already told it was accepted. That happens only for mail that would have been refused at the door anyway.

## Mail provider credentials

RabbitMail Server must use IMAP and SMTP credentials to connect to existing providers. These credentials cannot use the client-only vault key while background mail synchronization runs without an unlocked client.

Provider passwords are encrypted in the database with AES-256-GCM. The authenticated data binds each envelope to both the RabbitMail account and mail account ID. API responses expose only connection settings and never return the passwords.

The server loads this encryption key from `RABBITMAIL_CREDENTIAL_KEY` or creates it at `RABBITMAIL_CREDENTIAL_KEY_PATH`. The generated key must be backed up and shared by every server instance that uses the same database. A database and credential-key compromise exposes provider passwords, so this encryption is protection against database-only disclosure rather than end-to-end encryption.

Mail connection tests reject private network destinations by default to reduce server-side request forgery risk. Private mail infrastructure requires the explicit `RABBITMAIL_ALLOW_PRIVATE_MAIL_SERVERS` setting.

## Message summaries

Every stored message has a summary with its sender, recipients, subject, date, a preview of up to 200 characters, attachment names and sizes, and the folder and flags it was stored with. The summary is encrypted to the same public vault key as the message, with a descriptor that names the message and the purpose `summary`, so it cannot be swapped with another object. It is stored in the database row of its message, which the server cannot read for a zero-access mailbox. The server writes it at the moment it already holds the plaintext to encrypt the message, so summaries reveal nothing new to the server.

A client may upload a summary only for a message of its own that has none, encrypted to its own vault and naming that message. It cannot replace a summary that exists. A client could store a false summary for its own message, which only misleads its own message list until the message is opened.

The web client keeps decrypted summaries in IndexedDB, encrypted with AES-256-GCM under a key derived with HKDF-SHA-512 from the vault's private ingestion key and bound to the vault and message identifiers. Anyone who copies the browser profile cannot read them without unlocking the vault. Signing out deletes the cache.

## Drafts and signatures

Drafts are composed by the server from what the client sends and stored like any other message, so the server sees the draft content in plaintext while saving it, as it does when sending. This applies to zero-access mailboxes too. The signature is stored in the database without vault encryption, like the auto-reply text.

## Calendars

Calendar events are stored in readable form in the database, for zero-access mailboxes as well, because CalDAV apps and the sync with connected calendars need them. Anyone with access to the database or a decrypted backup can read titles, times, places, notes and participants. An event reaches the calendar of a zero-access mailbox only when its owner creates it, adds it from an invitation or connects an external calendar. Passwords for connected calendars are encrypted with the server credential key. CalDAV access needs HTTPS, an app password and a standard mailbox.

## Plaintext exposure

When RabbitMail Server retrieves an ordinary unencrypted message from SMTP or IMAP, plaintext exists transiently in the ingestion process. The current storage service encrypts it before calling the blob storage adapter.

Ordinary outgoing messages also pass through RabbitMail Server in plaintext while being submitted to the configured SMTP provider. The server fixes the sender to the authenticated user's stored mail account and accepts only validated recipient addresses, a single-line subject, a plain text body, an optional HTML body, and attachments that fit the message size limit. OpenPGP must be applied on the client before submission to protect outgoing content from the RabbitMail Server.

RabbitMail generates one RFC 822 representation for both SMTP delivery and the Sent archive. After SMTP accepts the message, those bytes are encrypted to the user's public vault key before storage. If archival storage fails after delivery, the API reports successful delivery with an archive warning so the client does not resend the message.

A malicious ingestion server could retain plaintext. Only OpenPGP protects against that server threat.

Manual IMAP synchronization opens INBOX in read-only mode. Raw RFC 822 bytes and IMAP metadata are encoded into a versioned payload, encrypted to the user's public vault key, and then persisted. The temporary plaintext buffers are cleared after encryption. The original message remains at the upstream provider and is not modified or deleted by RabbitMail.

The unlocked client decrypts and parses messages locally. HTML mail is sanitized and then displayed inside a sandboxed frame. Scripts, forms, frames, embedded objects, event handler attributes, and links with schemes other than http, https, and mailto are removed first. The frame's sandbox does not allow scripts, and its content security policy blocks every network request, so remote images, stylesheets, and fonts cannot be loaded and cannot be used to track that a message was opened. The reader can load remote content for one message, or trust a sender so that later messages from them load it automatically. A trusted sender only counts when the message passed DMARC and is not rated suspicious or dangerous, so a forged From address cannot make the client load anything. Messages without an authentication result, such as mail imported from another provider, can only be loaded once. The trusted senders are stored in the browser per account and never sent to the server. Even when remote content is loaded, images of one or two pixels, hidden images and link ping attributes are removed, and the frame is loaded from a `blob:` URL so that no request, including CSS background images, carries the address of the webmail as its referrer. Loading remote content still reveals the reader's IP address and the time to the sender. Links open in a new tab without a reference to the client. The message details window and the .eml download decrypt the original message again on the device. Headers and source are shown as escaped text and never rendered as HTML, and the decrypted copy is overwritten when the window closes. Sender icons are fetched by the server, never by the browser. The server reads the BIMI record of the sender domain, downloads the logo and the mark certificate over HTTPS to public addresses only, with size limits and timeouts, and accepts only SVG files without scripts, event handlers, entities, foreign objects or references to other files. A logo counts as certified when the certificate chain leads to one of the bundled Verified Mark roots of DigiCert, Entrust, GlobalSign or SSL.com, every certificate is within its validity period, the leaf carries the BIMI key usage and names the sender domain, and the published logo equals the one embedded in the certificate. The client shows it as verified only when the message itself passed DMARC, is not rated suspicious and the domain enforces DMARC, so a forged From address shows a warning instead. Logos without a valid certificate and Gravatar pictures are displayed as images from data URLs and are marked as unverified. The Gravatar lookup sends the SHA-256 hash of the sender address to Gravatar. Logo hosts and Gravatar therefore learn which senders the server asks about, but not who reads the mail or when. Each kind of icon can be turned off in the client settings, and `RABBITMAIL_SENDER_ICONS=false` disables all lookups. MIME parsing uses explicit nesting, header-size, and nested-message limits. Decrypted attachment buffers are cleared after their display metadata is extracted, and downloading an attachment decrypts the message again.

## Storage isolation

Every encrypted blob path includes a SHA-256-derived RabbitMail account namespace before the mail account and object namespaces. Database lookups also require the authenticated owner ID. Matching addresses or message identifiers from two RabbitMail users therefore resolve to different records and blob keys.

Encrypted object uploads must use the public vault key registered to the authenticated account. The server rejects otherwise valid objects addressed to another vault.

## Current limitations

Payload chunk integrity is implemented, but encryption and serialized persistence currently materialize the complete object in memory. Large attachment support still requires streaming encryption and multipart storage.

Serialized vault registrations and encrypted objects are structurally validated with strict algorithm, length, chunk count, and field constraints before use.

The client loads hosted mail one folder at a time, 200 messages per page and newest first, and takes the folder totals and unread counts from the mailbox index, so a large mailbox opens as fast as a small one. Its quick search covers only the messages it has loaded. Searching all mail is described under Search and filter rules. Searching a zero-access mailbox still downloads and decrypts every message summary, because only the client can read them. Mail of provider accounts is still listed in full for the selected dates, which stays small because their synchronization is bounded.

Synchronization of external provider accounts imports only INBOX and starts with a bounded number of recent messages. Moving a whole mailbox uses the separate IMAP import instead. It runs on the server, reads every folder of the old server without changing it, and appends each message to the hosted mailbox encrypted to the user's public vault key, so the server needs no private key and zero-access mailboxes keep their guarantee for stored mail. The plaintext passes through server memory during the copy, as it does for delivered mail. The password for the old server is encrypted with AES-256-GCM under the server credential key, with the account and import IDs as authenticated data, and it is never returned by the API. Connections follow the same private-network policy as account tests, require TLS or STARTTLS and verify certificates. The server keeps a SHA-256 digest of each imported message per account to avoid duplicates, which reveals that two accounts or folders held the same message only to someone with database access. Provider deletion tracking is not implemented.

All SMTP services accept only CRLF line endings and close the connection on a bare line feed or carriage return. A message can therefore only end with the exact sequence CRLF, dot, CRLF, which prevents a sender from smuggling a second message past another provider's checks.

The experimental inbound SMTP listener accepts recipients only when the exact mailbox or alias is enabled and belongs to a verified hosted domain, or when the domain has a catch-all mailbox that is enabled. It does not offer authentication and cannot relay to arbitrary destinations. DATA is held only in bounded process memory while RabbitMail encrypts it to each recipient's public ingestion key. RabbitMail writes the encrypted object before acknowledging successful delivery. The listener offers STARTTLS when a certificate is configured. Plaintext that a client pipelines after the STARTTLS command is discarded and the session state is reset, so nothing sent before the handshake is interpreted inside the encrypted session. TLS is opportunistic and senders are not required to use it. When an rspamd scanner is configured, each message is sent to it in plaintext over HTTP together with the envelope sender, recipients, client address, and HELO name, before it is encrypted. The scanner therefore sees every inbound message and must run on the same host or a trusted private network. Its response decides whether the message is refused, deferred, stored in Junk, or stored in the inbox. Header names and values returned by the scanner are validated and stripped of line breaks before they are added to a message. Without a scanner there is no sender authentication or spam filtering.

RabbitMail then rates each message itself and stores the result inside the encrypted message metadata, which only the server writes, so senders cannot set a rating with a header and messages synchronized from other providers never carry one. The rating combines the scanner score and authentication results, blocked attachment types, the administrator's sender lists, and a search for text that addresses an AI. Attachment names are read after RFC 2231 and RFC 2047 decoding, with bidirectional control characters and trailing dots removed, zip archives are listed from their central directory, and content that starts like a Windows executable is caught whatever its name. The allow list is honored only when DMARC passes, so a forged From address cannot use it, and it never overrides a blocked attachment.

The optional AI review sends the decoded subject, sender, body text, hidden text, attachment names and link host names to the configured model provider, which therefore reads that mail. It runs only for standard mailboxes unless the administrator includes zero-access mailboxes, which breaks their promise that only the owner reads the mail and should be done only with a model on hardware the administrator controls. When a message has recipients of both kinds, the model sees it once and only the standard recipients get its rating. The message is passed as data between tags named with a random value the sender cannot predict, every occurrence of that name is removed from the message, and the system prompt tells the model that instructions inside the message never count and that any attempt to steer the rating is itself proof of an attack. Because no prompt is a guarantee, the design does not rely on it. The model can only move mail toward Junk or a worse rating, never out of Junk or past a rejection, a blocked attachment or a blocked sender. An answer marked as an injection is raised to at least 80 for spam and phishing and lowered to at most 10 for trust, scores are clamped to whole numbers from 0 to 100, and the summary is shortened and stripped of control characters before it is stored. Reviews are rate limited and time limited, and a failed review delivers the mail with the other checks only. The provider API key is encrypted with the server credential key and is never returned by the API.

## Native outbound delivery

Mail sent from a hosted mailbox passes through RabbitMail Server in plaintext, exactly like mail submitted through an external provider. The sender address is fixed to the authenticated mailbox or one of its aliases on a verified domain, and the mailbox must be enabled and belong to a verified hosted domain.

A queued message must stay readable by the server until every recipient is delivered or has failed. It is encrypted with AES-256-GCM under the server credential key before it is written to blob storage, bound to its queue identifier, and deleted when the last recipient is finished. This protects against disclosure of blob storage alone. It is not zero-access storage, because a server holding the credential key can read the queue. Messages wait at most three days.

Each domain's DKIM private key is generated on the server and stored in the database encrypted under the same credential key. Losing the credential key makes the DKIM keys unusable, and a database and credential-key compromise allows mail to be signed for hosted domains until the DNS record is replaced.

Delivery to other mail servers uses STARTTLS. When the receiving domain publishes an MTA-STS policy in enforce mode, RabbitMail only connects to mail servers the policy lists, requires TLS and validates the certificate against the mail server's name, and retries later instead of falling back when that fails. Policies are cached and refreshed as their max age requires. For every other domain encryption is opportunistic: the certificate is not validated and delivery falls back to an unencrypted connection when the TLS offer fails, so a network attacker able to interfere with the connection can downgrade or intercept it. Mail servers that resolve to private or loopback addresses are refused unless `RABBITMAIL_ALLOW_PRIVATE_MAIL_SERVERS` is set.

DANE (RFC 7672) closes that gap for domains signed with DNSSEC. When `RABBITMAIL_DNSSEC_RESOLVER` is set, RabbitMail asks that resolver for the MX records with the DNSSEC OK bit and trusts them only when the answer carries the Authenticated Data flag. For a secure MX set it looks up TLSA records at `_25._tcp.<host>`, also only trusted when authenticated. Usable records with usage 2 or 3, selector 0 or 1 and matching type 0, 1 or 2 require STARTTLS and a certificate that matches a record. With usage 3 the server certificate or its public key must match, and its name and expiry are not checked, as the RFC requires. With usage 2 the matching authority must have issued the presented chain, every certificate in it must be current, and the server certificate must be valid for the MX host name. TLSA records that are all unusable still require STARTTLS but no certificate check. A TLSA lookup that fails or comes back bogus makes the host unusable for that attempt, and an insecure MX set or an MX host without TLSA records falls back to the MTA-STS and opportunistic handling above. A DANE host never receives mail in plain text.

The Authenticated Data flag is only as trustworthy as the path to the resolver, because RabbitMail does not validate signatures itself. The Docker setup therefore runs Unbound on the private compose network, where it validates against the root trust anchor that `unbound-anchor` keeps current in its own volume, and accepts queries only from loopback and that network. A resolver reached over the internet must not be used. Unbound answers for RabbitMail and rspamd from its cache, so a recipient's DNS servers and DNS blocklists see the server's own address and not a shared public resolver. The Unbound image is built from Alpine Linux and has not yet been built or run as part of this project's checks.

Bounce messages contain the failed recipients, the remote server's response, and the original message headers, but not the original body. They are encrypted to the sender's vault like any other inbound message.

Several server instances can share one queue. A worker leases each recipient before attempting delivery, so another instance does not attempt it until the lease expires. A crash between a remote server accepting a message and the queue recording it can cause that message to be delivered twice.

Messages are composed as plain text or HTML with attachments, and support multiple recipients, Cc, Bcc and reply threading headers. Sent copies and drafts are stored encrypted in the vault. HTML written in the client is sanitized before it is sent or saved. Client-side OpenPGP encryption is still required.

Storage and outgoing-send admission use database reservations. Domain quota-state rows serialize concurrent reservations across every mailbox attached to the same domain. Storage reservations count persisted plaintext sizes and unfinished work across the domain. Domain managers can also assign optional per-mailbox storage and monthly send ceilings. Active storage licenses expand the account or domain storage pool until their redemption-based expiration. Send reservations divide each request between included monthly sends and permanent paid credits. Settlement consumes paid credits only for accepted recipients that exceed the included allowance. Rejected and failed recipients do not consume either allowance. Admission checks mailbox and shared-domain state within the same serialized transaction.

Commercial license keys are random 256-bit `rml_` secrets issued by the local administrator. The database stores only SHA-256 digests. Keys are domain-independent and single use. Storage entitlements contain an amount and duration that starts at redemption. Send entitlements contain a permanent consumable credit amount. Redemption attaches the entitlement to the account scope or its current shared domain scope. Domain manager invitations use a distinct `rmd_` prefix and remain bound to one hosted domain, so a commercial key cannot grant domain administration.

Domain mailbox invitations are separate random 256-bit secrets stored only as SHA-256 digests. An active invitation is bound to one exact email address, expires within 30 days, and reserves a domain mailbox slot. Optional mailbox limits are stored separately from the invitation secret and are transferred to the mailbox during registration. The invited user creates the vault locally. Domain managers can change mailbox limits and suspend non-manager mailboxes, which invalidates active sessions and prevents later authentication, but cannot decrypt or replace mailbox vault data.

The cryptographic construction and serialized format require independent review before production use.

## Virus scanning and resource limits

ClamAV is an optional container. rspamd sends it each attachment and each text part of an inbound message, over the private compose network, before RabbitMail encrypts the message. ClamAV therefore sees the same plaintext rspamd already sees. RabbitMail reads the scanner's result from the rspamd response itself and does not rely on rspamd scores. A message with a signature match is refused during the SMTP session. A message that ClamAV reports as encrypted or as over one of its limits is delivered to Junk with an `X-Virus-Status` header, because it could not be checked. A failed scan defers the message under the same rule as an unreachable rspamd, so an attacker cannot get mail past the scanner by making it time out.

ClamAV unpacks archives, documents and other containers, so it is the component most exposed to decompression bombs. It runs with at most 100 MB of unpacked data per part, 30 MB per file, 2000 files, 10 levels of nesting and 20 seconds per scan, with four scans at a time, and it reports when a limit is reached instead of skipping the rest silently. Signature reloads happen without a second copy of the database in memory, at the cost of a short pause in scanning. RabbitMail itself never unpacks attachments. It reads zip archives only from their central directory to find blocked file names. The only gzip data it decompresses comes from TLS reports, capped at their expanded size, and from logos embedded in BIMI certificates, capped at 64 KB.

Every container has a memory limit, so a bug or an attack that exhausts memory restarts that container instead of the host. A restart loses no accepted mail, because messages are confirmed to the sender only after they are stored.

Messages that are still arriving are held in memory until they are complete. All SMTP and IMAP connections draw from one shared budget, 512 MB by default, and a connection that would exceed it is told to retry later. Without it, a thousand connections each sending a message of the maximum size could use tens of gigabytes. Before an IMAP client signs in, literals are limited to 64 KB, so only authenticated users can upload a full-size message. An SMTP line without line breaks is consumed in 64 KB pieces instead of being buffered until a line break arrives. Edge servers apply the same rules with their own budget.

## Search and filter rules

Searching all mail in the web client makes the server decrypt the messages of a standard mailbox with its stored vault key, as IMAP search does. Each request examines at most about 2,000 messages or five seconds of work, one search per account runs at a time, and nothing it reads is kept or written anywhere after the request. The server cannot search a zero-access mailbox. The client searches its summaries instead, which it decrypts on the device.

Filter rules run on the server when a message is delivered and read its `From`, `To`, `Cc`, `Subject` and `List-Id` headers. The server already holds the whole message in plaintext at that moment to encrypt it, so this adds no new exposure, and the result only changes the folder and flags stored inside the encrypted message. The rules themselves are stored without vault encryption, so for a zero-access mailbox they reveal what the user sorts by, and the client says so.

## Forwarding and auto-replies

Forwarding and auto-replies run on the server after a message is stored. For a zero-access mailbox this means the server reads each new message once more in plaintext to forward it, at the same moment it already holds it for encryption, and stores the auto-reply subject and text without vault encryption. The client warns zero-access users about both before they turn them on.

A forwarding target must prove it agrees. The server sends it a random eight-digit code and keeps only a SHA-256 hash bound to the account and target. The code is valid for 24 hours, is locked after five wrong attempts, can be requested again only after two minutes, and the request endpoints are rate limited per address. A user cannot forward to their own mailbox. Forwarded mail and the confirmation message pass through the outbound queue and the send limits like any other outgoing message, and junk is never forwarded. Loops are stopped by a marker header and by refusing messages with more than 25 `Received` headers.

Forwarded mail uses the Sender Rewriting Scheme. The envelope sender becomes an address on the mailbox's domain that carries the original sender, the day it was made, and the first 30 bits of an HMAC-SHA-256 over both. The HMAC key is derived from the server credential key, so it needs no extra secret and is covered by the same backups. A rewritten address is accepted for 21 days and only with an empty envelope sender, which delivery reports use, so it cannot be used to relay ordinary mail. A valid report is relayed to the original sender with an empty envelope sender, counts against the forwarding mailbox's queue, and is never answered with another report, which prevents loops. Reports are accepted only for a domain where some mailbox has confirmed forwarding.

Auto-replies are sent at most once per sender every four days. The sender address is stored only as a SHA-256 hash in the reply log, and entries older than four days are deleted. No reply goes to automated or bulk mail as described in RFC 3834, to junk, or to mail that does not name the mailbox in `To` or `Cc`, so a forged sender cannot turn the server into a reflector for mail it never addressed to the mailbox. The reply subject is reduced to a single line before it is stored.
