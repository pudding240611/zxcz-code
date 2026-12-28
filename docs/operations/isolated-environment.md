# 隔离环境部署

> **提示：** 若目标是**无 AI 账号的远端 Mac / VPS 直接开发**，请优先使用 [A+ 远程工作区架构](../REMOTE_WORKSPACES_A_PLUS.md)（仅在远端容器运行支持 `X-Zxcz-MCP-*` 协议头的匹配 [`zxcz-runner`](https://github.com/pudding240611/zxcz-runner)，并与主控工作台四节点同步升级，AI CLI 集中在主控工作台）。本文档仅适用于需要独立运行完整 `zxcz` 服务端的隔离环境。

模板用于运行独立隔离实例：在 Linux 容器内启动 `zxcz serve`，只挂载一个授权检出和一个独立状态卷。源码模式从固定提交构建 Linux x64 或 ARM64 CLI；预编译模式使用同一版本的已校验发布归档。

模板默认关闭内置 MCP。

## 三步启动

1. **选引擎。** Linux 用 [rootless Docker](https://docs.docker.com/engine/security/rootless/) 和 Docker Compose v2，或 rootless Podman 加 Compose provider。Podman 的基本模式把下方 `docker compose` 换成 `podman compose`，自检前加 `ENGINE=podman`。Apple Silicon Mac 用 OrbStack 或 Colima 的 Linux VM，使用原生 ARM64。只共享专用检出，不额外挂载主目录。
2. **授权目录。** 进入 `deploy/isolated-environment`，运行 `cp .env.example .env`。在 `.env` 为每个环境填写不同且稳定的 `COMPOSE_PROJECT_NAME`，需要时改 `HOST_PORT`。Compose 会为该项目创建专用状态卷，不要给不同的检出复用同一个项目名。用以下命令检查并设置项目路径，检查失败就不要启动。不要选包含个人密钥的目录，或 `.git` 指向授权目录之外的 linked worktree。

   如需在「已链接环境」里区分多个容器，可在 `.env` 填 `ZXCZ_ENVIRONMENT_NAME=devbox-a` 或 `devbox-b`；留空仍为 `devbox`。使用 1–63 个小写字母、数字或连字符，首尾用字母或数字。请用中性代号，不要填真实主机名、用户名或域名。此项只改容器 hostname，不改 Compose 项目名和状态卷；`docker compose config` 可预览，容器重建后才生效。自检核对运行中容器的配置和实际 hostname，不读取未应用的编辑。

   ```sh
   PROJECT_DIR=$(bash verify-isolation.sh --check-project /absolute/path/to/project) &&
     export PROJECT_DIR
   ```

   在启用 SELinux 的 Linux 上，若专用项目目录需要容器标签，按本机 Podman 或 Docker 的方式仅为该检出设置，不给整个主目录重新打标签。遇到不可写，先核对 rootless UID 映射和 VM 共享，只给专用检出必要权限；不要使用 root、`--privileged` 或改整个主目录权限。

3. **启动并验证。** 执行：

   ```sh
   docker compose config
   docker compose up -d --build
   bash verify-isolation.sh "$PROJECT_DIR"
   ```

   若宿主机内存较小（例如 2 GiB 无 Swap 的 VPS），可改用校验固定 SHA-256 摘要的 `Dockerfile.release` 直接安装 GitHub Release 归档，跳过源码全量编译：

   ```sh
   # 基本模式首次启动或全栈启动
   ZX_DOCKERFILE=Dockerfile.release docker compose up -d --build
   # 受控出口模式首次启动（启动 egress、ingress 与 server）
   ZX_DOCKERFILE=Dockerfile.release docker compose -f compose.egress.yml --profile egress up -d --build
   # 仅升级已在运行的 server 容器时，可在末尾追加 server
   ```

   配对后在界面添加 `/workspace/project`。用与启动时相同的 Compose 文件和 profile 执行 `docker compose exec server zxcz --version`，确认实际运行的 CLI 版本。拉取 `main` 不会自动更换正在运行的容器。首次源码构建会拉取源码和依赖，可能较慢。`docker compose down` 保留卷；除非明确要删除环境数据和登录态，否则不要加 `-v`。

若试跑过使用全局 `zxcz-isolated-state` 卷的早期草稿，新配置不会迁移或删除旧卷。需要保留数据或登录态时，先停旧组合并确认旧卷只属于该环境，再决定如何备份；不要给多个环境复用旧卷。

## 连接 Mac 和 iOS

服务只发布到宿主机 loopback。将 `PAIR_BASE` 设为客户端可达的 URL，使用与启动时相同的 Compose 文件、profile 和工程名：

```sh
docker compose exec server zxcz auth pairing create --ttl 5m --base-url "$PAIR_BASE"
```

- **本机或有 SSH 的 Mac：** 本机使用已发布端口的 loopback URL。远程 Mac 可用普通 SSH 到宿主机的本地端口转发，再使用 Mac 的 loopback URL。不要使用可能在宿主机另启服务的桌面 SSH 安装流程。
- **Mac 或 iOS 经 HTTPS 直连：** 设备加入同一 tailnet，启用 MagicDNS 和 HTTPS。在**宿主机**设置 `HOST_PORT` 为已发布端口，按 [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) 执行 `tailscale serve --bg "http://localhost:$HOST_PORT"`。只通过 tailnet 策略授权所需设备，不用 Funnel。以输出的 HTTPS 地址为 `PAIR_BASE`；原生客户端在 **Settings → Environments → Add environment** 填此地址和一次性 `Token`，浏览器使用 `Pair URL`。每台设备签发一个新 token；不要分享可能包含临时配对信息的容器日志。
- **接入控制中枢（Peer Link）：** 若要由常驻 VPS 中枢跨机委派任务到此隔离环境，在两边开启 **Settings → Labs → Linked environments**，先让中枢通过 tailnet HTTPS（`tailscale serve`）可达此环境，再在隔离环境签发 Peer Link 配对码并在中枢完成链接。高敏环境只授所需最小权限，不要开 `full-access` Peer Link。

## 在环境内登录 Provider

两个 Dockerfile 都把模板中的 `policy.json` 复制到生产读取路径 `/etc/zxcz/policy.json`，只允许 `antigravity`、`codex`、`claudeAgent`。文件由 root 拥有，运行时仍是非 root 的 `dev`；Compose 的只读根文件系统阻止运行中的进程改写 policy。修改允许列表后重建镜像并重建容器，用 `docker compose exec server zxcz policy show` 检查已加载策略。

用 `docker compose exec server bash` 以 `dev` 进入同一容器。npm 全局前缀已设为 `/state/.local`（位于持久化状态卷且已在 `PATH` 中），不需要 sudo。也可直接用配套脚本安装或更新 `claude`、`codex`、`agy`。镜像固定的是 zxcz CLI；脚本选择的 Provider CLI 版本不随镜像锁定：

```sh
docker compose exec -T server bash -s -- --claude --codex < install-provider-clis.sh
# 若未开启受控出口，或已在 allowed-domains.txt 放行
# antigravity-cli-auto-updater-974169037036.us-central1.run.app 与 storage.googleapis.com，
# 可用 --all 同时安装并校验 agy
```

- **Claude Code / Codex：** 容器内直接通过 npm 装入 `/state/.local/bin`（兼容受控出口的 `registry.npmjs.org` 白名单），例如 `npm install -g @anthropic-ai/claude-code @openai/codex`，也可按 [Claude Code 安装指南](https://code.claude.com/docs/en/setup) 或 [Codex 安装指南](https://developers.openai.com/codex/cli) 安装。Claude 订阅用 `claude auth login`（不加面向 API 计费的 `--console`）；Codex 在账户或工作区允许设备码时可用 `codex login --device-auth`。在自己的浏览器完成官方流程后，用 `claude auth status` 或 `codex login status` 检查。
- **Antigravity (`agy`)：** 在宿主机从官方 manifest（`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json`，ARM64 为 `linux_arm64.json`）获取对应 Linux 架构的 `.tar.gz` 归档与 `sha512`，校验 SHA-512 并解压出其中的 `antigravity` 可执行文件后，复制到容器 `/state/.local/bin/agy`（权限 `0755`，并建 `/state/.local/bin/antigravity` 软链）；若启用了受控出口模式，按需将 Antigravity 运行时用到的 Google API 域名加入 `allowed-domains.txt` 并重建 `egress` 容器。

镜像没有预装账号和凭证。不要复制宿主机登录文件、挂载 SSH agent 或借用宿主机 HOME。容器的 `HOME` 和 `ZXCZ_HOME` 都是 `/state`，登录态和 `userdata` 保存在同一独立卷。卷与备份按凭证保管；环境内以同一用户运行的程序也能读该卷。

## 可选：限制网络出口

需 Docker Engine 28 或更新版本，以及支持 `!reset` 的 Docker Compose（2.24.4+）。先用原组合 `down`，保留同一个 `COMPOSE_PROJECT_NAME` 以继续使用该环境的状态卷，再**单独**使用以下文件，不与基本模式合并：

```sh
docker compose -f compose.egress.yml --profile egress config
docker compose -f compose.egress.yml --profile egress up -d --build
bash verify-isolation.sh --egress "$PROJECT_DIR"
```

应用只连无公网路由的 Docker internal 网络。独立入口转发只指向应用的固定端口，让宿主机 loopback 可以访问；Squid 在另一张网卡上提供受控出站代理，代理端口不发布。编辑 `allowed-domains.txt`，只保留实际需要的 TLS 推理、授权、包源和 Git 域名。白名单默认拒绝未列域名；保留 `registry.npmjs.org` 作为自检的正向对照。

默认 Squid 直接连接白名单站点。按 `parent.conf` 的注释设定自管的 TLS 上游代理后，允许的请求统一经该上游，失败时不回退直连；也在上游配置同样的访问规则。只对经代理的请求改变公网出口，不代表账号匿名。不要提交上游地址或凭证。规则修改后用相同组合重建容器并复跑自检。

出口只支持遵循 HTTP 正向代理的 HTTPS CONNECT。环境变量（包括 Node 的代理开关）是兼容性配置，不是安全边界：不遵循代理的子进程和客户端不能直连，也不支持经此出口走 SSH Git 或任意 UDP。走 Git HTTPS；如登录跳转需要额外域名，先确认官方归属再按需放行。域名名单按 CONNECT 目标控制，既不解密 TLS，也不能区分同一允许域名内的遥测路径。Podman 的增强模式不作兼容承诺，基本模式不限制普通公网流量。

## 隔离边界

容器不继承宿主主目录、真实主机名、引擎套接字或其他未授权挂载；受控出口模式阻断应用直接访问公网。它不是虚拟机安全边界或隐私匿名保证：Linux 内核、CPU、资源或 VM 信息仍可能可见，Git 配置和项目内容也可能带原路径。当前项目和独立状态卷对环境内程序可见；主动发给云模型的代码不受这层边界保护。不要为高敏环境开启 Full access Peer Link 来跨越这层隔离。
