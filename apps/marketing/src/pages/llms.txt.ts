import type { APIRoute } from "astro";
import {
  GITHUB_REPOSITORY_URL,
  SOURCE_URL,
  DEVELOPMENT_GUIDE,
  FILE_URL,
  WORKFLOW_GUIDE,
  REMOTE_ACCESS_GUIDE,
} from "../lib/site";
export const GET: APIRoute = () =>
  new Response(
    `# zxcz Code

A self-hosted workspace for coding agents, independently maintained by zxcz. This is an unofficial fork of T3 Code with no affiliation with or endorsement from T3 Tools, Inc.

- [Source code](${SOURCE_URL})
- [Run from source](${DEVELOPMENT_GUIDE})
- [Remote access and multi-environment setup](${REMOTE_ACCESS_GUIDE})
- [Multi-agent workflows](${WORKFLOW_GUIDE})
- [Release history](${GITHUB_REPOSITORY_URL}/releases)
- [MIT license](${FILE_URL}LICENSE)
- [Security](${FILE_URL}SECURITY.md)
`,
    { headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
