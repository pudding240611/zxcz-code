<img src="./.github/readme/zxcz-code.svg" width="80" height="80" alt="zxcz Code logo" />

# zxcz Code

在自己的隔离主机或 Linux 开发机上运行 Codex、Claude Code 等编程 Agent。你可以在电脑上开一个任务，出门后用手机浏览器打开同一段会话，查看代码改动或批准下一步操作。仓库和命令行工具都留在开发机上。

**这是基于 T3 Code 源码的非官方分支，由 [zxcz](https://zxcz.de) 独立维护。** 本项目与 T3 Tools, Inc. 无隶属关系。T3 Tools, Inc. 未参与本分支的维护，也未为其背书。[主页](https://zxcz.de) · [上游源码](https://github.com/pingdotgg/t3code) · [商标与品牌政策](./TRADEMARK.md)

zxcz Code is a self-hosted workspace for coding agents. Start a task at your desk and review it from your phone. This unofficial fork of T3 Code is independently maintained by zxcz. T3 Tools, Inc. has no affiliation with the project and does not endorse or maintain it.

## 这个分支加了什么

- **让不同的 Agent 分工。** 启用 Workflows、配置至少两个 Provider 实例后，可以导入个人开发工作流。用 `review` 让多个 Agent 评审方案；在本地检出目录用 `develop` 实施、运行检查，再由另一个实例验收。[工作流示例](https://github.com/pudding240611/zxcz-code/blob/main/docs/user/workflows.md#run-multi-agent-development-on-one-machine)
- **按剩余额度选模型。** 给同一个工作流角色配置多个候选模型和优先顺序。有额度余量时可以先用高推理配置，再按设定顺序尝试其他候选。每次选择的模型和理由都可以在运行记录里查看。[额度选择规则](https://github.com/pudding240611/zxcz-code/blob/main/docs/user/workflows.md#choose-an-agent-by-available-quota)
- **A+ 远程隔离工作区。** 控制面和 AI 账号留在单一控制中枢（control hub），无 AI 账号的隔离执行节点只运行独立的 **[zxcz-runner](https://github.com/pudding240611/zxcz-runner)** sandboxed runner，通过 MCP 网关与四层薄适配边界安全开发远端仓库。[A+ 架构说明](./docs/REMOTE_WORKSPACES_A_PLUS.md)

## 关联项目 · Related Projects

- **[zxcz-runner](https://github.com/pudding240611/zxcz-runner)** — 面向 zxcz Code A+ 远程工作区的独立 Runner 与 MCP 网关仓库（基于 [yyjeqhc/webcodex](https://github.com/yyjeqhc/webcodex) 独立维护与精简演进），负责在无 AI 账号的远端开发机或隔离容器内承载文件读写、Git 审查与命令作业执行。

  Companion standalone Runner & MCP gateway repository for zxcz Code A+ remote workspaces (independently maintained and slimmed down from [yyjeqhc/webcodex](https://github.com/yyjeqhc/webcodex)). Runs on account-free remote machines or isolated containers to execute repository reads, edits, Git inspection, and shell jobs.

## 从源码运行 · Run from source

在开发机上安装 Git 和 [Vite+](https://viteplus.dev/guide/)，并配置至少一个你要使用的 Agent CLI。以下命令会检出包含上述功能的开发分支。

```sh
git clone --branch main https://github.com/pudding240611/zxcz-code.git zxcz-code
cd zxcz-code
vp i
vp run dev
```

在浏览器打开终端打印的**配对链接**。如果开发机和手机已加入同一个 Tailscale 网络，将最后一条命令换成 `vp run dev --share`，然后在手机浏览器打开它打印的链接。[开发环境说明](./docs/operations/00_development.md#running-dev-servers)

For remote access from a phone on the same Tailscale network, use `vp run dev --share` and open the pairing URL printed in the terminal.

## 构建与反馈

CLI 打包使用专门的 `build/cli` 分支，推送到该分支时默认构建 Linux x64。手动运行 **Build fork CLI** 时，选择 `build/cli`，填写版本，再选择 Linux x64、Linux arm64、macOS arm64 或全部平台。[构建工作流](https://github.com/pudding240611/zxcz-code/actions/workflows/fork-cli.yml)

使用这个分支碰到问题，请附上提交号、操作系统和复现步骤，方便定位到对应版本。[提交 Issue](https://github.com/pudding240611/zxcz-code/issues)

## 许可与署名

感谢 T3 Tools, Inc. 和上游贡献者提供项目的代码基础。源码采用 MIT 许可证，保留上游版权与许可声明。上游名称、图标及其他品牌资产受其商标政策约束。[MIT 许可证](./LICENSE) · [商标与品牌政策](./TRADEMARK.md)
