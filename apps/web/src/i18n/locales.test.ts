import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", undefined, "en", "en"],
    ["system", "zh", "zh", "zh"],
    ["en", "zh", "en", "en"],
    ["zh", "en", "zh", "zh"],
    ["de", null, "de", "de"],
  ] as const)("%s with server language %j", (language, serverLanguage, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, serverLanguage)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });
});
