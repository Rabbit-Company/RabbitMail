# RabbitMail

RabbitMail is a self-hosted mail service with a web client, desktop and Android apps, and a separate administration console. It can host mailboxes, connect to existing mail providers, and serve calendars and contacts through CalDAV and CardDAV.

## What you can do

- Read and send mail in a browser or in the apps for Linux, Windows, macOS, and Android.
- Host mailboxes on your own domains, or connect an existing IMAP and SMTP account.
- Use a standard mailbox from other mail apps through IMAP and SMTP submission or through JMAP.
- Use the desktop and Android apps on their own with any IMAP and SMTP or JMAP server and with CalDAV and CardDAV or contacts and calendars over JMAP, such as Gmail, Fastmail, Stalwart or Mailu.
- Choose a zero-access mailbox when only your devices should hold the mail vault key.
- Manage domains, mailboxes, limits, and spam settings in the administration console.
- Use RabbitMail calendars in the clients or connect them to other apps through CalDAV or JMAP. Existing CalDAV calendars can also be connected to RabbitMail.
- Invite guests to events by email, see their answers on the event, and accept or decline the invitations you receive.
- Keep an address book in the clients and use it on phones and in other apps through CardDAV or JMAP.
- Run an edge server on a VPS when the main server cannot receive mail directly on port 25, or to hide its address from mail servers and mail apps.
- Run several servers as a cluster that keeps a full copy of everything on each one and moves to another server within seconds when one stops. The console turns it on, and a new server joins with one code.
- Send outgoing mail through an SMTP relay when port 25 is blocked or the server address has no sending reputation.
- Sign in to mailboxes and the administration console with a passkey, which also unlocks a zero-access mailbox in the same touch, or use two-factor codes.
- Sign in with your organization's account through OpenID Connect single sign-on, such as Keycloak, Authentik, Authelia, Entra ID or Google. Zero-access mailboxes still unlock with the master password.
- See recent sign-ins and failed attempts, get an email when a new browser signs in, and give administrators an audit log, all kept only as long as the administrator sets.
- Share addresses like support@ between several people on standard mailboxes, with shared read status and drafts, three levels of access and a note of who replied.
- Snooze messages until a set time, and get a sent message back at the top of the Inbox when nobody replies by a date.
- Send mail from scripts, websites, and servers with one HTTPS request and an API key, now or at a scheduled time, and follow delivery through the API or signed webhooks. Apps written for Resend can send through it by changing the API address.
- See which servers send mail as your domain in daily DMARC reports, collected by the server and charted in the administration console.
- Find out what happened to a missing message in the mail trace, which lists recent mail received, refused, deferred and sent without storing its content.
- See the outgoing queue by destination, retry or remove stuck mail, and get warned when a sending address or domain lands on a blocklist such as Spamhaus or SpamCop.
- Watch the server in Prometheus or Grafana through OpenMetrics at `/metrics`, off by default, protected by a bearer token and limited to the groups you choose.

Standard and zero-access mailboxes have different tradeoffs. Read [Mailbox types](docs/mailboxes.md#mailbox-types) and the [security model](docs/security.md) before choosing one.

## Get started

For direct mail delivery, the server needs a mail hostname, DNS records, and a public address for the mail and web ports. RabbitMail gets its own HTTPS certificates, or runs behind your reverse proxy. An edge server can receive mail when the main server has no public mail port. RabbitMail can get its own certificate for SMTP and IMAP. The [deployment guide](docs/deployment.md) explains the network setup, including a home server behind edge servers and Cloudflare.

Download `rabbitmail-server-deploy.zip` from the latest GitHub release. It contains `docker-compose.yml` and `.env.example`. Extract it into a new folder, then create your settings file:

```sh
curl -fLO https://github.com/Rabbit-Company/RabbitMail/releases/latest/download/rabbitmail-server-deploy.zip
unzip rabbitmail-server-deploy.zip -d rabbitmail
cd rabbitmail
mv .env.example .env
```

Set `MAIL_HOSTNAME` in `.env`. Built-in HTTPS is on in that file, and the file explains how to use your own reverse proxy instead. Start the published images with:

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
docker compose logs rabbitmail
```

The first start prints an administrator password once. Open `/admin/` on your mail hostname, sign in, and replace the initial administrator address and password. The web client is at `/`.

The database, stored mail, and `credential.key` live in the `rabbitmail-data` Docker volume. Back them up together with RabbitMail's backup command. See [Backups](docs/deployment.md#backups) before storing mail you need to keep.

## Documentation

| Guide                                        | What it covers                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Deployment](docs/deployment.md)             | Docker Compose, DNS, certificates, backups, edge servers, clusters, and operation         |
| [Configuration](docs/configuration.md)       | Environment variables and settings                                                        |
| [Administration](docs/administration.md)     | Domains, accounts, limits, spam filtering, and forwarding                                 |
| [Administration API](docs/api.md)            | API tokens, scopes, and every endpoint scripts and hosting panels can use                 |
| [Mailboxes and mail apps](docs/mailboxes.md) | Mailbox types, IMAP, SMTP and JMAP clients, the sending API, imports, and client behavior |
| [Calendar and CalDAV](docs/calendar.md)      | Hosted calendars, external calendars, and email invitations                               |
| [Contacts and CardDAV](docs/contacts.md)     | The address book and contacts apps                                                        |
| [Security model](docs/security.md)           | Encryption, keys, trust boundaries, and current limitations                               |
| [Development](docs/development.md)           | Repository layout, local commands, and desktop app setup                                  |
| [Builds and releases](docs/releases.md)      | CI, packages, and versioning                                                              |

## Local development

Install [Bun](https://bun.sh) and run:

```sh
bun install
bun run dev:server
```

In another terminal, run `bun run dev:client` for the web client or `bun run dev:admin` for the administration console. The desktop app also needs Rust and Tauri's platform libraries. See [Development](docs/development.md) for all commands and output paths.

## Support

RabbitMail is free and stays free. If it saves you time, you can [donate](https://rabbit-company.com/donation) to Rabbit Company, which builds it, or wear the [RabbitMail T-Shirt](https://rabbit-company.com/product?id=4&color=Black%20Heather&size=M).

## License

RabbitMail is licensed under the [European Union Public Licence 1.2](LICENSE).
