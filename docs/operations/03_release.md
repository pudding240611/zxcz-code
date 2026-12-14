# zxcz Code releases

Build the fork via **Build fork CLI** (`workflow_dispatch` on `main` or `build/cli`), or push to the dedicated `build/cli` branch to package the target selected in `.github/fork-cli-platform`. Manual runs (`workflow_dispatch`) let you select `linux-x64`, `linux-arm64`, `macos-arm64`, or `all`, specify a `X.Y.Z-fork.N` version, and optionally set `publish=true`. Each target builds the web client, embeds it in the CLI, packages the resource monitor, smoke-tests the `zxcz-<version>-<platform>-<arch>.tar.gz` archive, and writes `SHA256SUMS`.

- **Build only (`publish=false`, default)**: uploads per-platform `zxcz-code-<version>-<key>` workflow artifacts (`zxcz-*.tar.gz` + `SHA256SUMS`) without creating a GitHub Release.
- **Build and publish (`publish=true`)**: runs an isolated `publish-release` job (`contents: write`) after all selected targets pass, verifies every per-platform `SHA256SUMS`, assembles a combined `SHA256SUMS`, and creates release `v<version>` targeting `GITHUB_SHA` in [this fork’s GitHub Releases](https://github.com/pudding240611/zxcz-code/releases) (idempotent if `v<version>` already exists with the same commit and assets).

For manual publishing, use the tag `v<version>` and include every advertised `zxcz-*.tar.gz` platform archive alongside a combined `SHA256SUMS`. See the [deployment guide](06_nas-dev-deployment.md) for version ordering, testing an existing installation and rollback, and [borrowing from upstream](07_upstream-sync.md) for adopting selected upstream fixes.

The npm package, hosted web client, signed desktop builds and mobile stores each require publisher credentials owned by the fork. Source builds are documented in [the installation guide](../user/install.md). For upstream maintainers’ own release procedures, see the [T3 Code release runbook](https://github.com/pingdotgg/t3code/blob/main/docs/operations/03_release.md).
