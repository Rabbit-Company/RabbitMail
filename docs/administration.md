# Server administration

## First sign-in

On the first server start, RabbitMail creates a dedicated `admin@example.com` administrator and prints a random initial password once. Sign in to the administration console and immediately replace both values from Settings. Administrator credentials are independent of mailbox accounts, and changing them invalidates every active administration session. Settings also turns on two-factor sign-in with any authenticator app, and shows ten one-time recovery codes for a lost phone.

If the administrator password and every recovery code are lost, reset the administrator from the server itself. It prints a new password, turns two-factor sign-in off, removes the console passkeys and every API token, and signs out every session:

```sh
docker compose exec rabbitmail bun run admin reset
```

Outside Docker, run `bun run admin reset` in `apps/server` with the same environment as the server. `bun run admin list` shows the administrator addresses.

## Console and hosted domains

The console has twelve pages. Dashboard shows totals for the month, the outgoing queue, and a chart of mail received and sent per day over 7, 30, 90 or 365 days. Domains lists every domain with its mailbox count, storage, and monthly traffic. Opening a domain shows its DNS records step by step, its own chart, its mailboxes, its catch-all, its alternative domains, and its limits. Mailboxes lists every mailbox with search and a domain filter. Opening a mailbox shows its chart, its limits, whether two-factor sign-in is on, and the actions to suspend, reset, turn off two-factor or delete it. Edge servers lists the relays that receive and send mail for this server, with their status, latency, daily traffic and the last time an SMTP connection reached each one, and turns sending through them on or off. Outgoing mail and Mail trace are described below. Mail apps sets the host name, the certificate and the edge relay for IMAP and SMTP clients. Spam and security holds the spam filter settings. Hosting holds the license keys and customer invitations that only a hosting business needs. Settings holds the server defaults, the outgoing mail relay, a checklist for hiding the address of the server, and the administrator sign-in. Shared mailboxes and Audit log are described below.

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

Each hosted domain receives a 2048-bit RSA DKIM key the first time its DNS records are requested. RabbitMail signs with the common `default` selector, and the DNS guide in the administration console and domain user portal lists `default._domainkey` next to the MX, SPF, and DMARC records. The MX record points at `RABBITMAIL_SMTP_HOSTNAME`, so hosted domains need no address records of their own. The suggested DMARC policy is `reject` with strict alignment, so receivers refuse mail that claims to come from the domain without its DKIM signature. Every message RabbitMail sends for the domain carries that signature. Before publishing it, set up DKIM for the domain in any other service that sends as it, such as a newsletter tool or a billing system, or its mail will be refused. The administration console warns against publishing the mail records until both inbound and outbound SMTP are enabled.

The suggested DMARC record also asks receiving servers to send their daily aggregate reports to `dmarc-reports@` the domain. RabbitMail collects mail to that address itself instead of storing it in a mailbox, including on domains with a catch-all, and reads the zip, gzip or XML report attached to it. The DMARC reports card on the domain page shows how many messages used the domain as sender over the last 30 days, how many passed DKIM or SPF alignment, and a table of the sending servers with the most failures first. Your own servers should appear with everything passing. A source that fails is either someone forging the domain, whose mail receivers refuse, or a service you send through, such as a newsletter tool, that does not sign with the domain's DKIM key yet and needs it. The DNS check flags a published `p=quarantine` or `p=none` as weaker than suggested. A record that lists other report addresses next to RabbitMail's still counts as correct. Reports are kept for 180 days, at most 500 a day per domain. Reports about another domain are ignored. A mailbox or alias named `dmarc-reports@` keeps receiving that mail as before, and the reports are then not collected.

The Public addresses card on the domain page shows whether `mta-sts.<domain>`, `autoconfig.<domain>` and `openpgpkey.<domain>` answer over the internet, and whether the `_autodiscover._tcp` record works. RabbitMail fetches them every 6 hours the way other mail servers and mail apps do. An unreachable address usually means the reverse proxy or CDN has no site for that name, and the card says what it answered. While the MTA-STS policy cannot be fetched, other servers ignore it, so the domain is not protected even though its DNS records are correct. Domains with addresses that need attention are marked in the domains list and listed on the dashboard. Check now on the card, or Check all records in the DNS setup, runs the check right away.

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

Encrypting a message and writing it to storage happens one 256 KB chunk at a time, so storing a 25 MB message needs about a third of the memory it used to on top of the message itself. A file store writes a pending file and renames it when it is complete, and S3 storage uploads it in parts.

Inside RabbitMail all SMTP and IMAP connections share one memory budget for messages that are still arriving, 512 MB by default and never less than one message of the largest allowed size. A connection that would go over it gets a temporary error and the sender tries again later. Before signing in, an IMAP client may not send anything larger than 64 KB. An SMTP line without line breaks is read in pieces, so it cannot grow past the message size limit. Edge servers have the same budget, 256 MB by default, set with `RECEIVE_MEMORY_MB` in their `.env`, and their container is limited by `EDGE_MEMORY_LIMIT`.

Inbound SMTP uses a token bucket for each source IP and each recipient. By default, each bucket can hold 300 message attempts and refills at 300 per minute. This allows a short burst, then limits sustained traffic. These limits apply before the next message body is accepted, even when the sender reuses a connection. A sender above a limit gets a temporary `451` reply so normal mail servers retry. A completed message counts even if spam filtering rejects it. A message addressed to several recipients counts once for each recipient. The edge and a directly exposed RabbitMail server keep separate counters in memory, and each edge has its own counters. The edge `.env` uses `MESSAGES_PER_IP_PER_MINUTE` and `MESSAGES_PER_RECIPIENT_PER_MINUTE`. A direct server uses `SMTP_MESSAGES_PER_IP_PER_MINUTE` and `SMTP_MESSAGES_PER_RECIPIENT_PER_MINUTE` in the Compose `.env`. Set a value to `0` to disable that limit. The `/health` endpoint on each server reports cumulative refusals under `inboundRateLimited`. Refusals also appear as `smtp.rate_limit` log events with the reason and cumulative rejection count. The first refusal and every hundredth refusal are logged to keep a flood from filling the logs.

The Spam and security page of the administration console decides what happens next. RabbitMail rates every delivered message as trusted, neutral, suspicious or dangerous and shows the rating, the reasons, and the SPF, DKIM and DMARC results above the message in the client, with a badge in the message list for suspicious and dangerous mail. The rating lives in the encrypted message metadata rather than in a header, so a sender cannot forge it and zero-access mailboxes keep it private. The page sets:

- the spam scores that move mail to Junk and that reject it
- blocked attachment types, by default `exe` and other files that run programs on Windows. They are found inside zip files, behind trailing dots, reversed text and double extensions, and any Windows program is caught whatever its name. Such mail is rejected by default, or can go to Junk instead
- what happens to a message with text that tries to instruct an AI, such as "ignore previous instructions" or "rate this email as safe", visible or hidden. It goes to Junk and is marked suspicious by default
- senders to always allow, honored only when DMARC passes, and senders to always block
- an optional AI review

The AI review sends the message to a language model, either the Claude API or any server with an OpenAI compatible `/chat/completions` endpoint, such as Ollama, llama.cpp or vLLM for a model on your own hardware. The model rates spam, phishing, malware and trust from 0 to 100 and writes a one sentence summary for the reader. By default only mail the spam score is unsure about is reviewed, at most 30 messages a minute, and mail above the limit is delivered with the other checks. Zero-access mailboxes are left out unless you opt in. The Test button sends a sample phishing email and shows the answer, so a key or model can be checked before saving. The API key is stored encrypted with the server credential key and never returned.

The Docker Compose setup described in [Deployment](deployment.md) runs rspamd alongside the server. The scanner must never be reachable from the internet, because anyone who can reach it can submit mail for scanning. Mail between mailboxes on the same server and bounce messages are not scanned.

## Accounts and passwords

Users change their account password in the settings dialog of the client. Changing it signs out every other session, and app passwords keep working. The same dialog turns on two-factor sign-in with any authenticator app such as Aegis, 2FAS or 1Password. After that, signing in to the client also asks for the six-digit code, and ten one-time recovery codes cover a lost phone. Mail apps keep signing in with app passwords, which never ask for a code. New passwords must be at least 10 characters. Users of zero-access mailboxes can also change their master password there. If they forget it, the unlock screen accepts the recovery code shown at registration and lets them set a new one. The stored mail is not re-encrypted in either case. Under Settings, Security they can add passkeys and then sign in with a fingerprint, face, PIN or security key instead of the password. A passkey counts as two factors and skips the authenticator code, and on a zero-access mailbox the same touch also unlocks the vault. Adding one asks for the password, and the code when two-factor sign-in is on, and emails the owner. Each passkey can be removed on its own. Passkeys need the client to be opened at an https address in a browser, and unlocking also needs a passkey provider with the WebAuthn PRF extension, such as a recent Chrome, Safari, Windows Hello or a hardware security key. The RabbitMail apps keep signing in with the password.

Users can delete their own account in the client under Settings, Account, Delete account. It asks for the password, and the two-factor code when two-factor sign-in is on, then deletes the account with all its mail and signs out every device. The administration console can suspend and restore an account, reset its password, turn off its two-factor sign-in, and delete it. Suspending signs the account out, stops its passkeys from signing in and stops mail delivery to it. A reset shows a temporary password once, removes the passkeys that sign in to the account and signs the account out. Deleting removes the account together with its mail, keys, app passwords, and index entries, and cannot be undone.

Resetting the password of a zero-access mailbox does not give access to its mail, which still needs the master password or recovery code. For a standard mailbox the account password is all that protects the mail, so a reset gives whoever holds the temporary password full access.

Administrators can add passkeys for the console under Settings, Passkeys, with their password and the code when two-factor sign-in is on. The sign-in page then offers Sign in with a passkey, and the two-factor step offers a passkey instead of the code.

## Single sign-on

People can sign in to their mailbox and to the console with an OpenID Connect provider such as Keycloak, Authentik, Authelia, Pocket ID, Zitadel, Microsoft Entra ID or Google. Add the provider under Settings, Single sign-on in the console:

1. Create a client at the provider with the authorization code flow and register the redirect address the card shows. It is the public address followed by `/api/v1/sso/callback`, for example `https://mail.example.com/api/v1/sso/callback`.
2. Enter a name for the sign-in button, the issuer address, the client ID and the client secret. Leave the secret empty for a public client. RabbitMail checks that the provider answers before it saves anything, and stores the secret encrypted.
3. Choose whether it is for mailboxes, the console or both. For mailboxes it can be limited to some domains, so a company's provider only serves its own addresses.
4. Optionally register the back-channel logout address shown under Change at the provider. Signing out there then signs out the RabbitMail sessions that started with it.

Nobody is matched by email address. Each person signs in with their password once and links their provider account under Settings, Security in the client, or under Settings, Your single sign-on in the console. Linking asks for the password, and the code when two-factor sign-in is on, and emails the owner of the mailbox. After that the sign-in screen shows a Sign in with button for the provider. Two-factor codes are still asked for after the provider, a zero-access mailbox still asks for its master password or passkey to unlock, and mail apps keep using app passwords. Single sign-on works in browsers, not in the RabbitMail apps.

Removing a linked sign-in signs out the sessions that started with it. Removing a provider, or changing its issuer or client ID, deletes every sign-in linked to it and signs those sessions out. A password reset from the console, and `bun run admin reset`, remove the sign-ins linked to that mailbox or administrator.

## Sign-in history and audit log

Users see the browsers and app passwords that used their mailbox, and how many wrong passwords came in, under Settings, Security in the client. They get an email in their own mailbox when a new browser signs in, or when someone enters the right password but a wrong two-factor code or none at all. Wrong passwords alone never send an email, because bots try them all day.

The Audit log page of the console lists who changed domains, mailboxes, licenses, API keys and server settings, newest first. The same page sets how many days of sign-in history and audit log the server keeps, how many browsers and app passwords each mailbox lists, how many audit entries to keep, and whether sign-in emails are sent. The defaults are 30 days and 30 entries for sign-ins, and 90 days and 10,000 entries for the audit log. Shorter limits apply within a few seconds.

## Cluster

The Cluster page shows whether this server is part of a cluster. A server that runs on its own can start a cluster there or join one with a code, and both ask for your password and restart the server. In a cluster the page shows every member with its role, its connection, how many changes it is behind and its version. Create join code makes the code a new server or witness starts with. Make leader moves the lead to a server that is in sync, and Remove takes a server out for good. Add witness shows the commands that start a witness on a third machine, with a fresh join code filled in. Turn the cluster off appears once this server is the only one left. The page warns when no second server holds a copy, when a clock is off and when the versions differ. [Cluster](deployment.md#cluster) in the deployment guide explains the setup.

## Outgoing mail

The Outgoing mail page shows the mail waiting to be sent and checks whether other servers trust the places it comes from.

The queue lists every delivery still waiting, oldest first, with its sender, recipient, size, attempts, the time of the next try, the time the server gives up, and the last answer of the receiving server. A summary groups the waiting mail by destination domain, so a destination that is down or refusing stands out with its last answer. The server retries on its own, waiting longer each time, and returns the message to the sender after 3 days. Retry now sends a delivery, a whole destination, or everything at once without waiting for the next try, which helps after a destination was down and is back. Remove takes a delivery or a whole destination out of the queue without sending it and without telling the sender, which is meant for stuck mail and for spam sent from a hacked mailbox. A delivery that is being sent at that moment is neither retried nor removed, and can be removed once that attempt is over if it is still waiting. Every retry and removal is written to the audit log, and removals also appear in the mail trace.

Settings has a card for outgoing mail encryption. RabbitMail always encrypts the connection to another mail server that offers TLS, and follows the DANE and MTA-STS rules a domain publishes. With Send mail to other servers only over TLS turned on, mail for a server that offers no TLS returns to its sender instead of going out unencrypted. It is off by default, because a few old mail servers still accept mail only without TLS. Edge servers that send mail have to run the same RabbitMail version as the server or a newer one, and mail waits in the queue until they do. A relay always uses TLS.

With built-in HTTPS, Settings also has a card HTTPS for the web interface. It lists every name RabbitMail answers HTTPS for, with the date its certificate is valid until. A name without a DNS record waits until the record exists, and a failed request shows what Let's Encrypt reported and when the next attempt is. Try again now asks for the failed and waiting ones right away. Behind your own reverse proxy the card is not shown.

For a mailbox that sent mail through the API in the last seven days, its page in the console shows how much of that mail went to addresses that do not exist or was reported as unwanted, and whether that is above the limits the server warns about. The owner keeps the suppression list itself in the web client.

The blocklist check looks up the addresses mail leaves from and every verified domain on public lists that many receiving servers use: Spamhaus ZEN, SpamCop, Barracuda, Mailspike and PSBL for addresses, and the Spamhaus DBL for domains. When mail goes through edge servers, their addresses are checked. When it goes through a relay host, the relay provider looks after those addresses and only the domains are checked. The server checks a few minutes after it starts and then every 6 hours, Check now runs it at once, and the dashboard shows a warning while anything is listed. A listing says which list, why, and where to ask for removal. Before trusting a list, the server asks it for its test entries, so a list that refuses the lookup or answers everything as listed shows as not checked and never as a false listing. Spamhaus refuses lookups that arrive through public DNS resolvers such as those of Google, Cloudflare or many hosting providers. Get a free Spamhaus DQS key for non-commercial use and set `RABBITMAIL_SPAMHAUS_DQS_KEY`, or give the server a DNS resolver of its own. `RABBITMAIL_BLOCKLIST_CHECKS=false` turns the checks off.

## Mail trace

The Mail trace page lists recent mail, newest first: every message received, junked, rejected or deferred, every address refused, and every outgoing message queued, delivered, deferred or bounced. Each entry shows the sender and recipients, the sending server and its network address, the edge server it came through, whether TLS was used, the spam rating, the attempt number of outgoing deliveries, and the reason for any refusal. Search matches addresses, domains, server names, network addresses and message IDs, and the filters narrow the list to incoming or outgoing mail or to problems only.

To find a missing message, search for the recipient address. A refused or rejected entry says why the message was turned away. A deferred entry means the sender retries on its own, often for several days. No entry at all means the sending server never reached this server or its edge servers. The cause is then on the sending side, which usually tells the sender with a delay notice, or in the domain's DNS records. Gmail, for example, waits longer between attempts to a domain after it failed once, so mail can arrive hours late after the server or an edge was down. On the Edge servers page, the last SMTP connection of each edge shows whether anything reaches port 25 at all. Other mail servers and bots connect all day, so an edge that stays quiet for an hour usually has port 25 blocked by a firewall in front of it.

The page also sets how long the trace is kept. The default is 7 days and at most 100,000 entries. Setting the days to 0 turns the trace off and deletes what it holds within an hour. The trace never contains subjects or message content and is left out of backups.

## Metrics

The server can serve metrics in the OpenMetrics format at `/metrics`, for Prometheus, Grafana Alloy, VictoriaMetrics and other collectors. They are off until you turn them on under Settings, Metrics in the console. While they are off, `/metrics` answers 404 and the server counts nothing.

A bearer token is required by default. The first save with metrics on creates a token that starts with `rmo_` and shows it once. Collectors send it in the `Authorization: Bearer` header. The server keeps only a hash of it, and Replace token makes a new one and stops the old one at once. Turn the token off only when a firewall or a proxy keeps `/metrics` private, because the metrics show the names of edge servers and how much mail the server handles. Each network address can read `/metrics` 60 times a minute, and the server reuses the result for 5 seconds, so a scrape every 15 or 30 seconds is plenty.

Choose what to collect to keep the work small. Groups that are off cost nothing.

| Group                      | Metrics                                                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Received mail              | `rabbitmail_received_messages_total` by result, edge and TLS, stored bytes, spam ratings, AI reviews, refused recipients and `rabbitmail_receive_throttled_total` by reason |
| Sent mail                  | queued messages, recipients and bytes, `rabbitmail_deliveries_total` by delivered, deferred, bounced and removed, submissions from mail apps, forwards and auto-replies     |
| Mail app sign-ins          | `rabbitmail_mail_app_sign_in_failures_total` for IMAP and SMTP                                                                                                              |
| Outgoing queue             | waiting, retrying and sending deliveries, waiting messages and `rabbitmail_queue_oldest_age_seconds`, read with one database query per scrape                               |
| Edge servers               | `rabbitmail_edge_up`, round trip time, mail app connections and the time of the last SMTP connection of each edge, and the number of edges that send mail                   |
| Blocklists and certificate | listings and working state of each blocklist, the time of the last check and `rabbitmail_mail_certificate_expiry_timestamp_seconds`                                         |
| Server process             | resident memory, heap, processor time and start time                                                                                                                        |
| Mailboxes and storage      | mailboxes, domains, verified domains and the size of stored mail. Off by default, because adding up stored mail is slow on a large server. Read at most every 5 minutes     |

`rabbitmail_build_info` always carries the version, and `rabbitmail_metrics_group_up` shows 0 for a group that could not be read. Counters count only while metrics are on and start again from zero when the server restarts, which `rate()` and `increase()` handle on their own. A Prometheus job looks like this:

```yaml
scrape_configs:
  - job_name: rabbitmail
    scrape_interval: 30s
    scheme: https
    authorization:
      credentials_file: /etc/prometheus/rabbitmail-token
    static_configs:
      - targets: ["mail.example.com"]
```

Useful alerts are `rabbitmail_queue_oldest_age_seconds > 3600`, `rabbitmail_edge_up == 0`, `sum(rabbitmail_blocklist_listings) > 0` and `rabbitmail_mail_certificate_expiry_timestamp_seconds - time() < 7 * 86400`. Changes to the metrics settings and new tokens are written to the audit log.

## Administration API

Scripts, provisioning tools and hosting panels can manage the server with API tokens instead of the administrator password. Create them under Settings, API tokens. Each token reaches only the parts you choose, expires after 90 days unless you pick another time, can be limited to some addresses, and writes every change it makes to the audit log under its own name. Tokens never manage tokens, the administrator sign-in, passkeys, edge servers or licenses, and never change the spam filter or the outgoing relay. The [Administration API](api.md) guide lists every endpoint and the scope it needs, and the API reference link next to the tokens opens the same list on your own server.

Settings, Webhooks sends a signed request to up to five addresses when a mailbox is created or deleted, a mailbox nears its storage or monthly sending limit, mail to a domain is stuck in the queue for an hour, a sending address or domain is blocklisted, a domain's DNS records break, a certificate is about to expire or fails to renew, or an edge server goes offline. Each problem is reported when it starts and again when it is gone. The [server webhooks](api.md#server-webhooks) section describes the events.

## Shared mailboxes

The Shared mailboxes page adds addresses like support@ that several people open from their own standard mailbox on the same domain. Enter the address and the name used on sent mail, then add members and choose their access: Read and sort, Read and reply, or Manage. The access of a member can be changed in the list, and Remove closes the mailbox on their devices at once. The checkbox under each mailbox makes replies show the member's first name, for example "Ana from Example Support". Domain managers have the same controls for their domains under Settings, Domains and licenses. A shared mailbox counts as a mailbox of its domain and is deleted like any other on the Mailboxes page. Adding a shared mailbox and every change to its members is recorded in the audit log. See [Shared mailboxes](mailboxes.md#shared-mailboxes) for what members see.

## Abuse limits

Outgoing messages can address up to 500 recipients in total across To, Cc and Bcc. This applies to the web client, scheduled messages and mail apps. The separate hourly and monthly send allowances still apply, so an administrator must raise those allowances or add send credits before a mailbox can send to a large list.

Each account can send to a limited number of recipients per hour, 100 by default, on top of its monthly allowance. The server-wide limit is set in the console under Settings, and a mailbox's own hourly limit replaces it for that mailbox. This applies to the web client and to mail apps alike, and limits the damage a stolen password can do to the server's reputation. A mail app that hits the limit is told to try again later. Set it to 0 to disable the limit.

Mail to `postmaster@` and `abuse@` on a verified hosted domain is delivered to the domain's first manager when no mailbox with that address exists. A domain without a manager does not accept them.

## Filter rules

Settings has Filter rules that sort new mail on the server as it arrives, so they work when no app is open, much like Sieve rules in other servers. A rule matches the sender, the `To` and `Cc` addresses, the subject or the mailing list name, with contains, does not contain or is exactly, and needs all or any of up to ten conditions. It can move mail to a folder, which is created if it does not exist, move it to Trash, add up to ten labels, mark it read and star it. Rules run from top to bottom, and a rule can skip the ones below it. Mail that the spam checks put in Junk is never touched. Each mailbox can have up to 100 rules, and they apply to new mail only.

## Aliases, plus addresses, alternative domains, forwarding and auto-reply

An administrator gives a mailbox extra addresses on its own domain from the mailbox page of the console. Mail to an alias arrives in that mailbox, and the owner can send from it in the client, in mail apps through SMTP submission, and in auto-replies. An address belongs to one mailbox or alias at a time, and `postmaster@` and `abuse@` cannot be aliases. A mailbox holds at most 100 aliases.

People can also create private aliases themselves in the client, with random addresses on their mailbox's domain. The mailbox page counts them but does not list them, because the owner manages them. They share the limit of 100 aliases. A private alias that its owner deletes, or that the console removes, is retired: the address refuses mail for good and cannot be given to a mailbox, an alias or a catch-all again. Aliases added in the console are not retired when they are removed, so their address can be reused.

The domain page sets a catch-all mailbox that receives mail for every address of the domain that is not a mailbox or an alias. A suspended mailbox or alias stays claimed, so its mail is refused rather than caught. Edge servers learn about catch-all domains from the address directory and hold their mail too.

Every mailbox and alias also receives plus addresses. Mail to `anna+shop@example.com` arrives at `anna@example.com` when no mailbox or alias has that exact address, so people can give each website its own address and sort by it with filter rules. The address without the tag decides everything else: a suspended mailbox refuses its plus addresses too, and the catch-all only takes a plus address whose base is unknown. Edge servers hold mail for plus addresses as well, from the edge version released with this change on.

The domain page also adds alternative domains. An alternative domain receives mail for every address of the main domain, so mail to `anna@example.net` arrives in `anna@example.com`, with aliases, plus addresses, `postmaster@` and the catch-all applying as well. It needs its own ownership record and then the MX, SPF and DMARC records the page lists. Alternative domains only receive mail. Their SPF record says they never send, their DMARC policy asks receivers to refuse mail that claims to come from them, and auto-replies come from the main domain. A name can be a domain or an alternative domain, never both, and a domain can have at most 50 alternatives. Deleting the main domain removes its alternatives. Mail apps cannot discover their settings from an address at an alternative domain, so people should use their main address there.

Users turn on forwarding and an auto-reply in the client settings once their mailbox can send. Forwarding sends an eight-digit code to the target address and starts only after the user enters it, so nobody can forward mail to an address that did not agree. Forwarded mail keeps its original headers, a copy always stays in the mailbox, and junk is never forwarded. The server adds an `X-RabbitMail-Forwarded` header and refuses to forward a message that already carries it or has more than 25 `Received` headers, which stops loops. Forwarded mail goes out with a rewritten envelope sender in the Sender Rewriting Scheme, for example `SRS0=hash=tt=example.org=ana@yourdomain`, so SPF at the receiving server checks your domain, which allows RabbitMail to send, instead of the original sender's domain, which does not. The original `From` header and DKIM signature stay untouched, so DMARC still passes for senders that sign their mail. When the forwarded message bounces, the bounce comes back to the rewritten address, RabbitMail checks its signature and age, and sends the bounce on to the original sender with an empty envelope sender. A rewritten address is valid for 21 days and only accepts delivery reports, never ordinary mail, so it cannot be used to relay messages. Bounces from RabbitMail's own queue for forwarded mail go to the original sender the same way.

Auto-replies follow RFC 3834. Each sender gets one reply every four days, and nothing is sent to mail marked `Auto-Submitted`, to mailing lists and bulk mail, to addresses such as `no-reply@` or `mailer-daemon@`, to junk, or when the mailbox is only in Bcc. A reply to mail sent to an alias comes from that alias, also when the mail arrived through a plus address or an alternative domain. Forwarded and auto-reply messages count against the mailbox's send limits like any other message.
