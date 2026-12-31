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

function metricDefinitions(html: string, label: string): ReadonlyArray<string> {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = html.match(new RegExp(`<div[^>]*><dt[^>]*>${escapedLabel}<\\/dt>(.*?)<\\/div>`));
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

    expect(metricDefinitions(html, "Output")).toEqual(["200K", "incl. 45K reasoning"]);
  });

  it("omits reasoning token detail under Output when reasoningTokens is 0", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals merged={{ ...baseTotals, reasoningTokens: 0 }} loading={false} />
      </GTProvider>,
    );

    expect(metricDefinitions(html, "Output")).toEqual(["200K"]);
  });

  it("renders cache hit rate percentage when cached input tokens are positive", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals merged={baseTotals} loading={false} />
      </GTProvider>,
    );

    expect(metricDefinitions(html, "Cache hit rate")).toEqual(["69.2%"]);
  });

  it("renders 0.0% cache hit rate when cached input is 0 and uncached input is positive", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals
          merged={{
            ...baseTotals,
            cachedInputTokens: 0,
            uncachedInputTokens: 400_000,
          }}
          loading={false}
        />
      </GTProvider>,
    );

    expect(metricDefinitions(html, "Cache hit rate")).toEqual(["0.0%"]);
  });

  it("renders an em dash placeholder without NaN% when total input tokens are zero", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <UsageTotals
          merged={{
            ...baseTotals,
            totalTokens: 0,
            cachedInputTokens: 0,
            uncachedInputTokens: 0,
            outputTokens: 0,
          }}
          loading={false}
        />
      </GTProvider>,
    );

    expect(metricDefinitions(html, "Cache hit rate")).toEqual(["—"]);
    expect(html).not.toContain("NaN");
  });

  it("renders an em dash placeholder when either input token count is negative", () => {
    for (const counts of [
      { cachedInputTokens: -1, uncachedInputTokens: 2 },
      { cachedInputTokens: 2, uncachedInputTokens: -1 },
    ]) {
      const html = renderToStaticMarkup(
        <GTProvider locale="en" translations={{}}>
          <UsageTotals
            merged={{
              ...baseTotals,
              ...counts,
            }}
            loading={false}
          />
        </GTProvider>,
      );

      expect(metricDefinitions(html, "Cache hit rate")).toEqual(["—"]);
      expect(html).not.toContain("NaN");
    }
  });
});
