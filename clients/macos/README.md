# Native macOS client

This is a standalone SwiftUI and AppKit client for an existing zxcz Code server. It does not embed the web app or Electron. Pair a server to browse projects and threads, start or steer a run, answer approvals, inspect a thread diff, or open the command palette with ⌘K. Pairing credentials stay in the login Keychain; the SQLite cache stores profiles, snapshots, and drafts.

## Build and run

On Apple Silicon with macOS 15 or later, install Xcode Command Line Tools and stable Rust, then run from this directory:

```sh
./scripts/build-macos-app.sh
open dist/zxczCode.app
```

The build targets macOS 15.0 even when your shell sets a different `MACOSX_DEPLOYMENT_TARGET`.

To compile and link without packaging or signing, pass `--build-only`. Generated Swift bindings, Rust libraries, and application bundles are build outputs and are not checked in. The client does not automatically download or install updates. The bundle ID, cache, and Keychain service are shared with earlier native builds: for an isolated device test, use a separate macOS account and a disposable server rather than replacing your installed app.

## Verify

The Rust core can be tested without macOS. The contract and reducer checks use the repository's pinned Node and installed workspace dependencies:

```sh
cargo test --workspace --locked
(cd ../../packages/contracts && node ../../clients/macos/tools/dump-wire-schema.ts --check)
(cd ../../packages/client-runtime && node ../../clients/macos/tools/gen-reducer-goldens.ts --check)
```

The opt-in live test pairs a client, reads a seeded transcript and provider catalog, and reconnects from its cache; it does not send a message. Use a disposable server with a project, a nonempty transcript, and a one-time pairing token. Set `T3_LIVE_TEST_URL` and `T3_LIVE_PAIRING_TOKEN`, then run `cargo test --locked -p zxcz-client-core --test live_e2e -- --ignored`. The test creates its own temporary cache.
