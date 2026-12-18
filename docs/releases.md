# Builds and releases

GitHub Actions run three workflows from `.github/workflows`.

Tests runs on every push and pull request to `main`. It checks formatting, typechecks every workspace, runs `bun test`, builds the client, admin console and edge, checks and tests the desktop app with `cargo fmt`, `cargo clippy` and `cargo test`, and builds every Docker image without pushing it.

Docker images publishes `rabbitcompany/rabbitmail`, `rabbitcompany/rabbitmail-edge`, `rabbitcompany/rabbitmail-rspamd`, `rabbitcompany/rabbitmail-unbound` and `rabbitcompany/rabbitmail-clamav` as `latest` for `linux/amd64` and `linux/arm64` after the tests pass on `main`. Run it by hand with a release tag to publish that release's images again.

Release runs when a GitHub release is published. It first checks that the tag matches the version in the code, then runs the tests, builds the desktop app for Linux (AppImage, deb and rpm), Windows and macOS (universal), zips the client, admin console and edge, and attaches all of them to the release. It also attaches `rabbitmail-server-deploy.zip` and `rabbitmail-edge-deploy.zip`. Each archive contains one Compose file and one env template with the release version pinned. The workflow publishes all five Docker images with version and major version tags.

Before tagging a release, set the version in every package and in the desktop app with:

```sh
bun run bump 1.0.0
```

The workflows need the `DOCKER_HUB_USERNAME` and `DOCKER_HUB_ACCESS_TOKEN` repository secrets.
