import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  formatChatTimestampTooltip,
  formatDayAwareTimestamp,
  formatShortTimestamp,
  formatUpcomingTimestamp,
  getActiveEnvironmentTimeZone,
  setActiveEnvironmentTimeZone,
} from "./timestampFormat";

afterEach(() => {
  setActiveEnvironmentTimeZone("UTC");
});

it("localizes the day period while honoring the configured clock mode in the environment zone", () => {
  setActiveEnvironmentTimeZone("UTC");
  const date = "2026-11-19T18:05:00.000Z";
  expect(formatShortTimestamp(date, "12-hour", "zh")).toBe("下午6:05");
  expect(formatShortTimestamp(date, "24-hour", "zh")).toBe("18:05");
  expect(formatShortTimestamp(date, "locale", "zh")).toBe("18:05");
  expect(formatShortTimestamp(date, "locale", "en")).toBe("6:05 PM");
});

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the viewer's host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});

describe("timestamps follow the active cloud environment time zone (isolated from viewer TZ)", () => {
  const timeIn = (iso: string, timeZone: string) =>
    new Intl.DateTimeFormat("en", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZone,
    }).format(new Date(iso));
  const dayIn = (iso: string, timeZone: string) =>
    new Intl.DateTimeFormat("en", { month: "numeric", day: "numeric", timeZone }).format(
      new Date(iso),
    );

  it("renders the gutter label in the cloud environment zone", () => {
    const sameDay = "2026-11-07T04:45:43.877Z";
    const earlierInWeek = "2026-11-04T20:00:00.000Z";
    const now = Date.parse(sameDay);
    setActiveEnvironmentTimeZone("America/New_York");
    expect([
      formatDayAwareTimestamp(sameDay, "12-hour", now),
      formatDayAwareTimestamp(earlierInWeek, "12-hour", now),
    ]).toEqual([
      timeIn(sameDay, "America/New_York"),
      `${dayIn(earlierInWeek, "America/New_York")} ${timeIn(earlierInWeek, "America/New_York")}`,
    ]);

    setActiveEnvironmentTimeZone("Asia/Bangkok");
    expect([
      formatDayAwareTimestamp(sameDay, "12-hour", now),
      formatDayAwareTimestamp(earlierInWeek, "12-hour", now),
    ]).toEqual([
      timeIn(sameDay, "Asia/Bangkok"),
      `${dayIn(earlierInWeek, "Asia/Bangkok")} ${timeIn(earlierInWeek, "Asia/Bangkok")}`,
    ]);
  });

  it("renders the tooltip in the cloud environment zone", () => {
    const monthEnd = "2026-10-31T20:00:00.000Z";
    setActiveEnvironmentTimeZone("America/New_York");
    expect(formatChatTimestampTooltip(monthEnd, "12-hour")).toBe(
      `${timeIn(monthEnd, "America/New_York")}, 31st October 2026`,
    );

    setActiveEnvironmentTimeZone("Asia/Bangkok");
    expect(formatChatTimestampTooltip(monthEnd, "12-hour")).toBe(
      `${timeIn(monthEnd, "Asia/Bangkok")}, 1st November 2026`,
    );
  });

  it("degrades invalid timezones cleanly to UTC", () => {
    setActiveEnvironmentTimeZone("Invalid/Zone");
    expect(getActiveEnvironmentTimeZone()).toBe("UTC");
  });
});
