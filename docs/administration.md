# Server administration

## First sign-in

On the first server start, RabbitMail creates a dedicated `admin@example.com` administrator and prints a random initial password once. Sign in to the administration console and immediately replace both values from Settings. Administrator credentials are independent of mailbox accounts, and changing them invalidates every active administration session. Settings also turns on two-factor sign-in with any authenticator app, and shows ten one-time recovery codes for a lost phone.

If the administrator password and every recovery code are lost, reset the administrator from the server itself. It prints a new password, turns two-factor sign-in off and signs out every session:

```sh
docker compose exec rabbitmail bun run admin reset
```

Outside Docker, run `bun run admin reset` in `apps/server` with the same environment as the server. `bun run admin list` shows the administrator addresses.

## Console and hosted domains

The console has eight pages. Dashboard shows totals for the month, the outgoing queue, and a chart of mail received and sent per day over 7, 30, 90 or 365 days. Domains lists every domain with its mailbox count, storage, and monthly traffic. Opening a domain shows its DNS records step by step, its own chart, its mailboxes, its catch-all, its alternative domains, and its limits. Mailboxes lists every mailbox with search and a domain filter. Opening a mailbox shows its chart, its limits, whether two-factor sign-in is on, and the actions to suspend, reset, turn off two-factor or delete it. Edge servers lists the relays that receive and send mail for this server, with their status, latency and daily traffic, and turns sending through them on or off. Mail apps sets the host name, the certificate and the edge relay for IMAP and SMTP clients. Spam and security holds the spam filter settings. Hosting holds the license keys and customer invitations that only a hosting business needs. Settings holds the server defaults, a checklist for hiding the address of the server, and the administrator sign-in.

Add mailbox creates a mailbox on any domain added to the server. A standard mailbox is ready immediately with the password the administrator chooses. A zero-access mailbox produces a one-time invitation code instead, because its owner must create the master password, vault keys, and recovery code in the RabbitMail client. Both kinds join their domain, count against its mailbox limit, and receive mail at once. Invitation secrets are stored as SHA-256 digests and are returned only at creation. Unused invitations can be cancelled.

Every mailbox can have its own storage limit, monthly send limit, and hourly send limit. An empty limit falls back to the default. For a mailbox in a domain the defaults are the domain's shared storage and monthly allowance and the server's hourly limit. Every operation must fit both the mailbox's own limit and the domain's shared one.

The charts count each message stored in a mailbox as received, including junk, and each accepted recipient of a sent message as sent. These counts are kept for 400 days and deleted with their mailbox. A domain can be deleted once it has no mailboxes.

Registration is invite-only unless open registration is enabled from Settings in the administration console.

New installations begin with 1 GiB of storage per account, 100 included monthly sends, and invite-only registration. The administrator creates the first invitations in the console, or turns open registration on in Settings. Change these values from Settings in the console. Saved values are stored in the database. Send events count accepted recipients rather than messages.

Storage admission and outgoing send allowances use database reservations. Accounts attached to a hosted domain share that domain's storage and monthly send pools. Concurrent work counts against the same limit before blob storage or SMTP delivery begins. Failed SMTP attempts release their reservations and partial delivery consumes only accepted recipients. Included monthly sends are always reserved before permanent paid send credits.

Domain ownership and commercial licenses are separate. A one-time `rmd_` domain manager invitation grants one matching-domain account management access to a hosted domain. A customer can enter it while creating the first mailbox or accept it later from the user portal. That mailbox becomes the domain manager and can create more mailbox accounts inside the domain until its account limit is reached. Every mailbox has an independent login and encrypted vault.

Commercial `rml_` license keys are not tied to a domain. A storage key adds its configured number of decimal megabytes for a configured number of days beginning at redemption. A send key adds a permanent consumable number of accepted-recipient credits. The administrator can generate up to 1000 unique keys in one batch for store inventory. A key redeemed by a standalone account applies to that account. A key redeemed by an account attached to a hosted domain applies to the shared domain pool. Only SHA-256 key digests are stored and plain-text secrets are returned only when generated.

The settings button in the regular client opens the domain user portal. A domain manager can see shared storage and monthly send usage, create one-time `rmm_` mailbox invitations, revoke unused invitations, suspend or restore non-manager mailboxes, and assign optional storage and monthly send ceilings to each mailbox. Limits can be attached to an invitation and follow the account through registration. A blank mailbox limit means the account uses the shared domain allowance. Every operation must fit both the mailbox ceiling, when set, and the shared domain ceiling. Invitations reserve mailbox slots while active. The invited user creates both passwords and the vault locally, so the domain manager never handles that mailbox's master password or private vault key. Suspending a mailbox immediately invalidates its active server sessions.

Infrastructure configuration remains deployment-managed. Database URLs, storage drivers and credentials, credential encryption keys, bind addresses, cookie security, and allowed browser origins are required before the HTTP server and database can start. Moving those values into the console would either expose secrets or require an unsafe live storage migration.

Domain setup verifies ownership and feeds verified hosted mailboxes into the native inbound SMTP listener. Enable it with `RABBITMAIL_SMTP_ENABLED=true`. The listener uses Bun's native TCP server, rejects relaying, enforces message and recipient limits, accepts mail only for enabled accounts on verified domains, and encrypts every accepted message immediately with the recipient vault's public ingestion key. Exact delivery retries are deduplicated before storage. The listener defaults to port 2525 and remains disabled unless explicitly enabled.

The domain page can check one suggested DNS record or all records at once. It compares public A, AAAA, MX, TXT, CNAME, and SRV answers with the values shown in the setup table. A different value may still be valid for a custom setup. If a DNS proxy hides a CNAME, RabbitMail reports that the name resolves but cannot confirm the alias or its HTTPS route from DNS alone.

The inbound listener offers STARTTLS with the automatic certificate from the Mail apps page. To use your own certificate instead, set `RABBITMAIL_SMTP_TLS_CERT_PATH` and `RABBITMAIL_SMTP_TLS_KEY_PATH` to PEM files. Both must be set together. The files are read again every minute, so a renewed certificate is used without a restart. Without any certificate the listener accepts only unencrypted delivery.

Incoming DANE is optional. On each domain page, turn on checks for each MX host and copy the TLSA record shown from the live SMTP certificate. The console verifies DNSSEC on the MX and TLSA answers when `RABBITMAIL_DNSSEC_RESOLVER` is configured. Each edge reports its own SMTP key, so edge and direct MX hosts can have different TLSA records. RabbitMail Edge keeps the same SMTP key on routine automatic certificate renewals when DNS automation is off. When Cloudflare or RFC 2136 DNS updates are configured for RabbitMail's automatic certificate, the page shows that DNS is managed and reports renewal progress. Certificate files still need their own DNS update process. See [transport security setup](deployment.md#transport-security-and-mail-app-setup).

Native outbound delivery is enabled with `RABBITMAIL_SMTP_OUTBOUND_ENABLED=true`. An enabled mailbox on a verified hosted domain can then send from its own address through the compose window without configuring an external provider. RabbitMail signs each message with the domain's DKIM key, queues it, looks up the recipient domain's MX records, and delivers over port 25 with opportunistic STARTTLS. Temporary failures are retried with increasing delays for up to three days. A refused or expired recipient produces a bounce message in the sender's inbox. Recipients on domains hosted by the same server are stored directly without leaving it. Queued recipients count against the send allowance when the message is queued, and later bounces are not refunded.

`RABBITMAIL_SMTP_HOSTNAME` is the name RabbitMail announces to other mail servers. For outbound mail to be accepted it must resolve to the server's public address, and reverse DNS for that address must point back to it.

Each hosted domain receives a 2048-bit RSA DKIM key the first time its DNS records are requested. RabbitMail signs with the common `default` selector, and the DNS guide in the administration console and domain user portal lists `default._domainkey` next to the MX, SPF, and DMARC records. The MX record points at `RABBITMAIL_SMTP_HOSTNAME`, so hosted domains need no address records of their own. The suggested DMARC policy is `quarantine`, to be tightened to `reject` once delivery is confirmed. The administration console warns against publishing the mail records until both inbound and outbound SMTP are enabled.

When upgrading a domain that already signs with a dated `rmYYYYMM` selector, copy that selector's existing TXT value to `default._domainkey` before updating RabbitMail. The signing key stays the same, but RabbitMail starts signing new messages with `s=default` after the upgrade. Keep the old TXT record published so previously sent messages can still verify. A scanner that guesses a selector can report DKIM missing even when it is working. Check a sent message's `DKIM-Signature` `s=` value and the matching TXT record under `_domainkey` for the actual result.

## Spam filtering and virus scanning

Spam filtering and SPF, DKIM, and DMARC verification of inbound mail are delegated to an [rspamd](https://rspamd.com) sidecar. Set `RABBITMAIL_RSPAMD_URL` to the address of the rspamd scanner, for example `http://127.0.0.1:11333`, and `RABBITMAIL_RSPAMD_PASSWORD` when the scanner requires one. Every message received by the inbound listener is scanned before it is stored. A rejected message is refused during the SMTP session, a greylisted one is deferred, and a message rspamd marks as spam is stored in the Junk folder. The headers rspamd adds, such as `Authentication-Results` and `X-Spam-Status`, are kept on the stored message. When rspamd cannot be reached, mail is deferred so the sender retries. Set `RABBITMAIL_RSPAMD_ON_ERROR=accept` to store it unscanned instead. Without `RABBITMAIL_RSPAMD_URL` there is no spam score and no sender authentication check, although the checks below still run.

### Virus scanning

ClamAV is optional because it needs about 1.5 GB of memory for its signatures. To turn it on with the release Compose file, set `COMPOSE_PROFILES=antivirus` in `.env`, then run `docker compose up -d`. To turn it off, stop ClamAV with `docker compose --profile antivirus rm -sf clamav`, clear `COMPOSE_PROFILES`, and run `docker compose up -d` again. The ClamAV container downloads its signatures over HTTPS, so it also needs outgoing port 443, and the first download takes a few minutes. Mail that arrives meanwhile is deferred and retried by the sender.

rspamd hands every attachment and every text part to ClamAV, but not images. RabbitMail then decides:

- a message with a virus is refused during the SMTP session, so the sender gets the bounce
- a message ClamAV could not fully check, such as a password protected archive or an archive that unpacks into too much data, too many files or too many levels, goes to Junk with an `X-Virus-Status` header that says why
- when ClamAV does not answer, the message is deferred like any other scanner failure, or accepted with an `X-Virus-Status: Unknown` header when `RABBITMAIL_RSPAMD_ON_ERROR=accept`

ClamAV runs with tight limits against zip bombs. It unpacks at most 100 MB per message part, 30 MB per file, 2000 files and 10 nested levels, stops after 20 seconds, and reports anything over these limits instead of scanning on. These limits are included in the published ClamAV image. Parts larger than 32 MB are not scanned, which only matters if you raise the message size limit above that.

### Memory limits

Every container in the server `docker-compose.yml` has a memory limit, set with `RABBITMAIL_MEMORY_LIMIT`, `RSPAMD_MEMORY_LIMIT`, `CLAMAV_MEMORY_LIMIT` and the defaults in the file. A container that reaches its limit is restarted instead of taking the host down. No mail is lost that way, because RabbitMail only confirms a message after it is stored, so the sender retries anything that was in flight.

Inside RabbitMail all SMTP and IMAP connections share one memory budget for messages that are still arriving, 512 MB by default and never less than one message of the largest allowed size. A connection that would go over it gets a temporary error and the sender tries again later. Before signing in, an IMAP client may not send anything larger than 64 KB. An SMTP line without line breaks is read in pieces, so it cannot grow past the message size limit. Edge servers have the same budget, 256 MB by default, set with `RECEIVE_MEMORY_MB` in their `.env`, and their container is limited by `EDGE_MEMORY_LIMIT`.

The Spam and security page of the administration console decides what happens next. RabbitMail rates every delivered message as trusted, neutral, suspicious or dangerous and shows the rating, the reasons, and the SPF, DKIM and DMARC results above the message in the client, with a badge in the message list for suspicious and dangerous mail. The rating lives in the encrypted message metadata rather than in a header, so a sender cannot forge it and zero-access mailboxes keep it private. The page sets:

- the spam scores that move mail to Junk and that reject it
- blocked attachment types, by default `exe` and other files that run programs on Windows. They are found inside zip files, behind trailing dots, reversed text and double extensions, and any Windows program is caught whatever its name. Such mail is rejected by default, or can go to Junk instead
- what happens to a message with text that tries to instruct an AI, such as "ignore previous instructions" or "rate this email as safe", visible or hidden. It goes to Junk and is marked suspicious by default
- senders to always allow, honored only when DMARC passes, and senders to always block
- an optional AI review

The AI review sends the message to a language model, either the Claude API or any server with an OpenAI compatible `/chat/completions` endpoint, such as Ollama, llama.cpp or vLLM for a model on your own hardware. The model rates spam, phishing, malware and trust from 0 to 100 and writes a one sentence summary for the reader. By default only mail the spam score is unsure about is reviewed, at most 30 messages a minute, and mail above the limit is delivered with the other checks. Zero-access mailboxes are left out unless you opt in. The Test button sends a sample phishing email and shows the answer, so a key or model can be checked before saving. The API key is stored encrypted with the server credential key and never returned.

The Docker Compose setup described in [Deployment](deployment.md) runs rspamd alongside the server. The scanner must never be reachable from the internet, because anyone who can reach it can submit mail for scanning. Mail between mailboxes on the same server and bounce messages are not scanned.

## Accounts and passwords

Users change their account password in the settings dialog of the client. Changing it signs out every other session, and app passwords keep working. The same dialog turns on two-factor sign-in with any authenticator app such as Aegis, 2FAS or 1Password. After that, signing in to the client also asks for the six-digit code, and ten one-time recovery codes cover a lost phone. Mail apps keep signing in with app passwords, which never ask for a code. New passwords must be at least 10 characters. Users of zero-access mailboxes can also change their master password there. If they forget it, the unlock screen accepts the recovery code shown at registration and lets them set a new one. The stored mail is not re-encrypted in either case. On devices they trust they can add a passkey in the same dialog and then unlock with a fingerprint, face or PIN instead of the master password. Each passkey can be removed on its own. This needs a passkey provider with the WebAuthn PRF extension, such as a recent Chrome, Safari, Windows Hello or a hardware security key, and the client must be served over HTTPS.

The administration console can suspend and restore an account, reset its password, turn off its two-factor sign-in, and delete it. Suspending signs the account out and stops mail delivery to it. A reset shows a temporary password once and signs the account out. Deleting removes the account together with its mail, keys, app passwords, and index entries, and cannot be undone. The API also lets users delete their own account with their password, although the client has no button for it yet.

Resetting the password of a zero-access mailbox does not give access to its mail, which still needs the master password or recovery code. For a standard mailbox the account password is all that protects the mail, so a reset gives whoever holds the temporary password full access.

## Abuse limits

Each account can send to a limited number of recipients per hour, 100 by default, on top of its monthly allowance. The server-wide limit is set in the console under Settings, and a mailbox's own hourly limit replaces it for that mailbox. This applies to the web client and to mail apps alike, and limits the damage a stolen password can do to the server's reputation. A mail app that hits the limit is told to try again later. Set it to 0 to disable the limit.

Mail to `postmaster@` and `abuse@` on a verified hosted domain is delivered to the domain's first manager when no mailbox with that address exists. A domain without a manager does not accept them.

## Filter rules

Settings has Filter rules that sort new mail on the server as it arrives, so they work when no app is open, much like Sieve rules in other servers. A rule matches the sender, the `To` and `Cc` addresses, the subject or the mailing list name, with contains, does not contain or is exactly, and needs all or any of up to ten conditions. It can move mail to a folder, which is created if it does not exist, move it to Trash, mark it read and star it. Rules run from top to bottom, and a rule can skip the ones below it. Mail that the spam checks put in Junk is never touched. Each mailbox can have up to 100 rules, and they apply to new mail only.

## Aliases, plus addresses, alternative domains, forwarding and auto-reply

An administrator gives a mailbox extra addresses on its own domain from the mailbox page of the console. Mail to an alias arrives in that mailbox, and the owner can send from it in the client, in mail apps through SMTP submission, and in auto-replies. An address belongs to one mailbox or alias at a time, and `postmaster@` and `abuse@` cannot be aliases. A mailbox holds at most 100 aliases.

The domain page sets a catch-all mailbox that receives mail for every address of the domain that is not a mailbox or an alias. A suspended mailbox or alias stays claimed, so its mail is refused rather than caught. Edge servers learn about catch-all domains from the address directory and hold their mail too.

Every mailbox and alias also receives plus addresses. Mail to `anna+shop@example.com` arrives at `anna@example.com` when no mailbox or alias has that exact address, so people can give each website its own address and sort by it with filter rules. The address without the tag decides everything else: a suspended mailbox refuses its plus addresses too, and the catch-all only takes a plus address whose base is unknown. Edge servers hold mail for plus addresses as well, from the edge version released with this change on.

The domain page also adds alternative domains. An alternative domain receives mail for every address of the main domain, so mail to `anna@example.net` arrives in `anna@example.com`, with aliases, plus addresses, `postmaster@` and the catch-all applying as well. It needs its own ownership record and then the MX, SPF and DMARC records the page lists. Alternative domains only receive mail. Their SPF record says they never send, their DMARC policy asks receivers to refuse mail that claims to come from them, and auto-replies come from the main domain. A name can be a domain or an alternative domain, never both, and a domain can have at most 50 alternatives. Deleting the main domain removes its alternatives. Mail apps cannot discover their settings from an address at an alternative domain, so people should use their main address there.

Users turn on forwarding and an auto-reply in the client settings once their mailbox can send. Forwarding sends an eight-digit code to the target address and starts only after the user enters it, so nobody can forward mail to an address that did not agree. Forwarded mail keeps its original headers, a copy always stays in the mailbox, and junk is never forwarded. The server adds an `X-RabbitMail-Forwarded` header and refuses to forward a message that already carries it or has more than 25 `Received` headers, which stops loops. Forwarded mail goes out with a rewritten envelope sender in the Sender Rewriting Scheme, for example `SRS0=hash=tt=example.org=ana@yourdomain`, so SPF at the receiving server checks your domain, which allows RabbitMail to send, instead of the original sender's domain, which does not. The original `From` header and DKIM signature stay untouched, so DMARC still passes for senders that sign their mail. When the forwarded message bounces, the bounce comes back to the rewritten address, RabbitMail checks its signature and age, and sends the bounce on to the original sender with an empty envelope sender. A rewritten address is valid for 21 days and only accepts delivery reports, never ordinary mail, so it cannot be used to relay messages. Bounces from RabbitMail's own queue for forwarded mail go to the original sender the same way.

Auto-replies follow RFC 3834. Each sender gets one reply every four days, and nothing is sent to mail marked `Auto-Submitted`, to mailing lists and bulk mail, to addresses such as `no-reply@` or `mailer-daemon@`, to junk, or when the mailbox is only in Bcc. A reply to mail sent to an alias comes from that alias, also when the mail arrived through a plus address or an alternative domain. Forwarded and auto-reply messages count against the mailbox's send limits like any other message.
