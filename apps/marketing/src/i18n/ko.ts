import type { Messages } from "./en";

export const ko = {
  headline: "코딩 에이전트를 위한 작업실.",
  summary:
    "개인 개발 머신에서 Codex와 Claude Code를 실행하세요. 컴퓨터에서 작업을 시작하고 휴대폰에서 다음 단계를 검토할 수 있습니다.",
  setup: "소스에서 실행",
  source: "소스 코드",
  language: "언어",
  bindTitle: "별도 머신에서 빌드",
  bind: "프로젝트를 WebCodex Runner에 연결하면 에이전트가 원격 작업 사본을 편집하고 검사할 수 있습니다. 내장 터미널과 Git은 로컬 사본을 사용합니다.",
  workflowTitle: "다른 에이전트에 검토 맡기기",
  workflow:
    "개인 개발 워크플로를 사용하면 서로 다른 프로바이더 인스턴스가 계획, 구현, 검증을 분담합니다.",
  setupIntro:
    "개발 머신에 Git과 Vite+를 설치하고 사용할 에이전트 CLI를 설정하세요. 저장소를 복제하고 서버를 시작합니다.",
  pair: "터미널에 표시된 페어링 링크를 여세요. 같은 Tailscale 네트워크의 휴대폰을 연결하려면 다음 명령으로 서버를 시작하세요",
  guides: "개발 가이드",
  releases: "릴리스 기록",
  workflows: "워크플로 가이드",
  remote: "Runner 설정",
  issue: "문제 신고",
  notice:
    "zxcz가 독립적으로 관리하는 T3 Code의 비공식 포크입니다. T3 Tools, Inc.와 제휴 관계가 없으며 해당 회사에서 관리하거나 보증하지 않습니다.",
} satisfies Messages;
