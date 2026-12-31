# Administration API

Scripts, provisioning tools and hosting panels can manage a RabbitMail server over HTTPS with the same API the administration console uses. They sign in with an API token instead of the administrator password.

Every server describes its API in an OpenAPI 3.1 document at `/api/v1/admin/openapi.json`. It lists every operation a token can use with its scope, parameters, request body and response, so tools like Postman, Bruno or openapi-generator can import it or build a client from it. The same document is shown as a reference page at `/api/v1/admin/docs`. Neither needs a token, and both match the version of the server that serves them.

This page is about managing the server. To send, read or file the mail of one mailbox, create its private aliases or get its webhooks, use an API key of that mailbox with the [sending API](mailboxes.md#sending-api), the [mail API](mailboxes.md#mail-api) or the [alias API](mailboxes.md#alias-api) instead. Those are described at `/api/v1/docs` and in `/api/v1/openapi.json`.

## Tokens

Create a token in the console under Settings, API tokens. Creating one asks for the administrator password, and for the code from the authenticator app when two-factor sign-in is on.

- **Name.** It appears in the audit log next to every change the token makes, so give each script its own token.
- **Access.** Choose no access, read, or read and write for each part of the server. Read and write includes read. Nothing is selected at first.
- **Expiry.** 7, 30, 90 or 365 days, or never. 90 days is preselected. An expired token stays in the list until you revoke it, so you can see what stopped working.
- **Allowed addresses.** Up to 20 IP addresses or networks such as `203.0.113.7` or `2001:db8::/32`. When the list is empty the token works from anywhere. Behind a reverse proxy, set `RABBITMAIL_TRUSTED_PROXIES` so RabbitMail sees the real address.

The token is shown once. It starts with `rma_` and RabbitMail keeps only its SHA-256 hash. A server can have 25 tokens. Revoking a token stops it at once.

Changing the administrator password does not revoke tokens, so that automation keeps working. If you think the password leaked, check the list of tokens and revoke anything you did not create.

## Requests

Send the token in the `Authorization` header. Request and response bodies are JSON.

```sh
curl https://mail.example.com/api/v1/admin/mailboxes \
  -H "Authorization: Bearer rma_..."
```

```sh
curl https://mail.example.com/api/v1/admin/mailboxes/7c0e8c8e-3f5a-4a39-9f0e-2b1d1c0a9e11/aliases \
  -H "Authorization: Bearer rma_..." \
  -H "Content-Type: application/json" \
  -d '{ "address": "sales@example.com" }'
```

`GET /api/v1/admin/session` works with any token and tells which token is in use and what it can do:

```json
{
	"admin": { "id": "5b1f3c2e-8d4a-4f6b-9c1d-2e7a0b9f4c11", "email": "admin@example.com" },
	"token": { "name": "Provisioning", "scopes": ["mailboxes:write", "monitoring:read"], "expiresAt": "2027-03-25T18:12:00.000Z" }
}
```

When a request carries a token, RabbitMail ignores the console's session cookie. Requests with a body must send `Content-Type: application/json`. Unknown fields are refused so a typo does not go unnoticed.

## Errors

Errors return a status code and `{ "error": "..." }`.

| Status | Meaning                                                                                                                          |
| ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | The body is invalid. The message says what is wrong                                                                              |
| `401`  | The token is missing, unknown, revoked or expired. The response has a `WWW-Authenticate: Bearer` header                          |
| `403`  | The token lacks the scope the endpoint needs, is used from an address it does not allow, or the endpoint is only for the console |
| `404`  | The mailbox, domain or other item does not exist                                                                                 |
| `409`  | The change conflicts with the current state, for example a mailbox that already exists                                           |
| `415`  | A request with a body did not send `Content-Type: application/json`                                                              |
| `422`  | The server tried and the other side refused, for example a missing ownership TXT record                                          |
| `429`  | Too many requests. See the limits below                                                                                          |

A missing scope names the scope in the message, for example `This API token needs the mailboxes:write scope`.

## Limits

- Each token can make 300 requests a minute. Each address can make 3000 API requests a minute in total.
- After 10 requests with a wrong or expired token, or from an address the token does not allow, one address gets `429` for API tokens until 15 minutes have passed since the first failure. The audit log sums failed attempts up as failed administrator sign-ins.

## Audit log

Every change a token makes is written to the console's audit log, with the token's name as the actor, for example `API token Provisioning` with `Added a mailbox`. Reads are not logged one by one. Instead each token shows when it was last used and from which address. Creating and revoking tokens is logged with the name of the administrator.

Checks that change nothing, such as checking blocklists or a domain's public addresses, are not logged.

## Scopes

Each part of the server has a read scope and a write scope. The tables list every endpoint a token can reach. Paths start with `/api/v1/admin`.

### Mailboxes

| Method   | Path                                    | Scope             | Body                                                                                         |
| -------- | --------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| `GET`    | `/mailboxes`                            | `mailboxes:read`  | Query `domain`, `search`, `limit` and `offset`, answers with `total`                         |
| `GET`    | `/mailboxes/:id`                        | `mailboxes:read`  | One mailbox with its limits and usage                                                        |
| `GET`    | `/invitations`                          | `mailboxes:read`  |                                                                                              |
| `GET`    | `/shared-mailboxes`                     | `mailboxes:read`  |                                                                                              |
| `POST`   | `/mailboxes`                            | `mailboxes:write` | A standard mailbox or a zero-access invitation, see below                                    |
| `PUT`    | `/mailboxes/:id/limits`                 | `mailboxes:write` | `{ "storageLimitBytes", "monthlySendLimit", "hourlySendLimit" }`, each a number or `null`    |
| `PUT`    | `/mailboxes/:id/status`                 | `mailboxes:write` | `{ "enabled": true }`                                                                        |
| `POST`   | `/mailboxes/:id/password`               | `mailboxes:write` | No body. Returns `{ "password" }`, signs the mailbox out everywhere and removes its passkeys |
| `POST`   | `/mailboxes/:id/aliases`                | `mailboxes:write` | `{ "address" }`                                                                              |
| `DELETE` | `/mailboxes/:id/aliases/:address`       | `mailboxes:write` |                                                                                              |
| `POST`   | `/mailboxes/:id/two-factor/disable`     | `mailboxes:write` | No body                                                                                      |
| `DELETE` | `/mailboxes/:id`                        | `mailboxes:write` | Deletes the mailbox and all its mail                                                         |
| `DELETE` | `/invitations/:id`                      | `mailboxes:write` |                                                                                              |
| `POST`   | `/shared-mailboxes`                     | `mailboxes:write` | `{ "email", "displayName" }`                                                                 |
| `PUT`    | `/shared-mailboxes/:id`                 | `mailboxes:write` | `{ "showMemberName": true }`                                                                 |
| `POST`   | `/shared-mailboxes/:id/members`         | `mailboxes:write` | `{ "email", "role" }` where `role` is `read`, `reply` or `manage`                            |
| `DELETE` | `/shared-mailboxes/:id/members/:member` | `mailboxes:write` |                                                                                              |

A standard mailbox is created right away on a hosted domain:

```json
{
	"email": "ana@example.com",
	"mode": "standard",
	"password": "a long password the person changes later",
	"limits": { "storageLimitBytes": null, "monthlySendLimit": null, "hourlySendLimit": null }
}
```

A zero-access mailbox cannot be created for someone, because only they may know the password that protects their mail. Send `"mode": "zero-access"` and `"validDays"` in place of `"password"` to get an invitation. The response holds a one-time `secret` that the person uses to create the mailbox.

### Domains

| Method   | Path                                     | Scope           | Body                                                                               |
| -------- | ---------------------------------------- | --------------- | ---------------------------------------------------------------------------------- |
| `GET`    | `/domains`                               | `domains:read`  | Domains with their DNS records, reports and usage                                  |
| `GET`    | `/domains/:id/dns-check`                 | `domains:read`  | Looks up the domain's DNS records now                                              |
| `GET`    | `/domains/:id/dane`                      | `domains:read`  |                                                                                    |
| `GET`    | `/domain-setups`                         | `domains:read`  |                                                                                    |
| `GET`    | `/domain-manager-invitations`            | `domains:read`  |                                                                                    |
| `POST`   | `/domains`                               | `domains:write` | `{ "name", "maxAccounts", "storageLimitBytes", "monthlySendLimit" }`               |
| `PUT`    | `/domains/:id`                           | `domains:write` | `{ "maxAccounts", "storageLimitBytes", "monthlySendLimit" }`                       |
| `POST`   | `/domains/:id/verify`                    | `domains:write` | No body. Checks the ownership TXT record                                           |
| `POST`   | `/domains/:id/endpoint-check`            | `domains:write` | No body. Checks the public addresses from the internet                             |
| `PUT`    | `/domains/:id/catch-all`                 | `domains:write` | `{ "accountId" }`, or `null` to turn it off                                        |
| `PUT`    | `/domains/:id/mta-sts`                   | `domains:write` | `{ "mode" }`: `automatic`, `testing`, `enforce` or `none`                          |
| `PUT`    | `/domains/:id/dane/:hostname`            | `domains:write` | `{ "enabled": true }`                                                              |
| `POST`   | `/domains/:id/alternatives`              | `domains:write` | `{ "name" }`                                                                       |
| `POST`   | `/domains/:id/alternatives/:name/verify` | `domains:write` | No body                                                                            |
| `DELETE` | `/domains/:id/alternatives/:name`        | `domains:write` |                                                                                    |
| `POST`   | `/domains/:id/manager-invitations`       | `domains:write` | `{ "label", "validDays" }`                                                         |
| `DELETE` | `/domain-manager-invitations/:id`        | `domains:write` |                                                                                    |
| `POST`   | `/domain-setups`                         | `domains:write` | `{ "label", "maxAccounts", "storageLimitBytes", "monthlySendLimit", "validDays" }` |
| `DELETE` | `/domain-setups/:id`                     | `domains:write` |                                                                                    |
| `DELETE` | `/domains/:id`                           | `domains:write` | Only a domain without mailboxes                                                    |

### Delivery

| Method | Path                | Scope            | Body                                                            |
| ------ | ------------------- | ---------------- | --------------------------------------------------------------- |
| `GET`  | `/queue`            | `delivery:read`  | Query `search` and `limit` up to 500                            |
| `GET`  | `/mail-trace`       | `delivery:read`  | Query `search`, `direction`, `problems=1`, `limit` and `before` |
| `GET`  | `/blocklists`       | `delivery:read`  |                                                                 |
| `POST` | `/queue/retry`      | `delivery:write` | `{ "ids": [...] }`, `{ "domain" }` or `{ "all": true }`         |
| `POST` | `/queue/remove`     | `delivery:write` | `{ "ids": [...] }` or `{ "domain" }`                            |
| `POST` | `/blocklists/check` | `delivery:write` | No body                                                         |

### Monitoring

| Method | Path                  | Scope             | Body                                                          |
| ------ | --------------------- | ----------------- | ------------------------------------------------------------- |
| `GET`  | `/overview`           | `monitoring:read` |                                                               |
| `GET`  | `/activity`           | `monitoring:read` | Query `scope` (`server`, `domain` or `mailbox`), `id`, `days` |
| `GET`  | `/stats`              | `monitoring:read` | Query `range` (`24h`, `7d` or `30d`)                          |
| `GET`  | `/audit-log`          | `monitoring:read` | Query `limit` and `before`                                    |
| `GET`  | `/edges`              | `monitoring:read` | Edge servers, their status and traffic                        |
| `GET`  | `/edges/:id/activity` | `monitoring:read` |                                                               |
| `GET`  | `/cluster`            | `monitoring:read` | Whether the server is part of a cluster, and its members      |

For graphs in Prometheus or Grafana, the [metrics endpoint](administration.md#metrics) is lighter than polling these.

### Settings

| Method   | Path                      | Scope            | Body                                                                                                          |
| -------- | ------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/settings`               | `settings:read`  |                                                                                                               |
| `GET`    | `/spam`                   | `settings:read`  |                                                                                                               |
| `GET`    | `/relay`                  | `settings:read`  | The relay password is never returned                                                                          |
| `GET`    | `/mail-apps`              | `settings:read`  |                                                                                                               |
| `GET`    | `/web-certificates`       | `settings:read`  | Certificates of built-in HTTPS. `enabled` is false behind a reverse proxy                                     |
| `GET`    | `/metrics`                | `settings:read`  |                                                                                                               |
| `PUT`    | `/settings`               | `settings:write` | The whole `settings` object from `GET /settings` with your changes. Fields left out go back to their defaults |
| `POST`   | `/mail-apps/certificate`  | `settings:write` | No body. Requests a new certificate for mail apps                                                             |
| `POST`   | `/web-certificates/retry` | `settings:write` | No body. Tries failed and waiting web certificates again                                                      |
| `PUT`    | `/metrics`                | `settings:write` | `{ "enabled", "requireToken", "groups" }`                                                                     |
| `GET`    | `/webhooks`               | `settings:read`  | Server webhooks, see below                                                                                    |
| `POST`   | `/webhooks`               | `settings:write` | `{ "url", "events" }`. Returns the signing `secret` once                                                      |
| `POST`   | `/webhooks/:id/test`      | `settings:write` | No body. Sends a `webhook.test` event and returns `{ "ok", "result" }`                                        |
| `DELETE` | `/webhooks/:id`           | `settings:write` |                                                                                                               |

## Server webhooks

RabbitMail can tell a chat channel, a pager or a hosting panel when something on the server changes or needs attention. Add up to five addresses under Settings, Webhooks in the console or with `POST /webhooks`, and choose which events each one gets:

| Event          | Sends                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mailboxes`    | `mailbox.created` and `mailbox.deleted`, for mailboxes made in the console, with a token, by a domain manager, from an invitation or as a shared mailbox                                                                                                                                                                                                  |
| `limits`       | `mailbox.storage_near_limit` and `mailbox.sending_near_limit` when a mailbox uses 90% of its storage or of its monthly messages                                                                                                                                                                                                                           |
| `delivery`     | `delivery.failing` when mail to a domain has waited in the queue for an hour. `mailbox.bounce_rate_high` and `mailbox.complaint_rate_high` when more than 1% of the mail a mailbox sent through the API in seven days went to addresses that do not exist, or more than 0.3% was reported as unwanted. Both count once the mailbox sent to 100 recipients |
| `blocklists`   | `blocklist.listed` when one of the server's sending addresses or domains is on a blocklist                                                                                                                                                                                                                                                                |
| `dns`          | `domain.dns_failing` when a record of a verified domain is missing or differs from the one the domain page suggests                                                                                                                                                                                                                                       |
| `certificates` | `certificate.expiring` when a certificate RabbitMail requested or one you gave it expires within 14 days, or a renewal fails                                                                                                                                                                                                                              |
| `edges`        | `edge.offline` when an edge server that connected before has been offline for 10 minutes                                                                                                                                                                                                                                                                  |

```json
{
	"type": "mailbox.storage_near_limit",
	"timestamp": "2027-01-15T09:30:00.000Z",
	"data": {
		"mailboxId": "7c0e8c8e-3f5a-4a39-9f0e-2b1d1c0a9e11",
		"email": "ana@example.com",
		"usedBytes": 966367641,
		"limitBytes": 1073741824,
		"percent": 90,
		"resolved": false,
		"startedAt": "2027-01-15T09:30:00.000Z"
	}
}
```

A problem is sent once when it starts, with `resolved` set to `false`, and once more with `resolved` set to `true` and a `resolvedAt` time when it is gone, so a receiver can open and close an incident. The monthly sending event is resolved when the month ends. Limits, the queue, blocklist results and certificates are looked at every 15 minutes, edge servers every five minutes and DNS every six hours. Only the checks that a webhook asks for run at all. The fields of every event are listed under Webhook events at `/api/v1/admin/docs`.

Requests are signed the same way as [mailbox webhooks](mailboxes.md#webhooks), following the Standard Webhooks format, and are retried for about 20 hours. The address must use `https` with a valid certificate and must not point to a private network. The console shows the result of the last call for each webhook.

## Only in the console

A token can never reach these, whatever its scopes:

- API tokens themselves, so a token cannot create a stronger token or hide itself
- The administrator email, password, two-factor sign-in and passkeys
- Single sign-on providers and linked sign-ins
- Edge servers, apart from reading their status
- Licenses
- A new metrics token
- Changing the spam filter or the outgoing relay, because a change there could send incoming mail to an outside AI service or route outgoing mail through another server. Tokens with `settings:read` can still read both

Any endpoint not listed on this page is also refused, so a new part of the console stays out of reach of tokens until it is added here on purpose.
