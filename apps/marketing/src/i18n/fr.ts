import type { Messages } from "./en";

export const fr = {
  headline: "Un atelier pour vos agents de développement.",
  summary:
    "Exécutez Codex et Claude Code sur votre machine de développement. Lancez une tâche sur ordinateur et examinez la suite depuis votre téléphone.",
  setup: "Lancer depuis les sources",
  source: "Code source",
  language: "Langue",
  bindTitle: "Compiler sur une autre machine",
  bind: "Associez le projet à un WebCodex Runner. L’agent peut modifier la copie distante et y lancer des vérifications. Le terminal intégré et Git utilisent toujours la copie locale.",
  workflowTitle: "Confier la revue à un autre agent",
  workflow:
    "Le workflow de développement personnel répartit la planification, la réalisation et la vérification entre plusieurs instances de fournisseurs.",
  setupIntro:
    "Installez Git et Vite+ sur votre machine de développement et configurez la CLI d’un agent. Clonez le dépôt et démarrez le serveur.",
  pair: "Ouvrez le lien d’appairage affiché dans le terminal. Pour un téléphone sur le même réseau Tailscale, démarrez le serveur avec",
  guides: "Guide de développement",
  releases: "Versions publiées",
  workflows: "Guide du workflow",
  remote: "Configurer le Runner",
  issue: "Signaler un problème",
  notice:
    "Fork non officiel de T3 Code, maintenu indépendamment par zxcz. T3 Tools, Inc. n’est pas affiliée à ce projet, ne le maintient pas et ne le soutient pas.",
} satisfies Messages;
