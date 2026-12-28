# 部署 fork 版本到 nas-dev

nas-dev 是 Debian x86-64 主机。以现有服务所属用户登录 `ssh nas-dev`。使用原来的端口、配对入口和 `~/.zxcz/service.env`。

## 发布

在 `build/cli` 合并要发布的提交，由 GitHub Actions 构建。`.github/fork-cli-platform` 选择 `linux-x64` 或 `all`。在 [fork 的 GitHub Releases](https://github.com/pudding240611/zxcz-code/releases) 发布 `v<版本>`，附上 `zxcz-<版本>-linux-x64.tar.gz` 和 `SHA256SUMS`（`t3-…tar.gz` 是兼容的旧归档名）。将最新的 NAS 版本标为 GitHub **Latest** 正式发布，并确保该版本包含 `linux-x64` 包。`X.Y.Z-fork.N` 和无后缀版本都属于 Stable 渠道，即使前者在 GitHub 上标为 prerelease。

旧版 `0.1.13-fork.gaa51d34f` 按 SemVer 高于任何 `0.1.13-fork.N`。首次原生发布从 `0.1.14-fork.N` 开始。`N` 沿用现有工作流的 GitHub Actions `run_number`，例如 `0.1.14-fork.6`。同一个标签只发布一次。

## 首次切换

在 Release 选定带 Linux x64 归档和校验文件的版本，并在目标标签的 `apps/server/src/cloud/bootService.ts` 确认 `BOOT_SERVICE_UNIT_FILE` 为 `zxcz.service`。安装器写出名为 `zxcz` 的入口不代表旧归档也用新单元名。

切换前暂停正在运行的工作，从原有客户端入口记录 `/.well-known/t3/environment` 返回的 `serverVersion` 和 `environmentId`。如果旧的 CMS 更新器曾安装，先禁用并停止 `t3-fork-update.timer`，等已触发的 oneshot 执行完毕。

```sh
systemctl --user disable --now t3-fork-update.timer
systemctl --user show t3-fork-update.service -p ActiveState -p MainPID
```

确认 oneshot 已退出（状态为 `inactive` 或 `failed`，且 `MainPID=0`），再移除旧的服务覆盖配置。

```sh
rm -f ~/.config/systemd/user/t3code.service.d/fork-updates.conf
systemctl --user daemon-reload
```

`zxcz service install` 会直接切换服务，省略数据库迁移预检。旧版 `0.1.13-fork.gaa51d34f` 没有发布原生归档。先停服务，再制作停机快照。保留整个 `userdata`，包括 SQLite 的 WAL/SHM、配对和环境身份。快照中可能含有密钥，存放在仅服务所属用户可访问的位置。

```sh
systemctl --user disable --now t3code.service
systemctl --user show t3code.service -p ActiveState -p MainPID
```

确认 `ActiveState=inactive` 且 `MainPID=0` 后再备份（提前 `disable` 可防止宿主机重启后旧单元再次自启）。在停用前记录旧单元的启用状态，以便需要回退时恢复原状态。

```sh
umask 077
snapshot=$(mktemp -d "$HOME/t3-cutover.XXXXXXXX")
systemctl --user is-enabled t3code.service >"$snapshot/legacy-unit-enabled" || :
cd "$HOME"
set -- .t3/userdata .t3/runtime/versions/0.1.13-fork.gaa51d34f .local/bin/t3
for path in .config/systemd/user/t3code.service* .t3/runtime/service-state.json .t3/service.env; do
  if [ -e "$path" ] || [ -L "$path" ]; then set -- "$@" "$path"; fi
done
tar -cpf "$snapshot/legacy.tar" "$@" &&
  tar -tf "$snapshot/legacy.tar" >/dev/null &&
  printf '%s\n' "$snapshot"
```

确认快照和旧单元状态记录完整。如果原有数据仍在 `~/.t3`，在服务保持停机状态下一次性将 `~/.t3/userdata` 迁至 `~/.zxcz/userdata`，并将 `~/.t3/service.env` 迁入/复制到 `~/.zxcz/service.env`（保留 `0600` 权限）后将其中的 `T3CODE_*` 键重命名为对应的 `ZXCZ_*`。随后用此 fork 的 `scripts/install.sh` 下载并暂存已核实的版本，再通过新入口 `~/.local/bin/zxcz` 激活和检查 `zxcz.service`。此安装器写入新入口，不需要先移走旧的 `~/.local/bin/t3`。

```sh
version='<已核实的目标版本号，不含 v>'
ZXCZ_VERSION="$version" sh /path/to/install.sh &&
  ~/.local/bin/zxcz service install &&
  ~/.local/bin/zxcz service status
```

从原入口再次访问 `/.well-known/t3/environment`，核对 `serverVersion` 已切换且 `environmentId` 与切换前一致。用已配对的 Web 或手机客户端重连并打开已有项目，确认原连接和数据可用。

### 回退首次切换

若切换已安装新版单元，执行 `systemctl --user disable --now zxcz.service`，确认进程已退出。将快照所覆盖路径的现有文件和目录移到另一处保留，并移开此次切换新增的 `~/.local/bin/zxcz`、`zxcz.service` 和 `zxcz.service.d`（若存在）。

用 `tar -xpf "$snapshot/legacy.tar" -C "$HOME"` 恢复旧版停机快照并执行 `systemctl --user daemon-reload`。查看 `legacy-unit-enabled`：原状态为 `enabled`，用 `systemctl --user enable --now t3code.service`；为 `enabled-runtime`，用 `systemctl --user enable --runtime --now t3code.service`；原来未启用则仅用 `systemctl --user start t3code.service`。记录异常时先查明，不自行启用。保持旧更新器停用，核对旧版本、原 `environmentId` 和客户端重连。快照之后产生的变更仍在移出的数据中。

## 日常更新

在 nas-dev 运行 `zxcz update`。脚本中可用 `zxcz update --yes` 接受重启。Web 刷新页面后可在侧栏更新服务器。原生手机端在「设置 → 环境」检查并安装更新。确认前检查环境在线、会话有 `environment:maintain` 权限、策略允许更新、目标版本有该平台的归档及校验文件，并为服务器重启留出窗口。远程更新会预检并试启动新版本，失败时恢复旧版本及更新前的 SQLite 快照。

对已有原生归档且能通过数据库预检的旧版，使用 `zxcz update <版本> --allow-downgrade`。回到 `0.1.13-fork.gaa51d34f` 时恢复首次切换的停机快照。

`ZXCZ_RELEASE_BASE_URL` 只覆盖下载地址。镜像根目录下按 `v<版本>/` 存放归档和 `SHA256SUMS`。为 CLI 导出此变量，远程更新则写入 `~/.zxcz/service.env` 并重启服务。受管策略的 `limits.updates.feedUrl` 优先，也会用镜像根目录的平台更新清单（如 NAS 的 `latest-linux.yml`）替代 `zxcz update` 的 GitHub 版本发现。通过客户端安装公开发现的版本前，确认所用镜像有相同版本的归档和校验文件。[受管策略](../user/managed-policy.md)
