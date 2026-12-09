import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createMessageTimeFormatter,
  formatMessageTimestamp,
  getMobileEnvironmentTimeZone,
  setMobileEnvironmentLocale,
  setMobileEnvironmentTimeZone,
} from "./messageTimestamp";

afterEach(() => {
  setMobileEnvironmentTimeZone("UTC");
  setMobileEnvironmentLocale("en");
});

describe("formatMessageTimestamp", () => {
  const now = Date.UTC(2026, 10, 8, 20, 0);
  const time = (date: Date) =>
    date.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });

  it("shows only the time for today, and the day and month for any earlier day in the environment timezone", () => {
    setMobileEnvironmentTimeZone("UTC");
    const today = new Date(Date.UTC(2026, 10, 8, 0, 5));
    const yesterday = new Date(Date.UTC(2026, 10, 7, 23, 55));
    const lastYear = new Date(Date.UTC(2025, 10, 5, 19, 17));
    expect(formatMessageTimestamp(today.toISOString(), now)).toBe(time(today));
    expect(formatMessageTimestamp(yesterday.toISOString(), now)).toBe(
      `${yesterday.toLocaleDateString("en", { month: "numeric", day: "numeric", timeZone: "UTC" })} ${time(yesterday)}`,
    );
    expect(formatMessageTimestamp(lastYear.toISOString(), now)).toBe(
      `${lastYear.toLocaleDateString("en", { month: "numeric", day: "numeric", year: "numeric", timeZone: "UTC" })} ${time(lastYear)}`,
    );
  });

  it("follows changes to the cloud environment time zone independent of host TZ", () => {
    const sameDay = "2026-11-07T04:45:43.877Z";
    const earlierInWeek = "2026-11-04T20:00:00.000Z";
    const nowMs = Date.parse(sameDay);
    const timeIn = (iso: string, timeZone: string) =>
      new Date(iso).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit", timeZone });
    const dayIn = (iso: string, timeZone: string) =>
      new Date(iso).toLocaleDateString("en", { month: "numeric", day: "numeric", timeZone });

    setMobileEnvironmentTimeZone("America/New_York");
    const format24 = createMessageTimeFormatter(true, "en");
    expect(formatMessageTimestamp(sameDay, nowMs)).toBe(timeIn(sameDay, "America/New_York"));
    expect(format24(sameDay, nowMs)).toBe("23:45");

    setMobileEnvironmentTimeZone("Asia/Bangkok");
    expect(formatMessageTimestamp(sameDay, nowMs)).toBe(timeIn(sameDay, "Asia/Bangkok"));
    expect(format24(sameDay, nowMs)).toBe("11:45");
    expect(formatMessageTimestamp(earlierInWeek, nowMs)).toBe(
      `${dayIn(earlierInWeek, "Asia/Bangkok")} ${timeIn(earlierInWeek, "Asia/Bangkok")}`,
    );

    setMobileEnvironmentTimeZone("Invalid/Zone");
    expect(getMobileEnvironmentTimeZone()).toBe("UTC");
  });
});

describe("createMessageTimeFormatter", () => {
  const now = Date.UTC(2026, 0, 1, 20, 0);

  it("follows the hour cycle preference over the locale's hour cycle", () => {
    setMobileEnvironmentTimeZone("UTC");
    const format24 = createMessageTimeFormatter(true, "en-US");
    expect(format24(new Date(Date.UTC(2026, 0, 1, 15, 7)).toISOString(), now)).toBe("15:07");
    expect(format24(new Date(Date.UTC(2026, 0, 1, 0, 7)).toISOString(), now)).toBe("00:07");
    const format12 = createMessageTimeFormatter(false, "en-GB");
    expect(format12(new Date(Date.UTC(2026, 0, 1, 15, 7)).toISOString(), now)).toMatch(
      /^3:07\spm$/i,
    );
  });
});
