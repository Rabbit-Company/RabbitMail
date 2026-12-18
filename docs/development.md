# Development

## Workspaces

`apps/server` contains the Bun server and its Bun SQL account repository.

`apps/client` contains the framework-free TypeScript and CSS client. Bun bundles it into static files suitable for Cloudflare Pages, and the same build runs inside the desktop app.

`apps/native` wraps the client with Tauri as a desktop app for Linux, Windows and macOS.

`apps/admin` contains the separate framework-free server administration console. It is also built as static files and never receives vault master passwords or private keys.

`apps/edge` contains the edge server, a small relay that receives mail on a VPS for a RabbitMail server elsewhere.

`packages/protocol` contains shared wire and encrypted envelope types.

`packages/smtp` contains the SMTP listener shared by the server and the edge server.

`packages/edge-link` contains both ends of the link between a server and its edge servers.

`packages/acme` is a small ACME client on WebCrypto with no dependencies, which edge servers use to get their certificates. Its tests also issue real certificates from Pebble, the Let's Encrypt test server, when `RABBITMAIL_PEBBLE_DIR` points to a Pebble checkout with its binaries.

`packages/storage` contains filesystem, NFS-compatible filesystem, memory, and S3-compatible blob storage adapters.

`packages/vault` contains client-controlled vault encryption, recovery, master password changes, key replacement and passkey unlock.

## Local commands

```sh
bun install
bun run check
bun test
bun run dev:client
bun run build:client
bun run dev:admin
bun run build:admin
bun run dev:server
bun run dev:native
bun run build:native
```

The client production output is written to `apps/client/dist`. For Cloudflare Pages, use `bun run build:client` as the build command and `apps/client/dist` as the output directory.

### Desktop app

Calendar use and CalDAV setup are described in [calendar.md](calendar.md).

The desktop app needs Rust and the system libraries Tauri lists for each platform. On Linux these are the WebKitGTK 4.1 and libsoup 3 development packages. `bun run dev:native` starts the client development server and opens it in the app window, and `bun run build:native` builds the client and the installers for the current platform into `apps/native/src-tauri/target/release/bundle`. The icons are generated from `apps/native/icon.svg` with `bun run --cwd apps/native icons`.

The app asks for the server address on the sign-in screen. It signs in with a bearer token instead of a cookie and keeps the token in the system keychain, which is the Keychain on macOS, the Credential Manager on Windows, and the Secret Service on Linux. Each token is stored under the address of its server and is sent only to that server. Signing out deletes it. The server accepts requests from the app origins `tauri://localhost` and `http://tauri.localhost` without adding them to `RABBITMAIL_ALLOWED_ORIGINS`. Links in messages open in the default browser or mail app, and the app window can only show its own pages. Android and iOS builds are not set up yet.

The administration console runs at `http://localhost:3002` during development and builds to `apps/admin/dist`. Add its deployed origin to `RABBITMAIL_ALLOWED_ORIGINS`. Cross-site deployments need HTTPS, `RABBITMAIL_COOKIE_SECURE=true`, and `RABBITMAIL_COOKIE_SAME_SITE=None`.

## Local addresses

The Bun client development server uses `http://localhost:3001` and the administration console uses `http://localhost:3002`. Use `http://localhost:3000` as the RabbitMail Server address so browser cookies remain same-site. Both clients normalize `localhost` and `127.0.0.1` during local development to prevent accidental cross-site cookie failures.
