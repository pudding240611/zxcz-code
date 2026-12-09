export const en = {
  headline: "A workshop for your coding agents.",
  summary:
    "Run Codex and Claude Code on your own development host. Start a thread at your desk and review the next step from your phone.",
  setup: "Run from source",
  source: "Source code",
  language: "Language",
  bindTitle: "Build on a remote machine",
  bind: "Bind a project to a WebCodex Runner. An agent can edit its remote checkout and run checks there while the built-in terminal and Git stay with your local project.",
  workflowTitle: "Give another agent the review",
  workflow:
    "Use the personal development workflow to plan, implement and verify a change with separate provider instances.",
  setupIntro:
    "Install Git and Vite+ on your development machine and configure an agent CLI. Clone the repository and start the server.",
  pair: "Open the pairing link printed in the terminal. For a phone on the same Tailscale network, start the server with",
  guides: "Development guide",
  releases: "Release history",
  workflows: "Workflow guide",
  remote: "Runner setup",
  issue: "Report an issue",
  notice:
    "An unofficial fork of T3 Code, independently maintained by zxcz. T3 Tools, Inc. does not maintain or endorse this project and has no affiliation with it.",
};

export type Messages = typeof en;
