# Arch Linux packaging

The release script prepares `zxcz-code-bin` and `zxcz-code-nightly-bin` from zxcz Code AppImages. Run it against a fork release containing both x86_64 and ARM64 AppImages to refresh the template versions and checksums.

## Publishing

The release script selects the stable or nightly
package, then updates its version and both architectures' asset names and checksums, builds it
for the host architecture, regenerates `.SRCINFO`, and pushes it to the AUR.

To validate a release on Arch Linux:

```bash
sudo pacman -Syu --needed base-devel github-cli jq namcap
GH_TOKEN=$(gh auth token) RELEASE_TAG="v$VERSION" \
  packaging/aur/scripts/release.sh
```
