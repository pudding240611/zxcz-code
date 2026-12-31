import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { UsageTotals } from "./UsagePage";

beforeAll(() => {
  initializeGT({ defaultLocale: "en", locales: ["en"] });
});

const baseTotals = {
  totalTokens: 1_500_000,
  cachedInputTokens: 900_000,
  uncachedInputTokens: 400_000,
  outputTokens: 200_000,
  reasoningTokens: 0,
  costQuality: {
    cacheSavingsUsd: 12.5,
    providerReportedShare: 1,
    modelPricedShare: 0,
    unpricedRecords: 0,
    unpricedShare: 0,
  },
} as const;

describe("UsageTotals", () => {
  it("renders reasoning token detail under Output when reasoningTokens > 0", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals merged={{ ...baseTotals, reasoningTokens: 45_000 }} loading={false} />
      </GTProvider>,
    );

    expect(html).toContain(">Output</dt>");
    expect(html).toContain(">200K</dd>");
    expect(html).toContain("incl. 45K reasoning");
  });

  it("omits reasoning token detail under Output when reasoningTokens is 0", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals merged={{ ...baseTotals, reasoningTokens: 0 }} loading={false} />
      </GTProvider>,
    );

    expect(html).toContain(">Output</dt>");
    expect(html).toContain(">200K</dd>");
    expect(html).not.toContain("reasoning");
  });
});
