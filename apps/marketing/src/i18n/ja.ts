import type { Messages } from "./en";

export const ja = {
  headline: "コーディングエージェントのための作業場。",
  summary:
    "自分の開発マシンで Codex と Claude Code を動かし、パソコンで始めた作業の次の手順をスマートフォンで確認できます。",
  setup: "ソースから起動",
  source: "ソースコード",
  language: "言語",
  bindTitle: "別のマシンでビルド",
  bind: "プロジェクトを WebCodex Runner に接続すると、エージェントがリモートの作業コピーを編集して検証できます。内蔵ターミナルと Git はローカルのコピーを使います。",
  workflowTitle: "別のエージェントにレビューを依頼",
  workflow:
    "個人開発ワークフローでは、異なるプロバイダーのインスタンスで計画・実装・検証を分担できます。",
  setupIntro:
    "開発マシンに Git と Vite+ をインストールし、使いたいエージェントの CLI を設定します。リポジトリをクローンしてサーバーを起動してください。",
  pair: "ターミナルに表示されたペアリングリンクを開きます。同じ Tailscale ネットワークのスマートフォンを使う場合の起動コマンド",
  guides: "開発ガイド",
  releases: "リリース履歴",
  workflows: "ワークフローガイド",
  remote: "Runner の設定",
  issue: "問題を報告",
  notice:
    "T3 Code の非公式フォークで、zxcz が独立して保守しています。T3 Tools, Inc. との提携関係はなく、同社による保守や承認もありません。",
} satisfies Messages;
