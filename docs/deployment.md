# Deploy RabbitMail

This guide covers a Docker Compose installation, network setup, backups, edge servers, and daily operation. See [Configuration](configuration.md) for all environment settings.

## Docker Compose installation

The release asset `rabbitmail-server-deploy.zip` contains `docker-compose.yml` and `.env.example`. The Compose file pulls RabbitMail Server with its web client and administration console, rspamd and Redis for spam filtering, and Unbound for DNS. All service configuration is included in the published images.

The web client and the console need HTTPS, and there are two ways to get it. With [built-in HTTPS](#built-in-https), which `.env.example` turns on, RabbitMail answers on ports 443 and 80 itself and gets its certificates from Let's Encrypt. Nothing else has to be installed.

With your own reverse proxy, RabbitMail serves plain HTTP on the address in `HTTP_BIND`, which defaults to `127.0.0.1:3000`, and the proxy forwards `https://MAIL_HOSTNAME/` to it. Put a `#` in front of `HTTPS_BIND` and `HTTP_REDIRECT_BIND` in `.env` for this. The proxy must pass the original `Host` header and set `X-Forwarded-For`. No path rewriting is needed. The web client is served at `/`, the administration console at `/admin/`, and the API under `/api/`. Apps keep a long lived connection to `/api/v1/events` for instant updates. The server sends a keepalive every 15 seconds and the header `X-Accel-Buffering: no`, so the proxy must not buffer responses and its read timeout must be longer than 15 seconds. The defaults of nginx and Caddy work.

SMTP and IMAP do not go through the proxy. RabbitMail handles TLS for them itself and gets the certificate from Let's Encrypt once you turn that on under Mail apps in the console. See [Certificate for mail apps](#certificate-for-mail-apps). Until then the server runs, but IMAP and STARTTLS stay closed.

For direct mail delivery, the server needs a public IPv4 address with ports 25, 465, 587, and 993 open in addition to ports 80 and 443 for the web, a DNS A record for the mail hostname, and reverse DNS for the address pointing back to the same hostname. Many hosting providers block outgoing port 25 until asked. Unbound also needs outgoing port 53 over UDP and TCP to ask the root and domain name servers directly. No further incoming ports are needed. An [edge server](#edge-servers) can receive mail when the main server cannot expose port 25.

Download the archive from the latest release and extract it into a new folder. This needs `curl` and `unzip`.

```sh
curl -fLO https://github.com/Rabbit-Company/RabbitMail/releases/latest/download/rabbitmail-server-deploy.zip
unzip rabbitmail-server-deploy.zip -d rabbitmail
cd rabbitmail
mv .env.example .env
```

Set `MAIL_HOSTNAME` in `.env` to the mail hostname, for example `mail.example.com`. That is the only value you have to fill in, and Docker Compose refuses to start while it is empty. The file explains every other setting, and each one is switched off with a `#` in front of it until you need it. The [settings in `.env`](#settings-in-env) are also listed below.

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
docker compose logs rabbitmail
```

The log shows the initial administrator password once. Sign in at `https://MAIL_HOSTNAME/admin/` to set up everything else. With built-in HTTPS the log also says when the certificate arrived, usually within a minute.

### Built-in HTTPS

Set `HTTPS_BIND=443` and `HTTP_REDIRECT_BIND=80` in `.env`, which is how `.env.example` comes. RabbitMail then answers HTTPS itself, with HTTP/2, and sends plain HTTP on port 80 on to HTTPS. Using it accepts the Let's Encrypt terms of service.

It gets one certificate for `MAIL_HOSTNAME` and one for each of `mta-sts.<domain>`, `autoconfig.<domain>` and `openpgpkey.<domain>` of every verified domain, so MTA-STS, mail app setup and Web Key Directory work without any proxy configuration. A name gets its certificate once it has a DNS record, and RabbitMail looks for new names every two minutes. Each certificate is stored encrypted in the database and renewed when Let's Encrypt suggests, usually a month before it expires. A new certificate is used at once, without a restart and without closing open connections.

Let's Encrypt checks each name over port 80, so ports 80 and 443 of every name have to reach this server. Settings in the console shows every name with its certificate, why a request failed, and a button to try again. The email address under Mail apps, if you set one, is also used for these certificates.

Visitors connect directly, so RabbitMail takes their address from the connection and ignores forwarding headers. The default of `TRUSTED_PROXIES` does not apply to built-in HTTPS. When the name goes through the Cloudflare proxy, set `PROXY_PRESET=cloudflare`, and RabbitMail takes the visitor address from Cloudflare. For any other proxy in front of built-in HTTPS, set `TRUSTED_PROXIES` to its addresses. See [Proxies and the visitor address](#proxies-and-the-visitor-address).

In a [cluster](#cluster) every server answers HTTPS. The leader requests the certificates and the others receive them with the rest of the database, and pass the checks of Let's Encrypt on to the leader.

To move to your own reverse proxy later, put a `#` in front of both settings and run `docker compose up -d`. The plain HTTP address in `HTTP_BIND` is there in both cases.

### Proxies and the visitor address

RabbitMail needs the real address of each visitor for the sign-in limit, the security log and API tokens that are limited to addresses. Two settings in `.env` tell it which proxies to believe.

`TRUSTED_PROXIES` lists the addresses or networks of the proxies. The default, `172.30.25.1`, is the address a proxy on the Docker host appears to come from when it connects to `HTTP_BIND`. Change it when the proxy runs elsewhere, for example in another container. If it is wrong, every visitor shares one sign-in limit, or a visitor can evade the limit by forging the header. Built-in HTTPS uses the list only when you set it yourself, because visitors connect to that port directly.

`PROXY_PRESET` names the kind of proxy, which decides the header the address is read from. Without it RabbitMail reads `X-Forwarded-For`.

| Value          | Header that is read                                           |
| -------------- | ------------------------------------------------------------- |
| empty          | `X-Forwarded-For`                                             |
| `burrowgate`   | `X-BurrowGate-Client-IP`, then `X-Real-IP`                    |
| `nginx`        | `X-Real-IP`, then `X-Forwarded-For`                           |
| `aws`, `azure` | `X-Forwarded-For` as those load balancers write it            |
| `vercel`       | `X-Forwarded-For`, `X-Real-IP`, then `X-Vercel-Forwarded-For` |
| `cloudflare`   | `CF-Connecting-IP`, then `X-Forwarded-For`                    |
| `gcp`          | `X-Forwarded-For` as the Google Cloud load balancer writes it |

A header is believed only from an address in `TRUSTED_PROXIES`. `cloudflare` and `gcp` are the exception. They are known by their own addresses, which are used where no address is listed, so built-in HTTPS behind Cloudflare needs only `PROXY_PRESET=cloudflare`. Any other preset without a listed address believes nobody.

### Settings in .env

The `.env` file holds only what has to be known before the server starts or what other containers need. Everything else is in the administration console. In `.env.example` only `MAIL_HOSTNAME` and `RABBITMAIL_VERSION` are set. Every other setting is there with an explanation and a `#` in front of it, which leaves it at its default. Remove the `#` to change one.

These are the settings most installations look at.

| Setting                | Purpose                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `RABBITMAIL_VERSION`   | Release to run                                                                                                 |
| `MAIL_HOSTNAME`        | Public name of the server. The web client opens at this name                                                   |
| `HTTPS_BIND`           | Address and port on the host for [built-in HTTPS](#built-in-https). Empty turns it off                         |
| `HTTP_REDIRECT_BIND`   | Address and port on the host for plain HTTP, which answers Let's Encrypt and redirects to HTTPS                |
| `HTTP_BIND`            | Address and port on the host that the reverse proxy connects to                                                |
| `TRUSTED_PROXIES`      | Addresses of the proxies in front of RabbitMail, as RabbitMail sees them                                       |
| `PROXY_PRESET`         | Kind of proxy, which decides the header the visitor address is read from. Empty reads `X-Forwarded-For`        |
| `COMPOSE_PROFILES`     | `antivirus` adds the ClamAV container. Empty leaves it out                                                     |
| `UNBOUND_FORWARD_ADDR` | IPv4 address of a DNS resolver to use. Empty asks the domain name servers directly                             |
| `TLS_DIRECTORY`        | Directory on the host with your own certificate. Empty when RabbitMail gets the certificate from Let's Encrypt |

These are for special setups. The Compose file has a default for each.

| Setting                                                                                                                                                                 | Default                                      | Purpose                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `TLS_CERT_FILE`, `TLS_KEY_FILE`                                                                                                                                         | `fullchain.pem`, `privkey.pem`               | File names inside `TLS_DIRECTORY`                                                                                               |
| `HTTPS_PUBLIC_PORT`                                                                                                                                                     | `443`                                        | Port visitors use for [built-in HTTPS](#built-in-https), for the redirect from plain HTTP                                       |
| `PROXY_PROTOCOL_TRUSTED`                                                                                                                                                | none                                         | Load balancers in front of the mail ports                                                                                       |
| `RABBITMAIL_MEMORY_LIMIT`, `RSPAMD_MEMORY_LIMIT`, `UNBOUND_MEMORY_LIMIT`, `REDIS_MEMORY_LIMIT`, `CLAMAV_MEMORY_LIMIT`                                                   | `2g`, `1g`, `384m`, `512m`, `3g`             | Memory limit of each container                                                                                                  |
| `STORAGE_DRIVER`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`                                                                   | `filesystem`, none, none, `auto`, none, none | Where stored mail goes. See [Store mail in Cloudflare R2](#store-mail-in-cloudflare-r2)                                         |
| `PUBLIC_URL`                                                                                                                                                            | `https://MAIL_HOSTNAME`                      | Address of the web client in links to password-protected messages. Set it when the web client opens at another name             |
| `RSPAMD_TIMEOUT_MS`                                                                                                                                                     | `50000`                                      | How long a message may take to scan                                                                                             |
| `SMTP_MESSAGES_PER_IP_PER_MINUTE`, `SMTP_MESSAGES_PER_RECIPIENT_PER_MINUTE`                                                                                             | `300`, `300`                                 | Messages another mail server may try to deliver in a minute, for each sending address and each recipient. `0` turns a limit off |
| `DANE_DNS_PROVIDER`, `DANE_CLOUDFLARE_ZONE_ID`, `DANE_CLOUDFLARE_API_TOKEN`, `DANE_RFC2136_SERVER`, `DANE_RFC2136_ZONE`, `DANE_RFC2136_KEY_FILE`, `DANE_TSIG_DIRECTORY` | none, except `./dane-tsig` for the last      | Automatic TLSA records. See [Transport security and mail app setup](#transport-security-and-mail-app-setup)                     |
| `COMPOSE_PROJECT_NAME`                                                                                                                                                  | the directory name                           | Prefix of the container and volume names. Changing it starts with empty volumes                                                 |
| `CLUSTER`, `CLUSTER_ADDRESS`, `CLUSTER_BIND`, `CLUSTER_JOIN`, `CLUSTER_NAME`                                                                                            | none, none, `8026`, none, none               | For a [cluster](#cluster). The console sets most of this for you                                                                |

### Store mail in Cloudflare R2

Stored mail can live in Cloudflare R2 or any other S3 compatible storage instead of the `rabbitmail-data` volume. Every message is encrypted before it leaves the server, so the provider only holds encrypted files. The database and `credential.key` stay in the volume.

1. In the Cloudflare dashboard, create an R2 bucket, for example `rabbitmail`.
2. Under R2, create an API token with Object Read and Write permission for that bucket only. Note the access key ID, the secret access key and the S3 endpoint, which looks like `https://<account id>.r2.cloudflarestorage.com`.
3. Add these lines to `.env` and deploy:

```sh
STORAGE_DRIVER=s3
S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
S3_BUCKET=rabbitmail
S3_ACCESS_KEY_ID=<access key id>
S3_SECRET_ACCESS_KEY=<secret access key>
```

On start, RabbitMail writes, reads and deletes a small test file in the bucket. If that fails, it stops with a message that names the bucket, so a wrong key or a read-only token shows up at once and not with the first message.

Choose the storage before any mail arrives. Changing it later leaves the existing mail behind in the old place. To move existing mail, create a backup, change the settings, and restore the backup into an empty database as described under [Backups](#backups). The restore writes every message to the new storage.

Every message that is opened is downloaded from R2, which adds a little time compared with a local disk, mostly noticeable when a mail app searches a large mailbox.

R2 is not a backup. A deleted or overwritten file is gone there too. With R2, the `rabbitmail-data` volume no longer contains the messages, so the volume backup alone is not enough. Use the backup command under [Backups](#backups), which reads every message from R2 and writes one encrypted file. Cloudflare charges nothing for downloads from R2.

### Certificate for mail apps

Open Mail apps in the console and turn on Get and renew the certificate automatically. RabbitMail requests a certificate for the mail app host name, stores it encrypted in the database, and renews it when Let's Encrypt suggests, usually a month before it expires. The page shows when it is valid until, or why a request failed.

Let's Encrypt checks the name over port 80. When mail apps connect through edge servers, the edge servers answer the check and the main server needs no open port. With built-in HTTPS, RabbitMail answers the check on port 80 itself. With your own reverse proxy and no edge servers, `http://` plus the host name and `/.well-known/acme-challenge/` must reach RabbitMail through the proxy. Proxies that get their own certificates, such as BurrowGate, answer every request under that path themselves and never pass it on, so the check fails with a 404. Use a separate name for mail apps that points to an edge server instead.

You can use your own certificate instead. Leave the automatic certificate off, set `TLS_DIRECTORY` to the host directory that holds it, and set `TLS_CERT_FILE` and `TLS_KEY_FILE` if the files have other names. The directory is mounted read-only, and the container runs as user 1000, which must be able to read the private key. RabbitMail reads the files again every minute, so a renewal needs no restart. If the files are symlinks, mount a parent directory that contains their targets.

### At home behind edge servers and Cloudflare

This setup keeps the address of a home server out of DNS and mail headers, while mail apps work from anywhere. It needs at least one [edge server](#edge-servers) on a VPS. Two on different providers keep mail flowing when one is attacked or down.

| Traffic                    | Path                                                                   |
| -------------------------- | ---------------------------------------------------------------------- |
| Web client and console     | Browser, Cloudflare, your reverse proxy such as BurrowGate, RabbitMail |
| Incoming and outgoing mail | Other mail server, edge server, RabbitMail                             |
| Mail apps                  | Phone or computer, edge server, RabbitMail                             |

1. In Cloudflare, add the record for `MAIL_HOSTNAME` with the proxy turned on. Put a `#` in front of `HTTPS_BIND` and `HTTP_REDIRECT_BIND` in `.env`, point your reverse proxy at the address in `HTTP_BIND`, and let it take the visitor address from Cloudflare. In BurrowGate, choose the Cloudflare preset for the site.
2. Allow ports 80 and 443 on your router only from [Cloudflare's addresses](https://www.cloudflare.com/ips/). Do this only when every site behind that router uses Cloudflare. Do not forward ports 25, 465, 587 or 993 to the home server.
3. Set up the edge servers and add them in the console under Edge servers. Turn on sending through them.
4. Choose a separate name for mail apps, such as `imap.example.com`. With one edge server, add a CNAME record to its host name. With several, add an A and an AAAA record for each of them. Set these records to DNS only in Cloudflare.
5. Under Mail apps in the console, enter that name, let mail apps connect through the edge servers, and turn on the automatic certificate.
6. Under Settings, turn off sender logos. The checklist there shows what is still open.
7. Publish the DNS records that each domain page lists. Turn the Cloudflare proxy on for `mta-sts.<domain>`, `autoconfig.<domain>` and `openpgpkey.<domain>`, and off for all others. A domain that is not in your own Cloudflare account cannot use these three names through your proxy, so leave them out for it, together with its `_mta-sts` record. Leave out the `_autodiscover._tcp` record of the domain that `MAIL_HOSTNAME` belongs to. Cloudflare replaces the target of an SRV record that points at a proxied name in the same zone with a name of its own, which resolves to your server's real address and which Outlook rejects. Then add a site for each of the three names to your reverse proxy, forwarding to RabbitMail like `MAIL_HOSTNAME`. The Public addresses card on each domain page shows whether they answer.

Some connections still start at home. DNS lookups go out from Unbound unless `UNBOUND_FORWARD_ADDR` names a resolver. Connected calendars, mail imports, connected provider accounts and message summaries contact the provider that was entered for them. The edge servers know the home address as well, because RabbitMail connects to them. If the address was public in DNS before, it can still be found in DNS history, so ask your provider for a new one.

A web request is limited to 100 MB on Cloudflare's free plan. Cloudflare can read the traffic between the browser and the web client, as any proxy that ends HTTPS can. Stored mail in a zero-access mailbox passes through it encrypted, but a message you send to another provider does not, and the proxy also delivers the web client itself.

The `rabbitmail-data` Docker volume holds the database, encrypted blobs, and `credential.key`. Losing `credential.key` makes standard mailboxes, DKIM keys, queued mail, and stored provider passwords unreadable. The backup command below saves all three together.

The release package pins RabbitMail images to its version. Every container reports its health, and `docker compose ps` shows whether each one is healthy. To update, download the new release package, keep your `.env`, replace `docker-compose.yml`, and set `RABBITMAIL_VERSION` to the new release version. If your domain still uses a dated `rmYYYYMM._domainkey` DKIM record, publish the same TXT value at `default._domainkey` before updating. Keep the dated record for older mail. Then run:

```sh
docker compose pull
docker compose up -d
```

Outside Docker, `RABBITMAIL_CLIENT_DIR` and `RABBITMAIL_ADMIN_DIR` make the server serve the built web apps itself, and `RABBITMAIL_TRUSTED_PROXIES` is the same setting as `TRUSTED_PROXIES` above.

### Deploy with DockerManager

RabbitMail needs only the two files from the release package, so it can be set up from the DockerManager web page.

1. Create a stack named `rabbitmail`. Paste `docker-compose.yml` as the Compose file and `.env.example` as the `.env` file.
2. Set `MAIL_HOSTNAME` in the `.env` file. To use your own reverse proxy, put a `#` in front of `HTTPS_BIND` and `HTTP_REDIRECT_BIND`. If the proxy runs on another machine, also set `HTTP_BIND` to an address it can reach, such as `192.168.1.10:3000`, and `TRUSTED_PROXIES` to the address of the proxy.
3. Deploy the stack and open the logs of the `rabbitmail` container. They show the first administrator password once.
4. Open `https://MAIL_HOSTNAME/admin/`. With your own reverse proxy, point it at the address in `HTTP_BIND` first.
5. Open Mail apps in the console and turn on the automatic certificate.

An edge server can be a second stack on its VPS, with the two files from `rabbitmail-edge-deploy.zip`.

To update, change `RABBITMAIL_VERSION` in the `.env` file and deploy again. Use the new `docker-compose.yml` as well when the release changes it. DockerManager cannot update these images with one click, because their version comes from the `.env` file.

To turn on virus scanning, set `COMPOSE_PROFILES=antivirus` and deploy. To turn it off, clear the value, deploy, and remove the `clamav` container.

For backups without downtime, create one backup plan for the stack and keep the containers running. Include the stack files, the `rabbitmail-data` volume, and a live SQLite snapshot of `rabbitmail.db` in that volume. When mail is stored in R2, also run the backup command below on a schedule, because the volume then holds no messages. The snapshot is the consistent copy of the database. The volume adds the stored messages and `credential.key`. `rspamd-data` is worth including if you have trained the spam filter. The `redis-data`, `unbound-data`, and `clamav-data` volumes fill themselves again. Store the backups on another machine and try a restore once.

DockerManager uses the stack name for volume names and ignores `COMPOSE_PROJECT_NAME`.

### Transport security and mail app setup

Each domain page in the console lists a third group of DNS records. They are optional, but they protect incoming mail and make mail apps easier to set up.

MTA-STS (RFC 8461) tells other mail servers to deliver to the domain only over TLS with a valid certificate for the MX host, so nobody on the path can read mail or redirect it by stripping STARTTLS. RabbitMail serves the policy at `https://mta-sts.<domain>/.well-known/mta-sts.txt`. A domain starts in automatic mode. Every few hours RabbitMail connects to each MX host on port 25 the way another mail server would, starts TLS and verifies the certificate against the public certificate authorities and the host name. While every MX host passes, its certificate stays valid for at least 14 more days, and every MX record the domain publishes names one of those hosts, the policy is enforced. A domain whose MX still points at another mail server stays in testing, so an enforced policy never sends other servers away from the MX that actually receives its mail. Otherwise it falls back to testing, where other servers only report problems, and the domain page says why. The 14 days cover the 7 days that other servers may keep an enforced policy, so a certificate that stops renewing drops back to testing well before it expires. A single failed check after a passing one is confirmed 15 minutes later before the mode changes. The domain page can also fix the mode at Enforce, Testing or Off. Publish the new `_mta-sts` id that the page shows whenever the mode changes. The id also changes when edge servers are added or removed.

TLS reporting (RFC 8460) asks other servers to send a daily summary of their connections to the domain. RabbitMail receives the reports at `/api/v1/tls-reports` and shows the last 30 days on the domain page.

Thunderbird finds its settings at `autoconfig.<domain>`, Outlook through the `_autodiscover._tcp` record, and other apps through the `_imaps._tcp` and `_submission._tcp` records. Apple devices do not look these up, so after creating an app password the client offers a profile for iPhone, iPad and Mac that sets up Apple Mail with it.

The names `mta-sts.<domain>`, `autoconfig.<domain>` and `openpgpkey.<domain>` need valid HTTPS certificates on your proxy, which must pass the original `Host` header to RabbitMail. A proxy that has no site for one of these names usually answers with an error such as 404 or 421. Other servers then ignore the MTA-STS policy without any warning, and mail apps cannot find their settings. RabbitMail therefore fetches all three names over the internet every 6 hours, the way other servers and mail apps do, and checks the `_autodiscover._tcp` record. The Public addresses card on the domain page shows each result with what to fix, the domains list marks domains with addresses that need attention, and the dashboard lists them. Check all records and Check now run the check right away. `openpgpkey.<domain>` serves the OpenPGP keys that users publish through Web Key Directory. With many domains, let the proxy fetch these certificates when they are first requested, and ask RabbitMail which names to accept. `/api/v1/certificate-allowed?domain=<name>` answers 200 only for the mail hostname and for these three names of verified domains. With Caddy:

```
{
	on_demand_tls {
		ask http://127.0.0.1:3000/api/v1/certificate-allowed
	}
}

mail.example.com {
	reverse_proxy 127.0.0.1:3000
}

https:// {
	tls {
		on_demand
	}
	reverse_proxy 127.0.0.1:3000
}
```

When RabbitMail sends mail, it looks up the MTA-STS policy of every recipient domain and keeps it in the database, so a restart or a removed DNS record cannot switch it off before the policy expires. Under an enforced policy, mail goes only to MX hosts that the policy names, only after STARTTLS, and only when the certificate is valid for that host. Otherwise the message waits and is retried instead of going out in plain text. Without a policy RabbitMail still uses TLS whenever the other server offers it. Edge servers that send mail do the same and keep their policies in `mta-sts-policies.json` in their data directory.

RabbitMail also checks DANE (RFC 7672) when `RABBITMAIL_DNSSEC_RESOLVER` points at a DNS resolver that validates DNSSEC. The Docker setup runs Unbound for this at `172.30.25.53` and sends the DNS of RabbitMail and rspamd through it as well, so lookups are cached and DNS blocklists see your own address instead of a busy public resolver. When the recipient's MX records are signed and an MX host publishes TLSA records at `_25._tcp.<host>`, RabbitMail requires STARTTLS to that host and only sends after the certificate matches one of the records. A mismatch, a missing STARTTLS offer or a failed TLSA lookup makes the message wait and retry, never fall back to plain text. DANE takes precedence over MTA-STS for such hosts. Domains without DNSSEC are handled as before. Posteo and mailbox.org are examples of providers that publish TLSA records.

For **incoming** DANE, open a domain in the administration console and turn on DANE checks for each MX host. RabbitMail shows a TLSA record of the form `3 1 1 <SHA-256 of SMTP public key>` at `_25._tcp.<mx-host>`. It derives this from the certificate actually offered on SMTP port 25, either on the direct server or reported by the connected edge. Enable DNSSEC for both the mail domain and MX host's zone, and make sure the registrar has the correct DS record. Use **Check DNS now** to confirm authenticated MX and TLSA answers and a matching certificate. Configure `RABBITMAIL_DNSSEC_RESOLVER` so the console can perform this check. A certificate on an HTTPS reverse proxy does not count unless that certificate is also served by the SMTP listener.

To automate DNS updates for RabbitMail's own certificate, set `DANE_DNS_PROVIDER=cloudflare` or `DANE_DNS_PROVIDER=rfc2136` in the Compose `.env` of the server that handles the MX host. For Cloudflare, set `DANE_CLOUDFLARE_ZONE_ID` and `DANE_CLOUDFLARE_API_TOKEN`. Give the token DNS read and edit access only to the zone containing `_25._tcp.<mx-host>`. For RFC 2136, set `DANE_RFC2136_SERVER`, `DANE_RFC2136_ZONE`, and `DANE_RFC2136_KEY_FILE=/run/rabbitmail-dane/key.conf`. Put a TSIG key file such as `key.conf` in `DANE_TSIG_DIRECTORY`, make it readable by the container's user ID 1000, and limit its update policy to this host's TLSA name. The Docker images include `nsupdate`. Set `DNSSEC_RESOLVER` on each edge to a validating resolver it can reach. The main server already uses the configured Unbound resolver. Use one SMTP certificate and key for each MX hostname. Automatic DNS management owns the `3 1 1` TLSA records at that name and removes old key digests after a renewal.

With DNS automation on, RabbitMail publishes the next key alongside the current one and confirms the signed TLSA answer. It waits at least two DNS TTLs before activating the new certificate, then removes the retired TLSA record. If DNS updating or validation fails, it keeps serving the current certificate and retries. The admin page shows whether an MX host has automatic updates and whether a rotation is publishing, waiting for DNS, or cleaning up. DNS automation only applies to certificates issued by RabbitMail. If you supply certificate files, publish the TLSA record yourself or use your certificate manager to coordinate DNS before changing the SMTP key.

Without DNS automation, keep the TLSA record in sync with SMTP key changes yourself. Publish the next key's record alongside the current one at least two DNS TTLs before switching certificates. Remove the old record after the new certificate is live. RabbitMail and RabbitMail Edge reuse their SMTP private key on automatic certificate renewals when DNS automation is off, so the `3 1 1` TLSA value stays the same. Replacing the key, changing the hostname, or renewing certificate files with a new key still requires a coordinated DNS update. Plan periodic key rotation even when ordinary renewals reuse the key. If an edge is offline, its current certificate cannot be verified or used to generate a new record in the console.

If outgoing port 53 is blocked, set `UNBOUND_FORWARD_ADDR` in `.env` to an IPv4 address for a resolver you trust, then recreate the `unbound` service. Unbound still validates the answers itself. Edge servers check DANE when `DNSSEC_RESOLVER` in their `.env` names a validating resolver, for example one running on the VPS. Never point the setting at a resolver you reach over the internet, because the answers it marks as validated could be forged on the way.

### Backups

One command writes the database, every stored message, and `credential.key` into a single encrypted file while the server keeps running. Run it in the directory that holds `docker-compose.yml` and `.env`. It reads the database inside one transaction, so the copy is consistent even while mail arrives. It works the same with SQLite, PostgreSQL and MySQL and with local or S3 storage, and a backup taken with one database can be restored into another.

```sh
export RABBITMAIL_BACKUP_PASSPHRASE='a long passphrase kept outside this server'
docker compose exec -T -e RABBITMAIL_BACKUP_PASSPHRASE rabbitmail bun src/backup-cli.ts create - > rabbitmail-$(date +%F).rmbackup
```

The file is encrypted with the passphrase, which needs at least 12 characters. Keep the passphrase somewhere other than the server, because the backup holds the credential key and is useless without the passphrase. Instead of the environment variable, `RABBITMAIL_BACKUP_PASSPHRASE_FILE` can name a file that holds it, and without either the command asks for it. Store copies away from the server, for example by piping the output to `rclone rcat` or `ssh`, and run it from cron as often as losing that much mail would hurt.

Check a backup without touching anything. This decrypts every part and confirms that nothing is missing or changed:

```sh
docker compose exec -T -e RABBITMAIL_BACKUP_PASSPHRASE rabbitmail bun src/backup-cli.ts verify - < rabbitmail-2026-12-09.rmbackup
```

To restore, use an empty Docker volume and keep the old volume until the restored server works. First stop the old stack with `docker compose down`. Set `COMPOSE_PROJECT_NAME` in `.env` to a new name, such as `rabbitmail-restored`. This gives the restored stack new named volumes while leaving the old ones in place. Then run:

```sh
docker compose run --rm --no-deps -T -e RABBITMAIL_BACKUP_PASSPHRASE rabbitmail bun src/backup-cli.ts restore - < rabbitmail-2026-12-09.rmbackup
docker compose up -d
```

Restore refuses a database that already holds data, and it refuses to replace a different `credential.key` or a different `RABBITMAIL_CREDENTIAL_KEY`. A backup from an older RabbitMail is upgraded to the current schema after it is restored. Sessions are not included, so everyone signs in again. The automatic certificate is included. A certificate in `TLS_DIRECTORY` is not, because it belongs to your proxy or ACME client.

Outside Docker the same commands are `bun run backup create <file>`, `bun run backup verify <file>` and `bun run backup restore <file>` in `apps/server`, with the same settings as the server. Use `-` as the file for standard output or standard input.

### Behind a TCP load balancer

When SMTP and IMAP connections arrive through a load balancer, RabbitMail only sees the balancer's address unless the balancer sends the PROXY protocol. Set `RABBITMAIL_PROXY_PROTOCOL_TRUSTED`, or `PROXY_PROTOCOL_TRUSTED` in the Compose setup, to the addresses or networks of the balancers, separated by commas. Versions 1 and 2 of the protocol are both accepted on the inbound SMTP, submission, and IMAP ports.

A connection from a listed address must begin with a PROXY header and is closed if it does not, which includes plain TCP health checks from the balancer. A connection from any other address is treated as a direct client, and a PROXY header from it is rejected as an invalid command. List only addresses you control, because a listed address can claim to be any sender and would pass SPF checks with it.

The reported address is what appears in the mail log, in connection limits, in the `Received` header, and in what rspamd evaluates. For IMAP the header is read before the TLS handshake, so the balancer must pass TLS through rather than terminate it. The setting is separate from `RABBITMAIL_TRUSTED_PROXIES`, which covers HTTP only.

### Edge servers

An edge server lets RabbitMail run where port 25 is blocked or the address changes, for example at home. The edge runs on a VPS, its host name goes in the MX records, and it hands every message to RabbitMail over a link that RabbitMail opens. The home network needs no open ports and its address never appears in DNS.

The edge asks RabbitMail whether each recipient exists before it accepts it, so unknown addresses are refused during the SMTP session and the edge never sends bounces. RabbitMail scans, encrypts and stores each message before the edge confirms it to the sender. While RabbitMail is unreachable the edge answers with a temporary failure and senders retry for several days. An edge stores no mail.

To set one up, give the VPS a host name such as `mx1.example.com` with A and AAAA records and matching reverse DNS. Download `rabbitmail-edge-deploy.zip` from the latest release and extract it on the VPS:

```sh
curl -fLO https://github.com/Rabbit-Company/RabbitMail/releases/latest/download/rabbitmail-edge-deploy.zip
unzip rabbitmail-edge-deploy.zip -d rabbitmail-edge
cd rabbitmail-edge
mv .env.example .env
```

Set `EDGE_HOSTNAME` in `.env`. That is the only value you have to fill in, and the file explains the others. The edge needs Docker 27 or newer, because its network uses IPv6 so that senders reaching it over IPv6 keep their real address. With older versions, Docker would hand those connections to the edge under its own address, and SPF checks would see the wrong sender. Then start the published image:

```sh
docker compose pull
docker compose up -d
docker compose logs edge
```

The edge gets its certificate from Let's Encrypt on its own, over port 80, and renews it when Let's Encrypt suggests, usually a month before it expires. Set `ACME_EMAIL` to hear from Let's Encrypt about problems with it. The certificate and account key stay in the `edge-data` Docker volume. The link to RabbitMail starts as soon as the certificate is ready, usually within a minute. If you manage certificates yourself, edit the Compose file to mount their host directory and set `RABBITMAIL_EDGE_TLS_CERT_PATH` and `RABBITMAIL_EDGE_TLS_KEY_PATH` in the service environment.

The log shows a pairing code once. Open Edge servers in the console, choose Add edge server, and enter the host name and the code. Each domain page then lists the edge servers as MX hosts. Publish those records and keep the old MX record until the edges show traffic. Several edge servers with the same priority share the load and cover for each other.

The edge accepts SMTP on port 25, the link on port 8025, certificate checks on port 80, and mail apps on ports 465, 587 and 993. Port 80 answers only those checks and a health status. Set `LINK_BIND` to limit the link port to the address RabbitMail connects from, when that address is fixed. `docker compose exec edge bun /edge/cli.js pair` makes a new pairing code and retires the old one.

Mail apps can connect through the edge servers too. Turn this on under Mail apps in the console. The edge passes the encrypted connection on over the link, and the main server ends TLS itself, so the edge sees neither passwords nor mail. The edge reports the address of each client, so sign-in limits and the mail log work as usual. While the setting is off, the edge closes connections to these ports. Set `MAIL_APPS=false` in the edge's `.env` for an edge that should never accept them.

Outgoing mail leaves from the RabbitMail server itself unless you turn on sending through the edge servers on the Edge servers page. Then RabbitMail signs each message with DKIM as before and hands it to the least busy edge that is online, which delivers it to the recipient's MX hosts and reports each recipient back. While no edge is online the mail stays in the outgoing queue and is retried as usual. Each domain page then shows `v=spf1 mx -all` as its SPF record, which authorizes exactly the edge servers. Receivers also expect the reverse DNS of each edge address to match its host name. Set `SEND_MAIL=false` in the edge's `.env` for an edge that should only receive.

By default an edge answers with a temporary failure while RabbitMail is unreachable, and senders retry on their own. For longer outages, turn on holding mail on the Edge servers page. RabbitMail then gives each edge a public key and a salted digest of every address that accepts mail. While the link is down the edge accepts mail only for those addresses, seals each message and its envelope with X448 and ML-KEM-1024 to that key, and writes it to disk. Only RabbitMail holds the private key, so the edge cannot read what it holds. When the link returns the edge passes the held mail on, oldest first, and deletes each message once RabbitMail has stored it. `HOLD_MAX_MB` limits the disk space it may use, 1024 MiB by default, and `0` turns holding off on that edge. Back up the server credential key, because held mail can only be opened with the key it protects.

### Cluster

A cluster is several RabbitMail servers that hold the same data and take over for each other. Every server keeps a full copy of the database and of the stored mail. One of them leads and runs the mail services. The others take web, SMTP and IMAP connections as well and pass them to the leader, so users and other mail servers can reach any of them. When the leader stops, another server takes the lead within a few seconds and nothing that was confirmed is lost.

A change is confirmed only once a second server holds it. That covers mail accepted over SMTP, mail sent, and every change made in the clients and the console. When no other server answers, the leader goes on alone after two seconds and the Cluster page in the console says so.

Run three servers, or two servers and a witness. Two servers alone keep two full copies, but the second cannot tell a stopped leader from a broken link, so it never takes over on its own. A witness is a small machine that holds no mail and only helps choose the leader.

A cluster needs the SQLite database that RabbitMail uses by default. With local storage the stored mail is copied to every server. With an S3 bucket every server uses the same bucket and only the database is copied.

Turn the cluster on for the server you already run. Open Cluster in the console, enter the address the other servers reach this one at under Start a cluster with this server, and confirm with your password. Use an address that belongs to this server alone, such as its public IP address with port 8026, because the mail hostname will soon point at every server. The server restarts within a few seconds. Everything it holds stays and becomes the start of the cluster.

The servers talk to each other over TLS 1.3 on port 8026 and know each other by pinned certificates. Nothing listens on that port while the cluster is off. Allow the port between the servers in the firewall and keep it closed to everyone else. `CLUSTER_BIND` in `.env` changes the address and port Docker publishes it on.

To add a server, install the same RabbitMail release on it with an empty data volume and the same `MAIL_HOSTNAME`, then:

1. Open Cluster in the console of the leading server and choose Create join code. A code works once, for one hour, and only while the server that made it still leads.
2. Put the code in the `.env` of the new server as `CLUSTER_JOIN` and run `docker compose up -d`.
3. The server receives the credential key and a copy of everything, then follows the leader. `CLUSTER_JOIN` is not read again and can be removed.

A new server that already runs can join from its own console as well. Sign in to it with the password from its first start, open Cluster, paste the code under Join this server to a cluster and confirm. This works only while the server holds no domains and no mail, and its own administrators are replaced by the ones of the cluster.

A joining server needs no address of its own. The cluster records the address it sees the server connect from, with port 8026. Set `CLUSTER_ADDRESS` in its `.env`, or fill in the address in the console, when the servers reach each other through another address, for example behind NAT. The Cluster page shows the address recorded for every server. When one is wrong, remove that server and join it again with `CLUSTER_ADDRESS` set.

A joining server also takes over where stored mail is kept. When the cluster uses an S3 bucket, the new server receives the bucket and its access keys from the cluster and you leave the `STORAGE_DRIVER` and `S3_` settings out of its `.env`. Settings you do put there win on that server, and a server that names another place than the cluster refuses to join. To change the storage settings later, change them in the `.env` of the servers that have them and make one of those the leader. The others pick the new settings up from it.

The rest of `.env` is not copied. `MAIL_HOSTNAME` has to be the same on every server, and a server with another name refuses to join. Settings for DANE, the reverse proxy and trusted proxies stay per server.

`CLUSTER_NAME` sets the name a server shows on the Cluster page. Without it the server picks one on its first start. The name cannot be changed later.

Give every server the same `MAIL_HOSTNAME` and publish an A record, and an AAAA record where you have one, for each server under that name. The automatic certificate, the MX record and the SPF record of each domain then cover all of them, and mail apps and browsers reach whichever server answers. Each address needs reverse DNS that points back to the name. A certificate of your own in `TLS_DIRECTORY` has to be placed on every server, and the reverse proxy in front of each server needs its HTTPS certificate as before. Edge servers need no change, because the new leader connects to them again after a change of leader.

A witness is not a RabbitMail server. It is a small program of its own that holds no mail, no keys and no settings, and uses about 40 MB of memory. Choose Add witness on the Cluster page for the commands with a fresh join code filled in. With Docker Compose on the third machine it looks like this:

```yaml
services:
  witness:
    image: rabbitcompany/cluster-witness
    restart: unless-stopped
    environment:
      CLUSTER_JOIN: ${CLUSTER_JOIN:-}
    ports:
      - "8026:8026"
    volumes:
      - witness-data:/data

volumes:
  witness-data:
```

Put the code in `.env` next to that file as `CLUSTER_JOIN` and run `docker compose up -d`. The code is read on the first start only. The witness keeps its place in its volume, so keep the volume across upgrades. Without Docker, the same witness is a single program for Linux, macOS and Windows on the [release page](https://github.com/Rabbit-Company/Cluster-JS/releases/latest), started with `CLUSTER_JOIN` set and `--data` pointing at a folder it may write to.

The servers reach the witness on port 8026 and the witness reaches the servers on their cluster port. Open both between the machines and keep them closed to everyone else. When the witness sits behind NAT or its port is mapped to another one, set `CLUSTER_ADDRESS` on it to the host and port the servers reach it at. A witness needs no upgrade when RabbitMail is upgraded.

The Cluster page shows every server with its role, whether it is connected, how far it is behind and its version. From there you can move the lead to another server, which loses no changes and pauses mail for a few seconds, and remove a server that is gone for good. Stop a server before you remove it. To bring it back, empty its data volume and join it again with a new code. A server that already holds data refuses to join, so that an old copy never mixes with the cluster.

Upgrade one server at a time, the leader last. A server that stops leading restarts itself to follow the new leader, which takes a few seconds. Keep the clocks in sync with NTP. The Cluster page warns when a clock is off or the versions differ.

The spam filter and the virus scanner run next to each server and keep what they learned on that server.

To go back to one server, remove the other servers on the Cluster page and choose Turn the cluster off there. The server restarts and goes on alone with everything it holds. A cluster you turn on later starts fresh, so servers join it again with empty volumes and new codes.

`CLUSTER=true` and `CLUSTER=false` in `.env` still decide for a server whose `.env` names them, which suits scripted setups. The console then shows the state and leaves the switch to `.env`.

Backups work as before and can be taken on any server. A restore starts a new cluster: restore into an empty volume on one server as described under Backups, start it, and join the other servers again with empty volumes.

When most servers are lost for good, the ones that remain cannot choose a leader on their own. Pick the server that should go on and run:

```sh
docker compose exec rabbitmail bun run admin force-leader
```

It then leads alone and the cluster works again. Servers that come back later follow it and drop changes that only they had. Use this only when the other servers will not return with newer data, and remove the lost servers on the Cluster page afterwards. Of the other administrator commands, `list` works on any server and `reset` has to run on the leader.

### Outgoing mail relay

Instead of delivering mail itself, RabbitMail can hand outgoing mail to an SMTP relay over an authenticated, encrypted connection. The relay can be a sending service or a smarthost of your own. This helps when the hosting provider blocks port 25, when the server runs at home without an edge server, or when mail from a new address lands in spam. The relay then delivers the mail from its own addresses.

Set it up under Settings in the console, in the Outgoing mail relay card:

1. If the relay is a sending service, add each domain you send from to it and publish the DNS records it shows. Such services refuse mail from a domain they have not verified.
2. Enter the host name, port, user name and password or API key the relay gives you. Port 465 starts TLS right away and port 587 uses STARTTLS. Leave the user name empty for a relay that does not ask for one.
3. Choose Test connection, then turn on Send outgoing mail through this relay and save.

Both encryption modes require a valid certificate for the host name, and RabbitMail never sends the password over an unencrypted connection. The password is stored encrypted under the server credential key and never shown again. Changing the host or user name asks for the password again, so a saved password is never sent to a different server.

RabbitMail still signs each message with the domain's DKIM key before it hands it over, and a sending service usually adds its own signature. Most services use their own return path, usually on a subdomain such as `send.example.com` that their DNS records cover, so the SPF record of the domain itself does not need to change. A smarthost that keeps your own address as the return path does need its address added to the SPF record of each domain.

Mail forwarded to outside addresses keeps its original sender, and returned bounces have no sender, so sending services that only accept verified domains refuse both. By default they bypass the relay and go out directly or through the edge servers. Turn on Also send forwarded mail and returned bounces through the relay only for a relay that accepts any sender, such as a smarthost of your own. Mail between mailboxes on the same server never leaves it.

Bounces that arrive after a sending service accepted a message go to that service, not to RabbitMail, and most services show them in their own dashboard. A recipient the relay refuses at once still produces a bounce message in the sender's inbox. When the relay is unreachable or refuses the password, mail stays in the outgoing queue and is retried as usual for up to three days.

The database schema is versioned. On start the server applies any migrations that are newer than the database, each one in its own transaction, so a failed migration leaves the database as it was. It refuses to start against a database that is newer than the server. In a cluster every server applies them on its own when it starts.

### Change the mail hostname

Change `MAIL_HOSTNAME` in `.env` and run `docker compose up -d`. In a cluster, change it on every server. Mailboxes, stored mail, DKIM keys and the outgoing queue belong to the domains and not to the server name, so they stay as they are.

RabbitMail takes care of its own certificates. With built-in HTTPS it requests a certificate for the new name and removes the old one, and for about a minute after the restart browsers still see the old certificate. The automatic certificate for mail apps is requested again as well, unless you set a separate name under Mail apps, which stays. A certificate of your own in `TLS_DIRECTORY` has to be replaced by you.

These follow the name and need your attention:

- Publish an A record for the new name, and an AAAA record where you have one, and point the reverse DNS of the server's address at it.
- Open each domain page in the console and publish the records it now shows. The MX record changes, the `_mta-sts` id changes with it, and so do the records for mail apps and a TLSA record you publish by hand.
- Mail apps that connect to the old name need the new one, unless you use a separate name for mail apps.
- Passkeys are tied to the address of the web client and no longer work at the new one. People sign in with their password and add a passkey again. A zero-access mailbox needs its master password for that.
- Update the redirect address at your single sign-on provider. It is built from the public address of the web client.
- The RabbitMail apps for desktop and phone have to be signed in again at the new address.

Everyone is signed out once, because a session belongs to the address it started at. Links to password-protected messages that were sent before the change still point at the old name.

If the first start happened with a wrong name, only the name has to be corrected. Nothing was tied to it. The first administrator password was printed during that first start, and Docker discards that log when the container is created again, so run `docker compose exec rabbitmail bun run admin reset` if you did not note it.

## Operation

RabbitMail writes one JSON line to standard output for every mail event: mail received, refused, or filtered on the inbound port, mail submitted by mail apps, each outbound delivery, deferral, and bounce, failed SMTP sign-ins, and IMAP sign-ins. Lines carry the time, the event, the remote address, envelope addresses, sizes, and the reason for a refusal. They never contain subjects or message content. The same events, except sign-ins, also appear in the console under Mail trace for as long as the administrator sets there.

On `SIGTERM` or `SIGINT` the server stops accepting mail connections, lets the delivery pass in progress finish, closes the remaining connections, and closes the database. Anything not delivered stays in the queue for the next start.

SQLite databases are opened with write-ahead logging, a ten second busy timeout, and foreign keys enforced. A plain file copy of a running database can be inconsistent, so use the backup command described under Backups.
