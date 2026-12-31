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

function outputMetricDefinitions(html: string): ReadonlyArray<string> {
  const match = html.match(/<div[^>]*><dt[^>]*>Output<\/dt>(.*?)<\/div>/);
  expect(match).not.toBeNull();
  return [...match![1]!.matchAll(/<dd[^>]*>(.*?)<\/dd>/g)].map((entry) => entry[1]!);
}

describe("UsageTotals", () => {
  it("renders reasoning token detail under Output when reasoningTokens > 0", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals merged={{ ...baseTotals, reasoningTokens: 45_000 }} loading={false} />
      </GTProvider>,
    );

    expect(outputMetricDefinitions(html)).toEqual(["200K", "incl. 45K reasoning"]);
  });

  it("omits reasoning token detail under Output when reasoningTokens is 0", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals merged={{ ...baseTotals, reasoningTokens: 0 }} loading={false} />
      </GTProvider>,
    );

    expect(outputMetricDefinitions(html)).toEqual(["200K"]);
  });
});
