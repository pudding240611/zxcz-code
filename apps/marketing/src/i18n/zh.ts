import type { Messages } from "./en";

export const zh = {
  headline: "让编程 Agent 在你的机器上协作。",
  summary:
    "把 Codex、Claude Code 和代码仓库放在自己的开发机上。在电脑上开一个任务，出门后用手机继续查看进度、审核下一步操作。",
  setup: "从源码运行",
  source: "项目源码",
  language: "语言",
  bindTitle: "把编译交给另一台机器",
  bind: "在每台开发机或容器中运行原生 zxcz Code 环境，通过 Tailscale 或 Peer Link 从桌面、网页或移动端无缝连接与协作。",
  workflowTitle: "让另一个 Agent 来评审",
  workflow: "用个人开发工作流，让不同的 Provider 实例分工完成规划、实施和验收。",
  setupIntro: "在开发机上安装 Git 和 Vite+，配置你要使用的 Agent CLI，然后克隆仓库并启动服务。",
  pair: "在浏览器里打开终端打印的配对链接。手机和开发机接入同一 Tailscale 网络后，可用以下命令启动服务",
  guides: "开发指南",
  releases: "发行记录",
  workflows: "工作流指南",
  remote: "远程访问指南",
  issue: "反馈问题",
  notice:
    "本项目是 T3 Code 的非官方分支，由 zxcz 独立维护。T3 Tools, Inc. 与本项目无隶属关系，也未参与维护或为其背书。",
} satisfies Messages;
