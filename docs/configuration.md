# Configuration

Most settings are in the administration console and apply within a few seconds, without a restart. Settings has:

- storage per account and included monthly sends
- recipients per account per hour
- the largest message accepted, which applies to inbound mail, mail apps, and synchronized provider accounts
- how many days of mail a text search from a mail app covers
- whether registration needs an invitation
- whether sender logos and Gravatar pictures are looked up

Mail apps has:

- the host name that mail apps connect to
- whether mail apps can connect through the edge servers
- the automatic certificate and the email address for problems with it

Everything the server needs before it can start, or that decides what the network may reach, stays in the environment. The Docker setup needs only a few of these, which the [deployment guide](deployment.md#settings-in-env) explains. The full set for the server itself is below, and every entry is optional.

| Variable                                                                                                                      | Default                          | Purpose                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `RABBITMAIL_HOST`, `RABBITMAIL_PORT`                                                                                          | `127.0.0.1`, `3000`              | Address of the web API and bundled web apps                                                                       |
| `RABBITMAIL_DATABASE_URL`                                                                                                     | `sqlite://./data/rabbitmail.db`  | Database                                                                                                          |
| `RABBITMAIL_STORAGE_DRIVER`                                                                                                   | `filesystem`                     | `filesystem` or `s3`                                                                                              |
| `RABBITMAIL_STORAGE_PATH`                                                                                                     | `./data/blobs`                   | Blob directory for the filesystem driver                                                                          |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN`                       | none                             | Bucket for the S3 driver                                                                                          |
| `RABBITMAIL_CREDENTIAL_KEY`                                                                                                   | none                             | Server encryption key, 32 bytes as unpadded Base64URL                                                             |
| `RABBITMAIL_CREDENTIAL_KEY_PATH`                                                                                              | `./data/credential.key`          | Where the key is created when none is given                                                                       |
| `RABBITMAIL_CLIENT_DIR`, `RABBITMAIL_ADMIN_DIR`                                                                               | none                             | Built web apps for the server to serve                                                                            |
| `RABBITMAIL_ALLOWED_ORIGINS`                                                                                                  | local development addresses      | Other web origins allowed to call the API. Requests from the server's own address are always allowed              |
| `RABBITMAIL_COOKIE_SECURE`, `RABBITMAIL_COOKIE_SAME_SITE`                                                                     | `false`, `Lax`                   | Session cookie flags                                                                                              |
| `RABBITMAIL_TRUSTED_PROXIES`                                                                                                  | none                             | Reverse proxies whose `X-Forwarded-For` is trusted                                                                |
| `RABBITMAIL_CREDENTIAL_RATE_LIMIT`                                                                                            | `10`                             | Sign-in, registration and password attempts allowed per client IP in each window                                  |
| `RABBITMAIL_CREDENTIAL_RATE_WINDOW`                                                                                           | `900`                            | Length of that window in seconds                                                                                  |
| `RABBITMAIL_TURNSTILE_SITE_KEY`                                                                                               | none                             | Cloudflare Turnstile site key. Set it together with the secret key to require a check on sign-in and registration |
| `RABBITMAIL_TURNSTILE_SECRET_KEY`                                                                                             | none                             | Cloudflare Turnstile secret key that the server uses to verify each check                                         |
| `RABBITMAIL_PROXY_PROTOCOL_TRUSTED`                                                                                           | none                             | Load balancers that send the PROXY protocol on mail ports                                                         |
| `RABBITMAIL_PUBLIC_URL`                                                                                                       | `https://` and the mail hostname | Address of the web client in links to password-protected messages                                                 |
| `RABBITMAIL_SMTP_HOSTNAME`                                                                                                    | `localhost`                      | Public mail hostname                                                                                              |
| `RABBITMAIL_SMTP_TLS_CERT_PATH`, `RABBITMAIL_SMTP_TLS_KEY_PATH`                                                               | none                             | Your own certificate for SMTP and IMAP, used while the automatic certificate is off                               |
| `RABBITMAIL_SMTP_ENABLED`, `RABBITMAIL_SMTP_HOST`, `RABBITMAIL_SMTP_PORT`                                                     | `false`, `0.0.0.0`, `2525`       | Inbound SMTP                                                                                                      |
| `RABBITMAIL_SMTP_OUTBOUND_ENABLED`, `RABBITMAIL_SMTP_OUTBOUND_PORT`                                                           | `false`, `25`                    | Outbound delivery                                                                                                 |
| `RABBITMAIL_SMTP_SUBMISSION_ENABLED`, `RABBITMAIL_SMTP_SUBMISSION_HOST`, `RABBITMAIL_SMTP_SUBMISSION_PORT`                    | `false`, `0.0.0.0`, `587`        | Sending from mail apps                                                                                            |
| `RABBITMAIL_IMAP_ENABLED`, `RABBITMAIL_IMAP_HOST`, `RABBITMAIL_IMAP_PORT`                                                     | `false`, `0.0.0.0`, `993`        | IMAP for mail apps                                                                                                |
| `RABBITMAIL_SMTP_SUBMISSION_TLS_PORT`, `RABBITMAIL_SMTP_SUBMISSION_TLS_PUBLIC_PORT`                                           | none, the listening port         | Sending from mail apps with TLS from the first byte, usually port 465                                             |
| `RABBITMAIL_IMAP_PUBLIC_PORT`, `RABBITMAIL_SMTP_SUBMISSION_PUBLIC_PORT`                                                       | the listening ports              | Ports that mail apps connect to, when a firewall or container maps them to other ports                            |
| `RABBITMAIL_SMTP_MAX_RECIPIENTS`                                                                                              | `50`                             | Recipients per inbound message                                                                                    |
| `RABBITMAIL_SMTP_MAX_CONNECTIONS`, `RABBITMAIL_SMTP_MAX_CONNECTIONS_PER_IP`                                                   | `1000`, `20`                     | Concurrent SMTP connections                                                                                       |
| `RABBITMAIL_SMTP_MESSAGES_PER_IP_PER_MINUTE`, `RABBITMAIL_SMTP_MESSAGES_PER_RECIPIENT_PER_MINUTE`                             | `300`, `300`                     | Inbound message attempts allowed per source IP and per recipient on this server. Set either to `0` to disable it  |
| `RABBITMAIL_RECEIVE_MEMORY_MB`                                                                                                | `512`                            | Memory for messages being received over SMTP and IMAP at the same time                                            |
| `RABBITMAIL_RSPAMD_URL`, `RABBITMAIL_RSPAMD_PASSWORD`, `RABBITMAIL_RSPAMD_TIMEOUT_MS`, `RABBITMAIL_RSPAMD_ON_ERROR`           | none, none, `15000`, `tempfail`  | Spam filter                                                                                                       |
| `RABBITMAIL_DNSSEC_RESOLVER`                                                                                                  | none                             | Validating DNS resolver for DANE, as `host` or `host:port`                                                        |
| `RABBITMAIL_DANE_DNS_PROVIDER`                                                                                                | none                             | `cloudflare` or `rfc2136` for automatic SMTP TLSA updates during certificate renewal                              |
| `RABBITMAIL_DANE_CLOUDFLARE_ZONE_ID`, `RABBITMAIL_DANE_CLOUDFLARE_API_TOKEN`                                                  | none                             | Cloudflare zone and scoped DNS API token                                                                          |
| `RABBITMAIL_DANE_RFC2136_SERVER`, `RABBITMAIL_DANE_RFC2136_ZONE`, `RABBITMAIL_DANE_RFC2136_KEY_FILE`                          | none                             | RFC 2136 server, zone and absolute path to the TSIG key file                                                      |
| `RABBITMAIL_ALLOW_PRIVATE_MAIL_SERVERS`                                                                                       | `false`                          | Allow connections to mail servers on private networks                                                             |
| `RABBITMAIL_MAIL_SYNC_INITIAL_LIMIT`                                                                                          | `25`                             | Messages imported on the first sync of a provider account                                                         |
| `RABBITMAIL_MAIL_PUBLIC_IPV4`, `RABBITMAIL_MAIL_PUBLIC_IPV6`                                                                  | none                             | Addresses for the DNS guide when no mail hostname is set                                                          |
| `RABBITMAIL_ACME_DIRECTORY`, `RABBITMAIL_ACME_CA_PATH`                                                                        | Let's Encrypt, none              | Another certificate authority for the automatic certificate, and the root certificate to trust for it             |
| `RABBITMAIL_SEND_HOURLY_LIMIT`, `RABBITMAIL_SMTP_MAX_MESSAGE_BYTES`, `RABBITMAIL_IMAP_SEARCH_DAYS`, `RABBITMAIL_SENDER_ICONS` | `100`, `33554432`, `365`, `true` | Starting values for the matching console settings. A value saved in the console wins                              |

An edge uses the same DANE DNS settings with the `RABBITMAIL_EDGE_` prefix. For example, set `RABBITMAIL_EDGE_DANE_DNS_PROVIDER` and `RABBITMAIL_EDGE_DNSSEC_RESOLVER` on each edge that should update its own TLSA record. With DNS automation off, RabbitMail Edge reuses its SMTP key for routine automatic certificate renewals, keeping the `3 1 1` TLSA value stable. With DNS automation on, it rotates the key after publishing and verifying the new TLSA record. Certificate files remain under the control of the process that provides them.

## Storage and connection defaults

Blob keys include a derived server-account namespace, so matching mail account addresses and message identifiers cannot collide across RabbitMail users. The database stores an object index while ciphertext remains in the configured filesystem, NFS, or S3-compatible blob store.

The default server listens on `127.0.0.1:3000`, stores account records in `./data/rabbitmail.db`, and stores encrypted blobs under `./data/blobs`.

When `RABBITMAIL_CREDENTIAL_KEY` is empty, the server creates a credential encryption key at `./data/credential.key`. Back up this file separately from the database. Losing it makes stored IMAP and SMTP credentials unusable. Every server instance connected to the same database must use the same key. Production and clustered deployments should provide the same 32-byte unpadded Base64URL key through `RABBITMAIL_CREDENTIAL_KEY`.

Connection tests reject loopback, private, link-local, and local hostnames by default. Set `RABBITMAIL_ALLOW_PRIVATE_MAIL_SERVERS=true` only when the deployment intentionally connects to trusted mail servers on a private network.

`RABBITMAIL_MAIL_SYNC_INITIAL_LIMIT` controls how many recent INBOX messages are imported during the first synchronization, 25 by default. Messages larger than the console's message size setting are skipped before encrypted storage.

Copy `.env.example` to `.env` to configure another address, a Bun SQL supported database, or an S3-compatible provider. SQLite database files should remain on local storage rather than NFS. Blob files may use a mounted NFS path.
