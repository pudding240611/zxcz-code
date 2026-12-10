import { describe, expect, it } from "vite-plus/test";
import { LOCALIZED_PATHS, LOCALES, localizedHref } from "../i18n/locales";
import {
  DEVELOPMENT_GUIDE,
  GITHUB_REPOSITORY_URL,
  REMOTE_ACCESS_GUIDE,
  SOURCE_URL,
  WORKFLOW_GUIDE,
} from "./site";

describe("public fork entry points", () => {
  it("sends visitors to the independent repository and its default branch", () => {
    expect(GITHUB_REPOSITORY_URL).toBe("https://github.com/pudding240611/zxcz-code");
    expect(SOURCE_URL).toBe(`${GITHUB_REPOSITORY_URL}/tree/main`);
    for (const guide of [DEVELOPMENT_GUIDE, REMOTE_ACCESS_GUIDE, WORKFLOW_GUIDE]) {
      expect(guide).toMatch(/^https:\/\/github\.com\/pudding240611\/zxcz-code\/blob\/main\/docs\//);
    }
  });

  it("keeps the source instructions reachable from every localized homepage", () => {
    const links = LOCALES.flatMap(({ code }) =>
      LOCALIZED_PATHS.map((path) => localizedHref(code, path)),
    );
    expect(new Set(links).size).toBe(links.length);
    expect(links).toEqual(expect.arrayContaining(["/", "/download", "/zh", "/zh/download"]));
  });
});
