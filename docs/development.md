# Development

## Workspaces

`apps/server` contains the Bun server and its Bun SQL account repository.

`apps/client` contains the framework-free TypeScript and CSS client. Bun bundles it into static files suitable for Cloudflare Pages, and the same build runs inside the native apps.

`apps/native` wraps the client with Tauri for Linux, Windows, macOS and Android.

`apps/admin` contains the separate framework-free server administration console. It is also built as static files and never receives vault master passwords or private keys.

`apps/edge` contains the edge server, a small relay that receives mail on a VPS for a RabbitMail server elsewhere.

`packages/protocol` contains shared wire and encrypted envelope types.

`packages/smtp` contains the SMTP listener shared by the server and the edge server.

`packages/edge-link` contains both ends of the link between a server and its edge servers.

`packages/acme` connects edge servers and the mail app certificate to [@rabbit-company/acme](https://github.com/Rabbit-Company/ACME-JS), our ACME client on Web Crypto. It keeps RabbitMail's stored certificate and account format and the DANE hooks. The client and its tests against Pebble, the Let's Encrypt test server, live in that repository.

`packages/openpgp` and `packages/smime` contain our own OpenPGP and S/MIME implementations for end-to-end encrypted mail. `packages/smime/src/roots.ts` holds the certificate authorities that Mozilla trusts for email as base64 DER, one per line, with the version of the list in `ROOTS_SOURCE`. To refresh it, take the email bundle of a current `ca-certificates` package (`/etc/pki/ca-trust/extracted/pem/email-ca-bundle.pem` on Fedora) or build one from Mozilla's `certdata.txt` with curl's `mk-ca-bundle -p EMAIL_PROTECTION:TRUSTED_DELEGATOR`, replace the list with the certificates of that file, update `ROOTS_SOURCE` and run `bun test` in `packages/smime`, which checks that every entry is a certificate authority.

`packages/storage` contains filesystem, NFS-compatible filesystem, memory, and S3-compatible blob storage adapters.

`packages/vault` contains client-controlled vault encryption, recovery, master password changes, key replacement and passkey unlock. Passkey sign-in is checked on the server with `@rabbit-company/webauthn` in `apps/server/src/services/passkeys.ts`.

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

Calendar use and CalDAV setup are described in [calendar.md](calendar.md), and contacts and CardDAV in [contacts.md](contacts.md).

The desktop app needs Rust and the system libraries Tauri lists for each platform. On Linux these are the WebKitGTK 4.1 and libsoup 3 development packages. `bun run dev:native` starts the client development server and opens it in the app window, and `bun run build:native` builds the client and the installers for the current platform into `apps/native/src-tauri/target/release/bundle`. The icons are generated from `apps/native/icon.svg` with `bun run --cwd apps/native icons`.

The app asks for the server address on the sign-in screen. It signs in with a bearer token instead of a cookie and keeps the token in the system keychain, which is the Keychain on macOS, the Credential Manager on Windows, and the Secret Service on Linux. Each token is stored under the address of its server and the mailbox it belongs to, and is sent only to that server. Signing out deletes it. The server accepts requests from the app origins `tauri://localhost` and `http://tauri.localhost` without adding them to `RABBITMAIL_ALLOWED_ORIGINS`. Links in messages open in the default browser or mail app, and the app window can only show its own pages. iOS builds are not set up yet.

#### Android app

The Android app uses the same client UI and signs in to any RabbitMail server over HTTPS. It keeps session tokens encrypted with a key in Android Keystore and uses Android's file picker to save attachments, message sources and key exports. The Android back button closes the current dialog or returns to the message list before leaving the app. Push notifications use the UnifiedPush connector library. A UnifiedPush distributor such as ntfy has to be installed on the device to receive them.

Install the Android SDK, NDK 29.0.14206865, Java 21 and the four Android Rust targets. Set `ANDROID_HOME` and `NDK_HOME`, then run `bun run dev:android` for an emulator or connected device, or `bun run build:android` for an APK. If the emulator crashes while it starts, its software renderer is the usual cause, and `-gpu host` avoids it. The generated Gradle project is kept in `apps/native/src-tauri/gen/android`. The release workflow builds an APK and, when signing is configured, an Android App Bundle.

To publish installable Android releases, create a release keystore and keep a secure backup. For example, run `keytool -genkeypair -v -keystore rabbitmail-release.keystore -alias rabbitmail -keyalg RSA -keysize 3072 -validity 10000`, then store the file and passwords outside the repository. Add these GitHub Actions secrets: `ANDROID_KEYSTORE` with the base64 encoded keystore file, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD`. The workflow writes the signing properties only on the runner. Without the signing secrets it compiles an unsigned APK to check the build and does not upload it. Keep the same keystore for later releases so Android can install updates over existing copies. Android updates are installed through the app store or by downloading a newer signed APK.

#### Google Play

The store listing lives in `fastlane/metadata/android/en-US` in the layout that fastlane supply reads: the title, the short and full descriptions, the 512 pixel icon and the 1024 by 500 feature graphic. The feature graphic is rendered from `apps/native/feature-graphic.svg`. The seven phone screenshots in `images/phoneScreenshots` show the demo mailbox in the Android emulator, 1080 by 1920 with a caption above each, which is the 9:16 shape Play shows best. Release notes for a version go in `changelogs/<versionCode>.txt`, at most 500 characters, where the version code is the major version times 1,000,000 plus the minor version times 1,000 plus the patch.

Before the first release, set up the app in Play Console:

1. Create the app with the package name `com.rabbitcompany.rabbitmail`, as a free app in the Communication category.
2. Turn on Play App Signing and upload the `RabbitMail_<version>_android.aab` from a GitHub release. The release keystore then acts as the upload key. Keep using it for every later upload.
3. Under App content, set the privacy policy to `https://rabbitemail.org/privacy` and, for account deletion, give `https://rabbitemail.org/delete-account`. Accounts can be deleted in the app under Settings, Account, Delete account.
4. For app access, say that the app needs an account on a RabbitMail server, and that reviewers can choose Explore demo on the sign-in screen, which needs no account. Add a test account on a public server as well if review asks for one.
5. In the Data safety form, declare that the app sends the e-mail address, name, messages, contacts, calendar events and files the user attaches to the server the user signs in to, and for accounts connected directly to the IMAP, SMTP, CalDAV and CardDAV servers the user enters, for app functionality and account management, encrypted in transit, not shared with third parties, and that users can delete it. The app collects nothing for the developer and has no analytics, advertising or crash reporting. Background mail checks use WorkManager and need no special declaration.
6. Fill in the content rating questionnaire, choose 13 and older as the target audience, and declare no ads.
7. New personal developer accounts must run a closed test with at least 12 testers for 14 days before the first production release. Organization accounts can publish directly.

Release builds allow plain HTTP, so the app can reach a RabbitMail server on a local network. Play accepts this, but data sent to such a server is not encrypted in transit, so answer the Data safety question about encryption in transit with that in mind.

#### Direct mail server accounts

Continue with Google and Continue with Microsoft appear only when the app is built with OAuth client IDs, which are read at build time from these environment variables:

- `RABBITMAIL_GOOGLE_CLIENT_ID` and `RABBITMAIL_GOOGLE_CLIENT_SECRET`, from an OAuth client of type Desktop app in Google Cloud. Google treats the secret of a desktop client as public. The app asks for the scope `https://mail.google.com/`, which Google lists as restricted, so until the app passes Google's verification only the test users of the consent screen can sign in.
- `RABBITMAIL_MICROSOFT_CLIENT_ID`, from an app registration in Microsoft Entra that allows accounts in any organization and personal Microsoft accounts. Add the platform Mobile and desktop applications with the redirect URI `http://127.0.0.1/callback`, and the delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send` and `offline_access` from Office 365 Exchange Online.

Both providers redirect to `127.0.0.1` on a random port, which they accept for installed apps. Without the variables the buttons are hidden, and Gmail still works with an app password.

To try the IMAP and SMTP code locally, any test server works, for example GreenMail, which offers IMAPS and SMTPS with a self-signed certificate that the app asks to trust. The Android emulator reaches the computer at `10.0.2.2`. CalDAV and CardDAV can be tried the same way with Radicale over HTTPS. JMAP can be tried against a RabbitMail server started with `RABBITMAIL_JMAP_ENABLED=true`, behind any proxy that adds HTTPS, because the app refuses JMAP without TLS. Set `RABBITMAIL_PUBLIC_URL` to the address of that proxy, which is the address the server hands to the app.

#### Desktop updates

Release builds can check `latest.json` on the latest GitHub release for signed updates. The app checks at startup and every 12 hours, then asks before downloading, installing and restarting. The About settings tab has a manual check. Linux AppImage builds can replace themselves. Debian and RPM installs show the new release and let the user install it using their normal package method. Development builds do not check for updates.

The signing public key is in `apps/native/src-tauri/tauri.updater.conf.json`. The matching private key is in the Git-ignored `apps/native/src-tauri/rabbitmail-updater.key` on the machine where the key was generated. Store a secure backup before relying on updates. Set the GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` to the complete contents of that private key. This key has no password, so `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` can remain unset. Keep the private key out of Git and do not replace it after publishing updater-enabled builds, since installed copies trust only the current public key.

When that secret is present, `.github/workflows/release.yml` builds the updater feature with `tauri.updater.conf.json`. Tauri signs the update bundles and Tauri Action publishes `latest.json` alongside the release assets. Without the secret, the workflow still publishes normal desktop installers without in-app updates. For a local signed build, set `TAURI_SIGNING_PRIVATE_KEY` to the private key file path and run `bun run --cwd apps/native build --features updater --config src-tauri/tauri.updater.conf.json`.

The administration console runs at `http://localhost:3002` during development and builds to `apps/admin/dist`. Add its deployed origin to `RABBITMAIL_ALLOWED_ORIGINS`. Cross-site deployments need HTTPS, `RABBITMAIL_COOKIE_SECURE=true`, and `RABBITMAIL_COOKIE_SAME_SITE=None`.

## Local addresses

The Bun client development server uses `http://localhost:3001` and the administration console uses `http://localhost:3002`. Use `http://localhost:3000` as the RabbitMail Server address so browser cookies remain same-site. Both clients normalize `localhost` and `127.0.0.1` during local development to prevent accidental cross-site cookie failures.
